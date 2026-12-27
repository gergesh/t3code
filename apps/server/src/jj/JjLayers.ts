/**
 * Jujutsu support plugs into the server by decorating upstream services rather than editing them:
 * each layer here requires the upstream service and provides the same tag, answering jj
 * repositories itself and delegating everything else unchanged. `server.ts` wraps the upstream
 * layers with these, which is the only wiring jj needs.
 */
import { GitCommandError } from "@t3tools/contracts/git";
import {
  VcsRepositoryDetectionError,
  VcsUnsupportedOperationError,
  type VcsDriverKind,
} from "@t3tools/contracts/vcs";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ReviewService from "../review/ReviewService.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import {
  JJ_LINKED_GIT_WORKTREE_UNSUPPORTED_REASON,
  jjBrokenReason,
} from "../vcs/JjAvailability.ts";
import { findVcsMarkerRoot, isGitLinkedWorktree, resolveJjRepoPaths } from "../vcs/JjRepo.ts";
import * as JjVcsDriver from "../vcs/JjVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import { jjFailure } from "./JjFailure.ts";
import { publishJjRepository } from "./JjPublishRepository.ts";
import { makeJjRemotes } from "./JjRemotes.ts";
import * as JjWorkflow from "./JjWorkflow.ts";

type Registry = VcsDriverRegistry.VcsDriverRegistry["Service"];

/** Nearest marker is `.jj`. Cheap enough to ask before every workflow call. */
const hasJjMarker = (fileSystem: FileSystem.FileSystem, path: Path.Path, cwd: string) =>
  findVcsMarkerRoot(fileSystem, path, cwd).pipe(Effect.map((marker) => marker?.marker === "jj"));

/**
 * The registry, with jj picked for the nearest `.jj` marker. A jj repository that jj cannot
 * operate (missing, too old, broken, or jj inside a linked Git worktree) falls back to Git when a
 * usable Git checkout sits at the same root; otherwise it stays jj so every action says why.
 */
