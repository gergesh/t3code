import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";

import type { GitCommandError } from "@t3tools/contracts/git";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { ServerConfig } from "../config.ts";
import { readProjectSettings, type JjChangeTextServices } from "./JjChangeText.ts";
import { makeJjPullRequestCreate } from "./JjPullRequestCreate.ts";
import * as GitManager from "../git/GitManager.ts";
import type { VcsWorkflowOps } from "./JjWorkflowOps.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { JJ_GIT_STORE_MISSING_REASON } from "../vcs/JjAvailability.ts";
import * as JjProcess from "../vcs/JjProcess.ts";
import { HEAD_REVSET } from "../vcs/JjRevset.ts";
import * as JjVcsDriver from "../vcs/JjVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import { jjFailure, mapJjFailure } from "./JjFailure.ts";
import { makeJjPullRequestThread } from "./JjPullRequestThread.ts";
import { makeJjRefs } from "./JjRefs.ts";
import { makeJjRemotes, type JjPublishResult } from "./JjRemotes.ts";
import { makeJjStackedAction } from "./JjStackedAction.ts";
import { makeJjStatus } from "./JjStatus.ts";
import { jjVfsRoot, superviseJjVfs } from "./JjVfs.ts";
import {
  emptyRemoved,
  pruneVirtualBases,
  refreshVirtualBase,
  repositoryIdOf,
} from "./JjVfsBase.ts";
import { makeJjWorkspaces } from "./JjWorkspaces.ts";

export class JjWorkflow extends Context.Service<
  JjWorkflow,
  VcsWorkflowOps & {
    /**
     * Publish a fresh repository to a hosting remote: ensure a remote, then move and push the
     * bookmark, because in a colocated repository Git's own HEAD is usually detached.
     */
    readonly publishRepository: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly remoteUrl: string;
      readonly pushFailureDetail?: (cause: GitCommandError, remoteName: string) => string;
    }) => Effect.Effect<JjPublishResult, GitCommandError>;
  }