export const layerVcsDriverRegistry = Layer.effect(
  VcsDriverRegistry.VcsDriverRegistry,
  Effect.gen(function* () {
    const base = yield* VcsDriverRegistry.VcsDriverRegistry;
    const jj = yield* JjVcsDriver.JjVcsDriver;
    const projectConfig = yield* VcsProjectConfig.VcsProjectConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const jjHandle = (repository: VcsDriverRegistry.VcsDriverHandle["repository"]) =>
      ({ kind: "jj", repository, driver: jj }) satisfies VcsDriverRegistry.VcsDriverHandle;

    const gitFallback = Effect.fn("JjVcsDriverRegistry.gitFallback")(function* (
      handle: VcsDriverRegistry.VcsDriverHandle,
    ) {
      const paths = yield* jj
        .repoPaths(handle.repository.rootPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (paths === null) return handle;
      const linkedGitWorktree =
        !paths.isSecondaryWorkspace &&
        (yield* isGitLinkedWorktree(fileSystem, path, paths.workspaceRoot));
      let reason: string;
      if (linkedGitWorktree) {
        reason = JJ_LINKED_GIT_WORKTREE_UNSUPPORTED_REASON;
      } else {
        const installation = yield* jj.availability(handle.repository.rootPath);
        if (installation._tag === "available") return handle;
        reason =
          installation._tag === "broken"
            ? jjBrokenReason(installation.detail)
            : `Jujutsu is ${installation._tag === "missing" ? "not installed" : "too old"}.`;
      }
      if (!linkedGitWorktree && paths.gitDir === null) return handle;
      const fallback = yield* base.detect({ cwd: paths.workspaceRoot, requestedKind: "git" });
      const gitRoot = fallback
        ? yield* fileSystem
            .realPath(fallback.repository.rootPath)
            .pipe(Effect.orElseSucceed(() => null))
        : null;
      if (fallback === null || gitRoot !== paths.workspaceRoot) return handle;
      yield* Effect.logDebug("Using Git for a Jujutsu repository", {
        cwd: paths.workspaceRoot,
        reason,
      });
      return fallback;
    });

    /** `undefined` leaves the request to the upstream registry. */
    const detectJj = Effect.fn("JjVcsDriverRegistry.detectJj")(function* (
      input: VcsDriverRegistry.VcsDriverResolveInput,
    ) {
      const requested = yield* projectConfig.resolveKind(input);
      if (requested === "git") return undefined;
      if (requested !== "jj" && !(yield* hasJjMarker(fileSystem, path, input.cwd))) {
        return undefined;
      }
      const repository = yield* jj.detectRepository(input.cwd);
      if (repository === null) return requested === "jj" ? null : undefined;
      const handle = jjHandle(repository);
      return requested === "jj" ? handle : yield* gitFallback(handle);
    });

    const detect: Registry["detect"] = Effect.fn("JjVcsDriverRegistry.detect")(function* (input) {
      const handle = yield* detectJj(input).pipe(
        Effect.catchTags({ VcsRepositoryDetectionError: () => Effect.succeed(null) }),
      );
      return handle === undefined ? yield* base.detect(input) : handle;
    });

    return VcsDriverRegistry.VcsDriverRegistry.of({
      get: Effect.fn("JjVcsDriverRegistry.get")(function* (kind: VcsDriverKind) {
        return kind === "jj" ? jj : yield* base.get(kind);
      }),
      detect,
      resolve: Effect.fn("JjVcsDriverRegistry.resolve")(function* (input) {
        const handle = yield* detectJj(input);
        if (handle === undefined) return yield* base.resolve(input);
        if (handle !== null) return handle;
        return yield* new VcsUnsupportedOperationError({
          operation: "VcsDriverRegistry.resolve",
          kind: "jj",
          detail: `No jj repository was detected at ${input.cwd}.`,
        });
      }),
    });
  }),
);

/** Answers jj repositories with `JjWorkflow`; everything else reaches the upstream service. */
export const layerGitWorkflowService = Layer.effect(
  GitWorkflowService.GitWorkflowService,
  Effect.gen(function* () {
    const base = yield* GitWorkflowService.GitWorkflowService;
    const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
    const jjWorkflow = yield* JjWorkflow.JjWorkflow;
    const jj = yield* JjVcsDriver.JjVcsDriver;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const jjHandleFor = (cwd: string) =>
      hasJjMarker(fileSystem, path, cwd).pipe(
        Effect.flatMap((marked) =>
          marked
            ? registry.detect({ cwd }).pipe(
                Effect.map((handle) => (handle?.kind === "jj" ? handle : null)),
                // A jj repository detection cannot read still belongs to jj, so jj explains why.
                Effect.orElseSucceed(() => ({
                  kind: "jj" as const,
                  repository: { rootPath: cwd },
                })),
              )
            : Effect.succeed(null),
        ),
      );
    const isJj = (cwd: string) => jjHandleFor(cwd).pipe(Effect.map((handle) => handle !== null));
    /** Calls the jj arm or the upstream one with the same arguments, by the repository at `cwdOf`. */
    const route =
      <Args extends ReadonlyArray<unknown>, A, E1, E2>(
        cwdOf: (first: NoInfer<Args>[0]) => string,
        onJj: (...args: NoInfer<Args>) => Effect.Effect<A, E1>,
        onBase: (...args: Args) => Effect.Effect<A, E2>,
      ) =>
      (...args: Args): Effect.Effect<A, E1 | E2> =>
        isJj(cwdOf(args[0])).pipe(
          Effect.flatMap((jjRepo): Effect.Effect<A, E1 | E2> =>
            jjRepo ? onJj(...args) : onBase(...args),
          ),
        );
    const byCwd = (input: { readonly cwd: string }) => input.cwd;
    const self = (cwd: string) => cwd;

    // A Git worktree inside a colocated jj project stays Git; a missing workspace goes by project.
    const workspacePath = (input: { readonly cwd: string; readonly path: string }) => input.path;

    return GitWorkflowService.GitWorkflowService.of({
      ...base,
      repositoryRoot: Effect.fn("JjGitWorkflow.repositoryRoot")(function* (cwd) {
        const handle = yield* jjHandleFor(cwd);
        return handle === null ? yield* base.repositoryRoot(cwd) : handle.repository.rootPath;
      }),
      hasCommit: route(byCwd, jjWorkflow.hasCommit, base.hasCommit),
      hasRefNamed: route(byCwd, jjWorkflow.hasRefNamed, base.hasRefNamed),
      status: route(byCwd, jjWorkflow.status, base.status),
      localStatus: route(byCwd, jjWorkflow.localStatus, base.localStatus),
      currentBranch: route(
        self,
        (cwd) => jjWorkflow.localStatus({ cwd }).pipe(Effect.map((status) => status.refName)),
        base.currentBranch,
      ),
      upstreamDivergence: route(self, () => Effect.succeed(null), base.upstreamDivergence),
      remoteStatus: route(byCwd, jjWorkflow.remoteStatus, base.remoteStatus),
      invalidateLocalStatus: route(
        self,
        jjWorkflow.invalidateLocalStatus,
        base.invalidateLocalStatus,
      ),
      invalidateRemoteStatus: route(
        self,
        jjWorkflow.invalidateRemoteStatus,
        base.invalidateRemoteStatus,
      ),
      invalidateStatus: route(self, jjWorkflow.invalidateStatus, base.invalidateStatus),
      pullCurrentBranch: route(self, jjWorkflow.pullCurrentBranch, base.pullCurrentBranch),
      // jj never pulls on its own: a rebase onto the remote is the user's call.
      autoPullDefaultBranch: route(
        self,
        () => Effect.succeed("not-on-default-branch" as const),
        base.autoPullDefaultBranch,
      ),
      runStackedAction: route(byCwd, jjWorkflow.runStackedAction, base.runStackedAction),
      resolvePullRequest: route(byCwd, jjWorkflow.resolvePullRequest, base.resolvePullRequest),
      preparePullRequestThread: route(
        byCwd,
        jjWorkflow.preparePullRequestThread,
        base.preparePullRequestThread,
      ),
      listRefs: route(byCwd, jjWorkflow.listRefs, base.listRefs),
      createWorktree: route(byCwd, jjWorkflow.createWorktree, base.createWorktree),
      // The checkout cache holds Git worktrees; jj fills a new workspace itself.
      prepareWorktreeCheckout: Effect.fn("JjGitWorkflow.prepareWorktreeCheckout")(
        function* (cwd, refName) {
          return (yield* isJj(cwd))
            ? Effect.succeed(null)
            : yield* base.prepareWorktreeCheckout(cwd, refName);
        },
      ),
      // jj workspaces take their submodules when they are created.
      updateWorktreeSubmodules: route(byCwd, () => Effect.void, base.updateWorktreeSubmodules),
      listLocalBranchNames: route(self, jjWorkflow.listLocalBranchNames, base.listLocalBranchNames),
      fetchRemote: route(byCwd, jjWorkflow.fetchRemote, base.fetchRemote),
      remoteExists: route(byCwd, jjWorkflow.remoteExists, base.remoteExists),
      remoteBranchExists: route(byCwd, jjWorkflow.remoteBranchExists, base.remoteBranchExists),
      resolvePrimaryRemoteName: route(
        self,
        (cwd) =>
          jj.resolvePrimaryRemoteName(cwd).pipe(
            Effect.mapError((cause) =>
              jjFailure(
                "JjGitWorkflow.resolvePrimaryRemoteName",
                cwd,
                "Could not list remotes.",
                cause,
              ),
            ),
            Effect.filterOrFail(
              (remoteName): remoteName is string => remoteName !== null,
              () =>
                new GitCommandError({
                  operation: "JjGitWorkflow.resolvePrimaryRemoteName",
                  command: "jj git remote list",
                  cwd,
                  detail: "No remote is configured for this repository.",
                }),
            ),
          ),
        base.resolvePrimaryRemoteName,
      ),
      resolveRemoteTrackingCommit: route(
        byCwd,
        jjWorkflow.resolveRemoteTrackingCommit,
        base.resolveRemoteTrackingCommit,
      ),
      resolveWorktreeBaseRemote: route(
        byCwd,
        jjWorkflow.resolveWorktreeBaseRemote,
        base.resolveWorktreeBaseRemote,
      ),
      fetchWorktreeBaseCommit: route(
        byCwd,
        jjWorkflow.fetchWorktreeBaseCommit,
        base.fetchWorktreeBaseCommit,
      ),
      removeWorktree: Effect.fn("JjGitWorkflow.removeWorktree")(function* (input) {
        const present = yield* fileSystem
          .exists(workspacePath(input))
          .pipe(Effect.orElseSucceed(() => false));
        return (yield* isJj(present ? input.path : input.cwd))
          ? yield* jjWorkflow.removeWorktree(input)
          : yield* base.removeWorktree(input);
      }),
      pruneWorktrees: route(byCwd, jjWorkflow.pruneWorktrees, base.pruneWorktrees),
      deleteLocalBranch: route(byCwd, jjWorkflow.deleteLocalBranch, base.deleteLocalBranch),
      createRef: route(byCwd, jjWorkflow.createRef, base.createRef),
      switchRef: route(byCwd, jjWorkflow.switchRef, base.switchRef),
      renameBranch: route(byCwd, jjWorkflow.renameBranch, base.renameBranch),
    });
  }),
);

/** Checkpoints run through the registry already; only the "is there a repository" probe needs jj. */
export const layerCheckpointStore = Layer.effect(
  CheckpointStore.CheckpointStore,
  Effect.gen(function* () {
    const base = yield* CheckpointStore.CheckpointStore;
    const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
    const jj = yield* JjVcsDriver.JjVcsDriver;
    return CheckpointStore.CheckpointStore.of({
      ...base,
      // Unusable jj reads as no repository, so capture is skipped instead of failing every turn.
      isGitRepository: Effect.fn("JjCheckpointStore.isGitRepository")(function* (cwd) {
        const handle = yield* registry.detect({ cwd }).pipe(Effect.orElseSucceed(() => null));
        return handle?.kind === "jj"
          ? yield* jj.checkpointsUsable(cwd)
          : yield* base.isGitRepository(cwd);
      }),
    });
  }),
);

/** Review diffs for jj come from the jj driver, after the same workspace-bound check. */
export const layerReviewService = Layer.effect(
  ReviewService.ReviewService,
  Effect.gen(function* () {
    const base = yield* ReviewService.ReviewService;
    const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
    const jj = yield* JjVcsDriver.JjVcsDriver;
    const config = yield* ServerConfig.ServerConfig;
    const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const assertWorkspaceBound = Effect.fn("JjReviewService.assertWorkspaceBound")(function* (
      operation: string,
      cwd: string,
    ) {
      const real = (value: string) =>
        fileSystem
          .realPath(path.resolve(value))
          .pipe(Effect.orElseSucceed(() => path.resolve(value)));
      const candidate = yield* real(cwd);
      if (
        KnownWorkspaces.isWithinRoot(path, candidate, yield* real(config.cwd)) ||
        (yield* knownWorkspaces.contains(candidate))
      ) {
        return;
      }
      return yield* new VcsRepositoryDetectionError({
        operation,
        cwd,
        detail: "Review cwd must stay within the configured workspace root.",
      });
    });
    const jjAt = (cwd: string) =>
      hasJjMarker(fileSystem, path, cwd).pipe(
        Effect.flatMap((marked) =>
          marked
            ? registry.detect({ cwd }).pipe(Effect.map((handle) => handle?.kind === "jj"))
            : Effect.succeed(false),
        ),
      );

    return ReviewService.ReviewService.of({
      ...base,
      getDiffPreview: Effect.fn("JjReviewService.getDiffPreview")(function* (input) {
        if (!(yield* jjAt(input.cwd))) return yield* base.getDiffPreview(input);
        yield* assertWorkspaceBound("ReviewService.getDiffPreview", input.cwd);
        return yield* jj.getDiffPreview(input);
      }),
      getDiffFileContents: Effect.fn("JjReviewService.getDiffFileContents")(function* (input) {
        if (!(yield* jjAt(input.cwd))) return yield* base.getDiffFileContents(input);
        yield* assertWorkspaceBound("ReviewService.getDiffFileContents", input.cwd);
        return yield* jj.getDiffFileContents(input);
      }),
    });
  }),
);

/**
 * Also counts the workspaces a registered jj project lists, as upstream counts a project's Git
 * worktrees. Missing roots, replacement checkouts and other repositories' workspaces never count.
 */
export const layerKnownWorkspaces = Layer.effect(
  KnownWorkspaces.KnownWorkspaces,
  Effect.gen(function* () {
    const base = yield* KnownWorkspaces.KnownWorkspaces;
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const jj = yield* JjVcsDriver.JjVcsDriver;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const listedByJjProject = Effect.fn("JjKnownWorkspaces.listedByJjProject")(function* (
      realPath: string,
    ) {
      const projects = yield* projectStore.listShells().pipe(Effect.orElseSucceed(() => []));
      for (const project of projects) {
        if (!(yield* hasJjMarker(fileSystem, path, project.workspaceRoot))) continue;
        const listed = yield* Effect.gen(function* () {
          const projectPaths = yield* jj.repoPaths(project.workspaceRoot);
          for (const workspace of yield* jj.listWorkspaces(project.workspaceRoot)) {
            const root = yield* fileSystem.realPath(workspace.root);
            if (path.dirname(root) === root) continue;
            if (!KnownWorkspaces.isWithinRoot(path, realPath, root)) continue;
            const workspacePaths = yield* resolveJjRepoPaths(fileSystem, path, root);
            if (
              workspacePaths.workspaceRoot === root &&
              workspacePaths.mainWorkspaceRoot === projectPaths.mainWorkspaceRoot
            ) {
              return true;
            }
          }
          return false;
        }).pipe(Effect.orElseSucceed(() => false));
        if (listed) return true;
      }
      return false;
    });

    const contains: KnownWorkspaces.KnownWorkspaces["Service"]["contains"] = Effect.fn(
      "JjKnownWorkspaces.contains",
    )(function* (realPath) {
      return (yield* base.contains(realPath)) || (yield* listedByJjProject(realPath));
    });
    return KnownWorkspaces.KnownWorkspaces.of({
      contains,
      assertContains: Effect.fn("JjKnownWorkspaces.assertContains")(function* (cwd) {
        const unknown = yield* base
          .assertContains(cwd)
          .pipe(
            Effect.as(null),
            Effect.catchTags({ UnknownWorkspaceError: (error) => Effect.succeed(error) }),
          );
        if (unknown === null) return;
        const listed = yield* fileSystem.realPath(path.resolve(cwd)).pipe(
          Effect.flatMap(listedByJjProject),
          Effect.orElseSucceed(() => false),
        );
        if (!listed) return yield* unknown;
      }),
    });
  }),
);

/** Publishing a jj repository pushes a bookmark: Git's own HEAD is detached there. */
export const layerSourceControlRepositoryService = Layer.effect(
  SourceControlRepositoryService.SourceControlRepositoryService,
  Effect.gen(function* () {
    const base = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
    const providers = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
    const jj = yield* JjVcsDriver.JjVcsDriver;
    const remotes = makeJjRemotes({ driver: jj, process: yield* VcsProcess.VcsProcess });
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return SourceControlRepositoryService.SourceControlRepositoryService.of({
      ...base,
      publishRepository: Effect.fn("JjSourceControlRepository.publishRepository")(
        function* (input) {
          const handle = (yield* hasJjMarker(fileSystem, path, input.cwd))
            ? yield* registry.detect({ cwd: input.cwd }).pipe(Effect.orElseSucceed(() => null))
            : null;
          if (handle?.kind !== "jj") return yield* base.publishRepository(input);
          return yield* publishJjRepository(input, {
            providers,
            ensureUsable: (cwd) => jj.ensureUsable("JjPublishRepository", cwd),
            publish: remotes.publishRepository,
          });
        },
      ),
    });
  }),
);

/** One shared driver: the registry, workflow and decorators must share its repository caches. */
const layerJjWorkflow = JjWorkflow.layer.pipe(
  Layer.provideMerge(JjVcsDriver.layer),
  Layer.provide(Layer.merge(ProjectionStore.layer, ProjectStore.layer)),
);

/** `cwd`, or where Git finds the repository when `cwd` is in a jj workspace that has no `.git`. */
const makeGitDiscoveryCwd = Effect.gen(function* () {
  const jj = yield* JjVcsDriver.JjVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return Effect.fn("JjLayers.gitDiscoveryCwd")(function* (cwd: string) {
    const marker = yield* findVcsMarkerRoot(fileSystem, path, cwd);
    if (marker?.marker !== "jj") return cwd;
    const discoverable = yield* fileSystem
      .exists(path.join(marker.root, ".git"))
      .pipe(Effect.orElseSucceed(() => true));
    if (discoverable) return cwd;
    return yield* jj.repoPaths(cwd).pipe(
      Effect.map((paths) => paths.gitDiscoveryRoot ?? cwd),
      Effect.orElseSucceed(() => cwd),
    );
  });
});

/** Pull request lookups by project or thread folder, which run Git and `gh` in that folder. */
export const layerGitManager = Layer.effect(
  GitManager.GitManager,
  Effect.gen(function* () {
    const base = yield* GitManager.GitManager;
    const gitDiscoveryCwd = yield* makeGitDiscoveryCwd;
    /** Calls `run` with the same input at the folder Git finds the repository from. */
    const relocated = <
      Input extends { readonly cwd: string },
      Rest extends ReadonlyArray<unknown>,
      A,
      E,
    >(
      run: (input: Input, ...rest: Rest) => Effect.Effect<A, E>,
    ) =>
      Effect.fnUntraced(function* (input: Input, ...rest: Rest) {
        return yield* run({ ...input, cwd: yield* gitDiscoveryCwd(input.cwd) }, ...rest);
      });
    const relocatedCwd = <A, E>(run: (cwd: string) => Effect.Effect<A, E>) =>
      Effect.fnUntraced(function* (cwd: string) {
        return yield* run(yield* gitDiscoveryCwd(cwd));
      });
    return GitManager.GitManager.of({
      ...base,
      branchPullRequest: relocated(base.branchPullRequest),
      commitPullRequest: relocated(base.commitPullRequest),
      checkedOutPullRequest: relocated(base.checkedOutPullRequest),
      pullRequestDetail: relocated(base.pullRequestDetail),
      pullRequestRead: relocated(base.pullRequestRead),
      invalidateLocalStatus: relocatedCwd(base.invalidateLocalStatus),
      invalidateRemoteStatus: relocatedCwd(base.invalidateRemoteStatus),
      invalidateStatus: relocatedCwd(base.invalidateStatus),
    });
  }),
);

/** Names a project by its remote even when Git cannot find the repository from its folder. */
export const layerRepositoryIdentityResolver = Layer.effect(
  RepositoryIdentityResolver.RepositoryIdentityResolver,
  Effect.gen(function* () {
    const base = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
    const gitDiscoveryCwd = yield* makeGitDiscoveryCwd;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return RepositoryIdentityResolver.RepositoryIdentityResolver.of({
      resolve: Effect.fn("JjRepositoryIdentityResolver.resolve")(function* (cwd, options) {
        const discoveryCwd = yield* gitDiscoveryCwd(cwd);
        const identity = yield* base.resolve(discoveryCwd, options);
        if (identity === null || discoveryCwd === cwd) return identity;
        const marker = yield* findVcsMarkerRoot(fileSystem, path, cwd);
        return { ...identity, rootPath: marker?.root ?? cwd };
      }),
    });
  }),
);

/** Wraps an upstream layer with a jj decorator that needs only the jj driver. */
export const withJjDriver =
  <ROut, E1, R1>(decorator: Layer.Layer<ROut, E1, R1>) =>
  <E2, R2>(base: Layer.Layer<ROut, E2, R2>) =>
    decorator.pipe(Layer.provide(Layer.mergeAll(base, JjVcsDriver.layer, VcsProjectConfig.layer)));

/** Wraps an upstream layer with a jj decorator that also needs `JjWorkflow`. */
export const withJjWorkflow =
  <ROut, E1, R1>(decorator: Layer.Layer<ROut, E1, R1>) =>
  <E2, R2>(base: Layer.Layer<ROut, E2, R2>) =>
    decorator.pipe(Layer.provide(Layer.merge(base, layerJjWorkflow)));