>()("t3/jj/JjWorkflow") {}

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const home = yield* HostProcess.HomeDirectory;
  const driver = yield* JjVcsDriver.JjVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const gitManager = yield* GitManager.GitManager;
  const path = yield* Path.Path;
  const process = yield* VcsProcess.VcsProcess;
  const projectSetupScriptRunner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettingsService = yield* ServerSettings.ServerSettingsService;
  const sourceControlProviders = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;

  /** The commit-text helpers take their services from context; discharge them once. */
  const withChangeTextServices = <A, E>(
    effect: Effect.Effect<A, E, JjChangeTextServices>,
  ): Effect.Effect<A, E> =>
    effect.pipe(
      Effect.provideService(ServerSettings.ServerSettingsService, serverSettingsService),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ProviderRegistry.ProviderRegistry, providerRegistry),
      Effect.provideService(TextGeneration.TextGeneration, textGeneration),
    );

  /** Git against the store jj commits into. The workspace may have no `.git` to discover. */
  const executeGit: GitVcsDriver.GitVcsDriver["Service"]["execute"] = Effect.fn(
    "JjWorkflow.executeGit",
  )(function* (input) {
    const paths = yield* driver
      .repoPaths(input.cwd)
      .pipe(
        Effect.mapError((cause) =>
          jjFailure(input.operation, input.cwd, "This is not a Jujutsu workspace.", cause),
        ),
      );
    const gitDir = paths.gitDir;
    if (gitDir === null) {
      return yield* jjFailure(input.operation, input.cwd, JJ_GIT_STORE_MISSING_REASON);
    }
    // `colocatedGitCommand` picks the options it passes through; only the nullable timeout, which
    // it has no notion of, has to be dropped here.
    const { timeoutMs, stdin, ...passthrough } = input;
    return yield* JjProcess.colocatedGitCommand(
      process,
      input.operation,
      { gitDir, cwd: input.cwd },
      input.args,
      {
        ...passthrough,
        ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
        ...(stdin === undefined
          ? {}
          : { stdin: typeof stdin === "string" ? stdin : new TextDecoder().decode(stdin) }),
      },
    ).pipe(
      Effect.mapError((cause) =>
        jjFailure(input.operation, input.cwd, "Git command failed.", cause),
      ),
    );
  });

  const remotes = makeJjRemotes({ driver, process });
  const refs = yield* makeJjRefs({ driver, process });
  const vfsRoot = jjVfsRoot(path, config.stateDir);
  const platform = yield* HostProcess.Platform;
  const workspaceOps = makeJjWorkspaces({
    driver,
    process,
    fileSystem,
    path,
    worktreesDir: config.worktreesDir,
    bookmarkTo: remotes.bookmarkTo,
    virtualWorkspaces: {
      root: vfsRoot,
      enabled: serverSettingsService.getSettings.pipe(
        Effect.map((settings) => platform === "linux" && settings.jjVirtualWorkspaces),
        Effect.orElseSucceed(() => false),
      ),
    },
  });
  const projectSettingsFor = (input: Parameters<typeof readProjectSettings>[0]) =>
    readProjectSettings(input).pipe(
      Effect.provideService(ServerSettings.ServerSettingsService, serverSettingsService),
      Effect.provideService(ProjectionStore.ProjectionStoreV2, threads),
      Effect.provideService(ProjectStore.ProjectStoreV2, projects),
    );
  const workspaces: typeof workspaceOps = {
    ...workspaceOps,
    createWorktree: Effect.fn("JjWorkflow.createWorktree")(function* (input, options) {
      const setting =
        options?.worktreesDirectory ??
        (yield* serverSettingsService.getSettings.pipe(
          Effect.map((settings) => settings.worktreesDirectory),
          Effect.orElseSucceed(() => ""),
        ));
      const directory = resolveWorktreesDirectory(setting, config.worktreesDir, path, home);
      if ((input.path === undefined || input.path === null) && directory === null) {
        return yield* jjFailure(
          "JjWorkflow.createWorktree",
          input.cwd,
          `The worktree location "${setting}" must be an absolute folder on this machine, not a drive root. Change it in Settings → Storage.`,
        );
      }
      const submodules =
        options?.submodules !== undefined
          ? options.submodules
          : yield* projectSettingsFor(input).pipe(
              Effect.map(({ settings }) => settings.worktreeSubmodules),
              Effect.orElseSucceed(() => null),
            );
      return yield* workspaceOps.createWorktree(input, {
        ...options,
        worktreesDirectory: directory ?? config.worktreesDir,
        submodules,
      });
    }),
  };
  const status = yield* makeJjStatus({ driver, process, gitManager, sourceControlProviders });

  const invalidateStatus = (cwd: string) => driver.invalidateRepoCaches(cwd);

  /** Commit existence is a Git-store question; jj has no bookmark-independent equivalent. */
  const hasCommit: VcsWorkflowOps["hasCommit"] = Effect.fn("JjWorkflow.hasCommit")(
    function* (input) {
      const operation = "JjWorkflow.hasCommit";
      if (input.refName === "HEAD") {
        const head = yield* driver
          .changeAt(input.cwd, HEAD_REVSET)
          .pipe(mapJjFailure(operation, input.cwd, "Could not read the current commit."));
        return head !== null;
      }
      const paths = yield* driver
        .ensureUsable(operation, input.cwd)
        .pipe(mapJjFailure(operation, input.cwd, "This Jujutsu repository cannot be used."));
      yield* JjProcess.exportBookmarks(process, operation, paths.mainWorkspaceRoot).pipe(
        mapJjFailure(operation, input.cwd, "Could not export bookmarks to Git."),
      );
      const result = yield* executeGit({
        operation,
        cwd: input.cwd,
        args: ["rev-parse", "--verify", `${input.refName}^{commit}`],
        allowNonZeroExit: true,
      });
      return result.exitCode === 0;
    },
  );

  const stackedAction = makeJjStackedAction({
    driver,
    executeGit,
    process,
    remotes,
    sourceControlProviders,
    openPullRequest: makeJjPullRequestCreate({ driver, process, gitManager, fileSystem, path }),
    invalidateStatus,
  });

  const pullRequestThread = makeJjPullRequestThread({
    driver,
    gitManager,
    process,
    refs,
    workspaces,
    sourceControlProviders,
    projectSetupScriptRunner,
    invalidateStatus,
    readWorktreeSubmodules: (input) =>
      projectSettingsFor(input).pipe(
        Effect.map(({ settings }) => settings.worktreeSubmodules),
        Effect.orElseSucceed(() => null),
      ),
  });

  const asUserAction = Effect.provideService(SourceControlRateLimit.Interactive, true);
  return JjWorkflow.of({
    hasCommit,
    hasRefNamed: refs.hasRefNamed,
    status: status.status,
    localStatus: status.localStatus,
    remoteStatus: status.remoteStatus,
    // Status reads are live; polling must not evict the longer-lived repository metadata or refs.
    // Full invalidation below is reserved for mutations and explicit refreshes.
    invalidateLocalStatus: Effect.fn("JjWorkflow.invalidateLocalStatus")(() => Effect.void),
    invalidateRemoteStatus: Effect.fn("JjWorkflow.invalidateRemoteStatus")(() => Effect.void),
    invalidateStatus,
    pullCurrentBranch: remotes.pullCurrentBranch,
    runStackedAction: Effect.fn("JjWorkflow.runStackedAction")((input, options) =>
      withChangeTextServices(stackedAction.runStackedAction(input, options)).pipe(asUserAction),
    ),
    resolvePullRequest: Effect.fn("JjWorkflow.resolvePullRequest")((input) =>
      pullRequestThread.resolvePullRequest(input).pipe(asUserAction),
    ),
    preparePullRequestThread: Effect.fn("JjWorkflow.preparePullRequestThread")((input) =>
      pullRequestThread.preparePullRequestThread(input).pipe(asUserAction),
    ),
    listRefs: refs.listRefs,
    createWorktree: workspaces.createWorktree,
    removeWorktree: workspaces.removeWorktree,
    pruneWorktrees: workspaces.pruneWorktrees,
    createRef: refs.createRef,
    switchRef: refs.switchRef,
    renameBranch: refs.renameBranch,
    listLocalBranchNames: refs.listLocalBranchNames,
    deleteLocalBranch: refs.deleteLocalBranch,
    fetchRemote: remotes.fetchRemote,
    remoteExists: remotes.remoteExists,
    remoteBranchExists: remotes.remoteBranchExists,
    resolveRemoteTrackingCommit: remotes.resolveRemoteTrackingCommit,
    resolveWorktreeBaseRemote: remotes.resolveWorktreeBaseRemote,
    fetchWorktreeBaseCommit: remotes.fetchWorktreeBaseCommit,
    publishRepository: remotes.publishRepository,
  });
});

/** Runs with the setting off too: threads made while it was on still need their folders. */
const layerVfsSupervisor = Layer.effectDiscard(
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) !== "linux") return;
    const { stateDir } = yield* ServerConfig;
    const deps = {
      fileSystem: yield* FileSystem.FileSystem,
      path: yield* Path.Path,
      process: yield* VcsProcess.VcsProcess,
    };
    const root = jjVfsRoot(deps.path, stateDir);
    yield* superviseJjVfs(deps, root);
    const settings = yield* ServerSettings.ServerSettingsService;
    const projects = yield* ProjectStore.ProjectStoreV2;
    // One project at a time: an unchanged one costs a few Git commands.
    const refreshBases = Effect.gen(function* () {
      const enabled = (yield* settings.getSettings).jjVirtualWorkspaces;
      const roots = new Set<string>();
      if (enabled)
        for (const project of yield* projects.listShells())
          roots.add(
            yield* deps.fileSystem
              .realPath(project.workspaceRoot)
              .pipe(Effect.orElseSucceed(() => project.workspaceRoot)),
          );
      yield* emptyRemoved(root);
      yield* pruneVirtualBases(root, (mainWorkspaceRoot) => roots.has(mainWorkspaceRoot));
      for (const project of roots)
        if (yield* deps.fileSystem.exists(deps.path.join(project, ".jj")))
          yield* refreshVirtualBase(root, repositoryIdOf(project), project);
    }).pipe(
      Effect.provideService(VcsProcess.VcsProcess, deps.process),
      Effect.catch((cause) =>
        Effect.logWarning("could not refresh the bases of virtual workspaces", { cause }),
      ),
    );
    yield* forkParked(
      refreshBases.pipe(Effect.repeat(Schedule.spaced("10 minutes")), Effect.delay("2 minutes")),
    );
  }),
);

export const layer = Layer.merge(Layer.effect(JjWorkflow, make), layerVfsSupervisor);
