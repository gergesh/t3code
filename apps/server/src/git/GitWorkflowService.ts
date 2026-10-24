import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import {
  GitManagerError,
  GitCommandError,
  VcsUnsupportedOperationError,
  type VcsSwitchRefInput,
  type VcsSwitchRefResult,
  type VcsCreateRefInput,
  type VcsCreateRefResult,
  type VcsCreateWorktreeInput,
  type VcsRemoveWorktreeInput,
  type VcsCreateWorktreeResult,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type GitManagerServiceError,
  type VcsError,
  type GitPreparePullRequestThreadInput,
  type GitPreparePullRequestThreadResult,
  type GitPullRequestRefInput,
  type VcsPullResult,
  type VcsMergeWorktreeInput,
  type GitResolvePullRequestResult,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type VcsStatusInput,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  type VcsStatusResult,
} from "@t3tools/contracts";

import { trimAsciiWhitespace } from "@t3tools/contracts";
import * as JjWorkflow from "../jj/JjWorkflow.ts";
import * as GitManager from "./GitManager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as JjVcsDriver from "../vcs/JjVcsDriver.ts";
import type { CustomWorktreeCheckoutInput } from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import { withGitActionLease, withGitCheckoutLease } from "../workspace/workspaceLease.ts";
import * as WorktreeCommands from "../vcs/WorktreeCommands.ts";

/**
 * The workflow surface every VCS kind implements. `GitWorkflowService` routes by kind; the Git and
 * Jujutsu implementations both satisfy this type, so a future change to a shared signature fails to
 * compile in both lanes instead of silently drifting in one.
 */
export interface VcsWorkflowOps {
  readonly hasCommit: (input: {
    readonly cwd: string;
    readonly refName: string;
  }) => Effect.Effect<boolean, GitCommandError>;
  readonly hasRefNamed: (input: {
    readonly cwd: string;
    readonly refName: string;
  }) => Effect.Effect<boolean, GitCommandError>;
  readonly status: (
    input: VcsStatusInput,
  ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
  readonly localStatus: (
    input: VcsStatusInput,
    options?: GitManager.GitLocalStatusOptions,
  ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
  readonly remoteStatus: (
    input: VcsStatusInput,
    options?: GitManager.GitRemoteStatusOptions,
  ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
  readonly invalidateLocalStatus: (cwd: string) => Effect.Effect<void, never>;
  readonly invalidateRemoteStatus: (cwd: string) => Effect.Effect<void, never>;
  readonly invalidateStatus: (cwd: string) => Effect.Effect<void, never>;
  readonly pullCurrentBranch: (cwd: string) => Effect.Effect<VcsPullResult, GitCommandError>;
  readonly runStackedAction: (
    input: GitRunStackedActionInput,
    options?: GitManager.GitRunStackedActionOptions,
  ) => Effect.Effect<GitRunStackedActionResult, GitManagerServiceError>;
  readonly resolvePullRequest: (
    input: GitPullRequestRefInput,
  ) => Effect.Effect<GitResolvePullRequestResult, GitManagerServiceError>;
  readonly preparePullRequestThread: (
    input: GitPreparePullRequestThreadInput,
  ) => Effect.Effect<GitPreparePullRequestThreadResult, GitManagerServiceError>;
  readonly listRefs: (input: VcsListRefsInput) => Effect.Effect<VcsListRefsResult, GitCommandError>;
  readonly createWorktree: (
    input: VcsCreateWorktreeInput,
    options?: GitVcsDriver.CreateWorktreeOptions,
  ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
  readonly listLocalBranchNames: (cwd: string) => Effect.Effect<string[], GitCommandError>;
  readonly fetchRemote: (input: {
    readonly cwd: string;
    readonly remoteName: string;
    readonly refName?: string;
  }) => Effect.Effect<void, GitCommandError>;
  readonly remoteExists: (input: {
    readonly cwd: string;
    readonly remoteName: string;
  }) => Effect.Effect<boolean, GitCommandError>;
  readonly remoteBranchExists: (input: {
    readonly cwd: string;
    readonly remoteName: string;
    readonly refName: string;
  }) => Effect.Effect<boolean, GitCommandError>;
  readonly resolveRemoteTrackingCommit: (input: {
    readonly cwd: string;
    readonly refName: string;
    readonly fallbackRemoteName: string;
  }) => Effect.Effect<
    { readonly commitSha: string; readonly remoteRefName: string },
    GitCommandError
  >;
  readonly resolveWorktreeBaseRemote: GitVcsDriver.GitVcsDriver["Service"]["resolveWorktreeBaseRemote"];
  readonly fetchWorktreeBaseCommit: (input: {
    readonly cwd: string;
    readonly refName: string;
    readonly remote?: GitVcsDriver.GitWorktreeBaseRemote;
  }) => Effect.Effect<
    { readonly commitSha: string; readonly remoteRefName: string } | null,
    GitCommandError
  >;
  readonly removeWorktree: GitVcsDriver.GitVcsDriver["Service"]["removeWorktree"];
  readonly pruneWorktrees: (input: {
    readonly cwd: string;
  }) => Effect.Effect<void, GitCommandError>;
  readonly deleteLocalBranch: (
    input: GitVcsDriver.GitDeleteLocalBranchInput,
  ) => Effect.Effect<void, GitCommandError>;
  readonly createRef: (
    input: VcsCreateRefInput,
  ) => Effect.Effect<VcsCreateRefResult, GitCommandError>;
  readonly switchRef: (
    input: VcsSwitchRefInput,
  ) => Effect.Effect<VcsSwitchRefResult, GitCommandError>;
  readonly renameBranch: (input: {
    readonly exactName?: boolean;
    readonly cwd: string;
    readonly oldBranch: string;
    readonly newBranch: string;
  }) => Effect.Effect<{ readonly branch: string }, GitManagerServiceError>;
}

type WorkflowKind = "git" | "jj";

/** Routes every workflow call to the driver that owns the directory it names. */
export class GitWorkflowService extends Context.Service<
  GitWorkflowService,
  VcsWorkflowOps & {
    /** Git-level reads; colocated jj repositories share them, so jj has no lane of its own. */
    readonly readStatusRefreshRefs: GitVcsDriver.GitVcsDriver["Service"]["readStatusRefreshRefs"];
    readonly readStatusPoll: GitVcsDriver.GitVcsDriver["Service"]["readStatusPoll"];
    readonly readRefSnapshot: GitVcsDriver.GitVcsDriver["Service"]["readRefSnapshot"];
    readonly resolveDefaultBranchName: (
      cwd: string,
      remoteName: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    /** Runs the project's custom merge command, which merges the branch and deletes the worktree. */
    readonly mergeWorktree: (input: VcsMergeWorktreeInput) => Effect.Effect<void, GitCommandError>;
    /** The root of the supported repository containing the supplied path, or `null`. */
    readonly repositoryRoot: (cwd: string) => Effect.Effect<string | null, GitManagerServiceError>;
    readonly providerCwd: (cwd: string) => Effect.Effect<string, GitManagerServiceError>;
    readonly committedBase: (cwd: string) => Effect.Effect<string | null, GitCommandError>;
    readonly listWorkspacePaths: (
      cwd: string,
    ) => Effect.Effect<ReadonlyArray<string>, GitCommandError>;
    readonly currentRefName: (cwd: string) => Effect.Effect<string | null, GitManagerServiceError>;
    /** The checked-out branch, or for jj the current bookmark; `null` when there is none. */
    readonly currentBranch: (cwd: string) => Effect.Effect<string | null, GitManagerServiceError>;
    readonly upstreamDivergence: (cwd: string) => Effect.Effect<
      {
        readonly refName: string;
        readonly aheadCount: number;
        readonly behindCount: number;
        readonly details: GitVcsDriver.GitRemoteStatusDetails;
      } | null,
      GitManagerServiceError
    >;
    /** The checkout's own HEAD file, inside a linked worktree's admin directory when there is one. */
    readonly headPath: (cwd: string) => Effect.Effect<string | null, never>;
    readonly autoPullDefaultBranch: (
      cwd: string,
      expectedBranch: string,
    ) => Effect.Effect<
      VcsPullResult | "checkout-changed" | "not-on-default-branch" | "working-tree-changes",
      GitCommandError
    >;
    readonly resolvePrimaryRemoteName: (cwd: string) => Effect.Effect<string, GitCommandError>;
    readonly resolvePublishedBranchRef: (
      cwd: string,
      branch: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly updateWorktreeSubmodules: (input: {
      readonly cwd: string;
      readonly worktreePath: string;
    }) => Effect.Effect<void, GitCommandError>;
    readonly validateWorkspace: (
      projectCwd: string,
      workspacePath: string | null,
    ) => Effect.Effect<boolean, GitManagerServiceError>;
  }
>()("t3/git/GitWorkflowService") {}

function nonRepositoryLocalStatus(): VcsStatusLocalResult {
  return {
    isRepo: false,
    hasPrimaryRemote: false,
    isDefaultRef: false,
    refName: null,
    hasWorkingTreeChanges: false,
    workingTree: {
      files: [],
      insertions: 0,
      deletions: 0,
    },
  };
}

function nonRepositoryStatus(): VcsStatusResult {
  return {
    ...nonRepositoryLocalStatus(),
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    aheadOfDefaultCount: 0,
    pr: null,
  };
}

function nonRepositoryListRefs(): VcsListRefsResult {
  return {
    refs: [],
    isRepo: false,
    hasPrimaryRemote: false,
    nextCursor: null,
    totalCount: 0,
  };
}

const detectionDetail = (cause: VcsError, fallback: string) =>
  cause._tag === "VcsRepositoryDetectionError" ? cause.detail : fallback;

type GitWorkflowManager = Pick<
  GitManager.GitManager["Service"],
  | "status"
  | "localStatus"
  | "remoteStatus"
  | "invalidateLocalStatus"
  | "invalidateRemoteStatus"
  | "invalidateStatus"
  | "resolvePullRequest"
  | "preparePullRequestThread"
  | "runStackedAction"
  | "createWorktree"
  | "updateWorktreeSubmodules"
>;

const makeWithGitManager = Effect.fn("GitWorkflowService.makeWithGitManager")(function* (
  gitManager: GitWorkflowManager,
) {
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const worktreeCommands = yield* WorktreeCommands.WorktreeCommands;
  const fileSystem = yield* FileSystem.FileSystem;

  // Nested projects and path aliases must share the checkout's branch-mutation lease.
  const checkoutRoot = (rootPath: string) =>
    fileSystem.realPath(rootPath).pipe(Effect.orElseSucceed(() => rootPath));
  const withCheckoutLease = <A, E, R>(rootPath: string, effect: Effect.Effect<A, E, R>) =>
    checkoutRoot(rootPath).pipe(Effect.flatMap((cwd) => withGitCheckoutLease(cwd, effect)));

  const pathExists = (path: string) =>
    fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false));

  /**
   * Replaces `git worktree remove` / `jj workspace forget` with the user's command. Without
   * `force`, a git worktree with changes is refused first, the guarantee the built-in step gives;
   * jj has already snapshotted its working copy into a commit.
   */
  const removeWithCustomCommand = Effect.fn("GitWorkflowService.removeWithCustomCommand")(
    function* (kind: WorkflowKind, command: string, input: VcsRemoveWorktreeInput) {
      const operation = "GitWorkflowService.removeWorktree";
      if (kind === "git" && !input.force && (yield* pathExists(input.path))) {
        const status = yield* git.execute({
          operation,
          cwd: input.path,
          args: ["status", "--porcelain"],
        });
        if (status.stdout.trim() !== "") {
          return yield* new GitCommandError({
            operation,
            command,
            cwd: input.cwd,
            detail: `${input.path} has uncommitted changes. Remove it with force to discard them.`,
          });
        }
      }
      yield* worktreeCommands.run({
        operation,
        command,
        projectCwd: input.cwd,
        env: WorktreeCommands.worktreeRemoveCommandEnv(input),
      });
      if (yield* pathExists(input.path)) {
        return yield* new GitCommandError({
          operation,
          command,
          cwd: input.cwd,
          detail: `The custom worktree remove command left ${input.path} in place.`,
        });
      }
      // Drop any registration the command left behind so the path can be reused.
      yield* kind === "git"
        ? git.pruneWorktrees({ cwd: input.cwd })
        : jjWorkflow.pruneWorktrees({ cwd: input.cwd });
    },
  );

  const mergeWithCustomCommand = Effect.fn("GitWorkflowService.mergeWithCustomCommand")(function* (
    kind: WorkflowKind,
    command: string,
    input: VcsMergeWorktreeInput,
  ) {
    const operation = "GitWorkflowService.mergeWorktree";
    const fail = (detail: string, cause?: unknown) =>
      new GitCommandError({ operation, command, cwd: input.cwd, detail, cause });
    // Merging deletes the worktree, so work that is not yet in a commit would be lost.
    const dirty =
      kind === "git"
        ? (yield* git.execute({
            operation,
            cwd: input.path,
            args: ["status", "--porcelain"],
          })).stdout.trim() !== ""
        : !(yield* jj
            .currentChange(input.path)
            .pipe(
              Effect.mapError((cause) =>
                fail(`Could not read the working copy at ${input.path}.`, cause),
              ),
            )).empty;
    if (dirty) {
      return yield* fail(
        `${input.path} has uncommitted changes. Commit or discard them before merging.`,
      );
    }
    yield* worktreeCommands.run({
      operation,
      command,
      projectCwd: input.cwd,
      env: WorktreeCommands.worktreeMergeCommandEnv(input),
    });
    if (yield* pathExists(input.path)) {
      return yield* fail(`The custom worktree merge command left ${input.path} in place.`);
    }
    yield* kind === "git"
      ? git.pruneWorktrees({ cwd: input.cwd })
      : jjWorkflow.pruneWorktrees({ cwd: input.cwd });
  });

  const ensureGit = Effect.fn("GitWorkflowService.ensureGit")(function* (
    operation: string,
    cwd: string,
  ) {
    const handle = yield* registry.resolve({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation,
            cwd,
            detail: detectionDetail(
              cause,
              "Failed to resolve the VCS driver for this Git workflow.",
            ),
            cause,
          }),
      ),
    );
    if (handle.kind !== "git") {
      return yield* new GitManagerError({
        operation,
        cwd,
        detail: `The ${operation} workflow currently supports Git repositories only; detected ${handle.kind}. (${cwd})`,
      });
    }
    return handle;
  });

  const ensureGitCommand = Effect.fn("GitWorkflowService.ensureGitCommand")(function* (
    operation: string,
    cwd: string,
  ) {
    const handle = yield* registry.resolve({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            operation,
            command: "vcs-route",
            cwd,
            detail: detectionDetail(
              cause,
              "Failed to resolve the VCS driver for this Git command.",
            ),
            cause,
          }),
      ),
    );
    if (handle.kind !== "git") {
      return yield* new GitCommandError({
        operation,
        command: "vcs-route",
        cwd,
        detail: `The ${operation} command currently supports Git repositories only; detected ${handle.kind}.`,
      });
    }
    return handle;
  });

  const withPullCheckoutLease = <A, E>(operation: string, cwd: string, pull: Effect.Effect<A, E>) =>
    ensureGitCommand(operation, cwd).pipe(
      Effect.flatMap(({ repository }) => withCheckoutLease(repository.rootPath, pull)),
    );

  const jjWorkflow = yield* JjWorkflow.JjWorkflow;
  const jj = yield* JjVcsDriver.JjVcsDriver;

  /**
   * The driver kind that owns a project cwd. `null` means "not a repository", which is what the
   * `nonRepository*` shapes already express, and an unknown kind degrades to it too. A detection
   * *failure* is a different thing and stays in the error channel: reporting a healthy repository
   * as absent hides the real reason from every caller and from the user.
   */
  const resolveWorkflowKind = (cwd: string): Effect.Effect<WorkflowKind | null, VcsError> =>
    registry
      .detect({ cwd })
      .pipe(
        Effect.map((handle) => (handle === null || handle.kind === "unknown" ? null : handle.kind)),
      );

  /**
   * Only jj projects need the workspace path classified: an older Git worktree inside a
   * colocated jj project must remain removable. Non-jj projects keep their project's kind.
   * An unclassified workspace falls back to jj; classification errors still propagate.
   */
  const resolveWorkspaceKind = Effect.fn("GitWorkflowService.resolveWorkspaceKind")(function* (
    projectCwd: string,
    workspacePath: string,
  ): Effect.fn.Return<WorkflowKind | null, VcsError> {
    const projectKind = yield* resolveWorkflowKind(projectCwd);
    if (projectKind !== "jj") return projectKind;
    return yield* resolveWorkflowKind(workspacePath).pipe(Effect.map((kind) => kind ?? "jj"));
  });

  const missingRepositoryCause = (cwd: string) =>
    new VcsUnsupportedOperationError({
      operation: "VcsDriverRegistry.resolve",
      kind: "unknown",
      detail: `No supported VCS repository was detected at ${cwd}.`,
    });

  const notARepositoryCommand = (operation: string, cwd: string) =>
    Effect.fail(
      new GitCommandError({
        operation,
        command: "vcs-route",
        cwd,
        detail: "Failed to resolve the VCS driver for this Git command.",
        cause: missingRepositoryCause(cwd),
      }),
    );

  const notARepositoryWorkflow = (operation: string, cwd: string) =>
    Effect.fail(
      new GitManagerError({
        operation,
        cwd,
        detail: "Failed to resolve the VCS driver for this Git workflow.",
        cause: missingRepositoryCause(cwd),
      }),
    );

  const undetectableCommand = (operation: string, cwd: string, detecting = false) =>
    Effect.mapError(
      (cause: VcsError) =>
        new GitCommandError({
          operation,
          command: "vcs-route",
          cwd,
          detail: detecting
            ? "Failed to detect a VCS repository for this Git command."
            : "Failed to resolve the VCS driver for this Git command.",
          cause,
        }),
    );

  const undetectableWorkflow = (operation: string, cwd: string, detecting = false) =>
    Effect.mapError(
      (cause: VcsError) =>
        new GitManagerError({
          operation,
          cwd,
          detail: detecting
            ? "Failed to detect a VCS repository for this Git workflow."
            : "Failed to resolve the VCS driver for this Git workflow.",
          cause,
        }),
    );

  const commandRouting = {
    kind: (operation: string, cwd: string) =>
      resolveWorkflowKind(cwd).pipe(undetectableCommand(operation, cwd)),
    notARepository: notARepositoryCommand,
  };

  const workflowRouting = {
    kind: (operation: string, cwd: string) =>
      resolveWorkflowKind(cwd).pipe(undetectableWorkflow(operation, cwd)),
    notARepository: notARepositoryWorkflow,
  };
  const statusRouting = {
    ...workflowRouting,
    kind: (operation: string, cwd: string) =>
      resolveWorkflowKind(cwd).pipe(undetectableWorkflow(operation, cwd, true)),
  };

  const refsRouting = {
    ...commandRouting,
    kind: (operation: string, cwd: string) =>
      resolveWorkflowKind(cwd).pipe(undetectableCommand(operation, cwd, true)),
  };

  // Existing Git paths must remain usable when repository detection is unavailable.
  const detectForFacade = (cwd: string) =>
    registry.detect({ cwd, jjOnly: true }).pipe(Effect.orElseSucceed(() => null));

  type Routing<Error> = {
    readonly kind: (operation: string, cwd: string) => Effect.Effect<WorkflowKind | null, Error>;
    readonly notARepository: (operation: string, cwd: string) => Effect.Effect<never, Error>;
  };

  type RouteArms<Input, Output, Error> = {
    readonly git: (input: Input) => Effect.Effect<Output, Error>;
    readonly jj: (input: Input) => Effect.Effect<Output, Error>;
  };

  /** Routes on the project cwd; `fallback` answers for a directory that is not a repository. */
  const routeOr =
    <Input extends { readonly cwd: string }, Output, Error>(
      operation: string,
      routing: Routing<Error>,
      fallback: (operation: string, cwd: string) => Effect.Effect<Output, Error>,
      arms: RouteArms<Input, Output, Error>,
    ) =>
    (input: Input) =>
      routing
        .kind(operation, input.cwd)
        .pipe(
          Effect.flatMap((kind) =>
            kind === null ? fallback(operation, input.cwd) : arms[kind](input),
          ),
        );

  /** Routes on the project cwd, failing when the directory is not a repository at all. */
  const route = <Input extends { readonly cwd: string }, Output, Error>(
    operation: string,
    routing: Routing<Error>,
    arms: RouteArms<Input, Output, Error>,
  ) => routeOr<Input, Output, Error>(operation, routing, routing.notARepository, arms);

  const invalidate =
    (method: "invalidateLocalStatus" | "invalidateRemoteStatus" | "invalidateStatus") =>
    (cwd: string): Effect.Effect<void> =>
      detectForFacade(cwd).pipe(
        Effect.flatMap((handle) => (handle?.kind === "jj" ? jjWorkflow : gitManager)[method](cwd)),
      );

  return GitWorkflowService.of({
    providerCwd: Effect.fn("GitWorkflowService.providerCwd")((cwd) =>
      detectForFacade(cwd).pipe(
        Effect.flatMap((handle) =>
          handle?.kind === "jj"
            ? jj.ensureUsable("GitWorkflowService.providerCwd", cwd).pipe(
                Effect.map((paths) => paths.mainWorkspaceRoot),
                Effect.mapError(
                  (cause) =>
                    new GitManagerError({
                      operation: "GitWorkflowService.providerCwd",
                      cwd,
                      detail: "Failed to resolve the provider working directory.",
                      cause,
                    }),
                ),
              )
            : Effect.succeed(cwd),
        ),
      ),
    ),
    committedBase: Effect.fn("GitWorkflowService.committedBase")((cwd) =>
      detectForFacade(cwd).pipe(
        Effect.flatMap((handle) =>
          handle?.kind === "jj"
            ? jj.changeAt(cwd, "@-").pipe(
                Effect.map((change) => change?.commitId ?? null),
                Effect.mapError(
                  (cause) =>
                    new GitCommandError({
                      operation: "GitWorkflowService.committedBase",
                      command: "jj log",
                      cwd,
                      detail: "Failed to resolve the committed base.",
                      cause,
                    }),
                ),
              )
            : git
                .resolveCommit({ cwd, revision: "HEAD" })
                .pipe(Effect.map((commit) => commit.commitSha)),
        ),
      ),
    ),
    listWorkspacePaths: Effect.fn("GitWorkflowService.listWorkspacePaths")((cwd) =>
      detectForFacade(cwd).pipe(
        Effect.flatMap((handle) =>
          handle?.kind === "jj"
            ? Effect.gen(function* () {
                const workspaces = yield* jj.listWorkspaces(cwd).pipe(
                  Effect.mapError(
                    (cause) =>
                      new GitCommandError({
                        operation: "GitWorkflowService.listWorkspacePaths",
                        command: "jj workspace list",
                        cwd,
                        detail: "Failed to list workspace paths.",
                        cause,
                      }),
                  ),
                );
                const gitPaths = yield* git
                  .listWorktreePaths(cwd)
                  .pipe(Effect.orElseSucceed(() => []));
                return [
                  ...new Set([...workspaces.map((workspace) => workspace.root), ...gitPaths]),
                ];
              })
            : git.listWorktreePaths(cwd).pipe(Effect.orElseSucceed(() => [])),
        ),
      ),
    ),
    currentRefName: Effect.fn("GitWorkflowService.currentRefName")((cwd) =>
      detectForFacade(cwd).pipe(
        Effect.flatMap((handle) =>
          handle?.kind === "jj"
            ? jjWorkflow.localStatus({ cwd }).pipe(Effect.map((status) => status.refName))
            : git.resolveBranchName(cwd, "HEAD"),
        ),
      ),
    ),
    currentBranch: Effect.fn("GitWorkflowService.currentBranch")(function* (cwd) {
      const handle = yield* detectForFacade(cwd);
      if (handle?.kind === "jj") {
        return (yield* jjWorkflow.localStatus({ cwd })).refName;
      }
      const isGitRepository = yield* registry.detect({ cwd }).pipe(
        undetectableWorkflow("GitWorkflowService.currentBranch", cwd, true),
        Effect.map((detected) => detected?.kind === "git"),
      );
      if (!isGitRepository) return null;
      const result = yield* git.execute({
        operation: "GitWorkflowService.currentBranch",
        cwd,
        args: ["symbolic-ref", "--quiet", "HEAD"],
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      });
      if (result.exitCode === 0) {
        return trimAsciiWhitespace(result.stdout).replace(/^refs\/heads\//, "") || null;
      }
      if (result.exitCode === 1) return null;
      return yield* new GitCommandError({
        operation: "GitWorkflowService.currentBranch",
        command: "git symbolic-ref",
        cwd,
        argumentCount: 3,
        ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
        detail: "Failed to read the checked-out branch.",
      });
    }),
    upstreamDivergence: Effect.fn("GitWorkflowService.upstreamDivergence")(function* (cwd) {
      const details = yield* git.statusDetailsRemote(cwd, { refreshUpstream: false });
      return details.hasUpstream && details.branch !== null
        ? {
            refName: details.branch,
            aheadCount: details.aheadCount,
            behindCount: details.behindCount,
            details,
          }
        : null;
    }),
    headPath: Effect.fn("GitWorkflowService.headPath")(function* (cwd) {
      // Clients keep watching threads whose worktree was removed; spawning there fails noisily.
      if (!(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true)))) return null;
      return yield* git
        .execute({
          operation: "GitWorkflowService.headPath",
          cwd,
          args: ["rev-parse", "--path-format=absolute", "--git-path", "HEAD"],
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() || null : null)),
          Effect.orElseSucceed(() => null),
        );
    }),
    autoPullDefaultBranch: Effect.fn("GitWorkflowService.autoPullDefaultBranch")(
      function (cwd, expectedBranch) {
        return withPullCheckoutLease(
          "GitWorkflowService.autoPullDefaultBranch",
          cwd,
          Effect.gen(function* () {
            const local = yield* git.statusDetailsLocal(cwd, { includeNumstat: false });
            if (
              !local.isRepo ||
              local.branch !== expectedBranch ||
              !local.hasUpstream ||
              local.aheadCount > 0 ||
              local.behindCount <= 0
            )
              return "checkout-changed" as const;
            if (!local.isDefaultBranch) return "not-on-default-branch" as const;
            if (local.hasWorkingTreeChanges) return "working-tree-changes" as const;
            return yield* git.pullCurrentBranch(cwd);
          }),
        );
      },
    ),
    resolvePrimaryRemoteName: Effect.fn("GitWorkflowService.resolvePrimaryRemoteName")((cwd) =>
      route("GitWorkflowService.resolvePrimaryRemoteName", commandRouting, {
        git: () => git.resolvePrimaryRemoteName(cwd),
        jj: () =>
          jj.resolvePrimaryRemoteName(cwd).pipe(
            undetectableCommand("GitWorkflowService.resolvePrimaryRemoteName", cwd),
            Effect.filterOrFail(
              (remoteName): remoteName is string => remoteName !== null,
              () =>
                new GitCommandError({
                  operation: "GitWorkflowService.resolvePrimaryRemoteName",
                  command: "jj git remote list",
                  cwd,
                  detail: "No remote is configured for this repository.",
                }),
            ),
          ),
      })({ cwd }),
    ),
    resolvePublishedBranchRef: Effect.fn("GitWorkflowService.resolvePublishedBranchRef")(
      (cwd, branch) =>
        route("GitWorkflowService.resolvePublishedBranchRef", commandRouting, {
          git: () => git.resolvePublishedBranchRef(cwd, branch),
          // Colocated jj repositories keep the Git remote-tracking refs.
          jj: () => git.resolvePublishedBranchRef(cwd, branch),
        })({ cwd }),
    ),
    updateWorktreeSubmodules: Effect.fn("GitWorkflowService.updateWorktreeSubmodules")((input) =>
      route("GitWorkflowService.updateWorktreeSubmodules", commandRouting, {
        git: () => gitManager.updateWorktreeSubmodules(input),
        // jj workspaces take their submodules when they are created.
        jj: () => Effect.void,
      })(input),
    ),
    validateWorkspace: Effect.fn("GitWorkflowService.validateWorkspace")(
      (projectCwd, workspacePath) =>
        registry.detect({ cwd: projectCwd, jjOnly: true }).pipe(
          undetectableWorkflow("GitWorkflowService.validateWorkspace", projectCwd, true),
          Effect.flatMap((project) => {
            if (project?.kind !== "jj") return Effect.succeed(true);
            if (workspacePath === null) return Effect.succeed(false);
            return registry.detect({ cwd: workspacePath, jjOnly: true }).pipe(
              undetectableWorkflow("GitWorkflowService.validateWorkspace", workspacePath, true),
              Effect.map(
                (workspace) =>
                  workspace?.kind === "jj" &&
                  workspace.repository.rootPath !== project.repository.rootPath,
              ),
            );
          }),
        ),
    ),
    repositoryRoot: Effect.fn("GitWorkflowService.repositoryRoot")((cwd) =>
      registry.detect({ cwd }).pipe(
        Effect.map((handle) =>
          handle === null || handle.kind === "unknown" ? null : handle.repository.rootPath,
        ),
        Effect.mapError(
          (cause) =>
            new GitManagerError({
              operation: "GitWorkflowService.repositoryRoot",
              cwd,
              detail: "Failed to detect a VCS repository for this Git workflow.",
              cause,
            }),
        ),
      ),
    ),
    hasCommit: route("GitWorkflowService.hasCommit", commandRouting, {
      git: (input: { readonly cwd: string; readonly refName: string }) =>
        git
          .execute({
            operation: "GitWorkflowService.hasCommit",
            cwd: input.cwd,
            args: ["rev-parse", "--verify", `${input.refName}^{commit}`],
            allowNonZeroExit: true,
          })
          .pipe(Effect.map((result) => result.exitCode === 0)),
      jj: jjWorkflow.hasCommit,
    }),
    hasRefNamed: Effect.fn("GitWorkflowService.hasRefNamed")((input) =>
      // Pattern characters would widen the ref match.
      /[*?[\\]/.test(input.refName)
        ? Effect.succeed(false)
        : route("GitWorkflowService.hasRefNamed", commandRouting, {
            git: (refInput: { readonly cwd: string; readonly refName: string }) =>
              git
                .execute({
                  operation: "GitWorkflowService.hasRefNamed",
                  cwd: refInput.cwd,
                  args: [
                    "for-each-ref",
                    "--count=1",
                    "--format=%(refname)",
                    `refs/**/${refInput.refName}`,
                  ],
                })
                .pipe(Effect.map((result) => result.stdout.trim().length > 0)),
            jj: jjWorkflow.hasRefNamed,
          })(input),
    ),
    status: Effect.fn("GitWorkflowService.status")(function* (input) {
      const handle = yield* registry
        .detect({ cwd: input.cwd })
        .pipe(undetectableWorkflow("GitWorkflowService.status", input.cwd, true));
      if (handle === null || handle.kind === "unknown") return nonRepositoryStatus();
      if (handle.kind === "jj") return yield* jjWorkflow.status(input);
      const result = yield* gitManager.status(input);
      return handle.notice
        ? { ...result, vcs: { kind: "git" as const, notice: handle.notice } }
        : result;
    }),
    localStatus: Effect.fn("GitWorkflowService.localStatus")(function* (input, options) {
      const handle = yield* registry
        .detect({ cwd: input.cwd })
        .pipe(undetectableWorkflow("GitWorkflowService.localStatus", input.cwd, true));
      if (handle === null || handle.kind === "unknown") return nonRepositoryLocalStatus();
      if (handle.kind === "jj") return yield* jjWorkflow.localStatus(input);
      const result = yield* gitManager.localStatus(input, options);
      return handle.notice
        ? { ...result, vcs: { kind: "git" as const, notice: handle.notice } }
        : result;
    }),
    remoteStatus: Effect.fn("GitWorkflowService.remoteStatus")((input, options) =>
      routeOr("GitWorkflowService.remoteStatus", statusRouting, () => Effect.succeed(null), {
        git: (statusInput: VcsStatusInput) => gitManager.remoteStatus(statusInput, options),
        jj: (statusInput: VcsStatusInput) => jjWorkflow.remoteStatus(statusInput, options),
      })(input),
    ),
    invalidateLocalStatus: invalidate("invalidateLocalStatus"),
    invalidateRemoteStatus: invalidate("invalidateRemoteStatus"),
    // Colocated jj repositories keep Git refs, so the Git snapshots cover both.
    readStatusRefreshRefs: git.readStatusRefreshRefs,
    readStatusPoll: git.readStatusPoll,
    readRefSnapshot: git.readRefSnapshot,
    invalidateStatus: invalidate("invalidateStatus"),
    pullCurrentBranch: Effect.fn("GitWorkflowService.pullCurrentBranch")((cwd) =>
      route("GitWorkflowService.pullCurrentBranch", commandRouting, {
        git: () =>
          withPullCheckoutLease(
            "GitWorkflowService.pullCurrentBranch",
            cwd,
            git.pullCurrentBranch(cwd),
          ),
        jj: () => jjWorkflow.pullCurrentBranch(cwd),
      })({ cwd }),
    ),
    runStackedAction: Effect.fn("GitWorkflowService.runStackedAction")((input, options) =>
      route("GitWorkflowService.runStackedAction", workflowRouting, {
        git: (actionInput: GitRunStackedActionInput) =>
          ensureGit("GitWorkflowService.runStackedAction", actionInput.cwd).pipe(
            Effect.flatMap((handle) => checkoutRoot(handle.repository.rootPath)),
            Effect.flatMap((cwd) =>
              withGitActionLease(cwd, (withLocalChanges) =>
                gitManager.runStackedAction(actionInput, { ...options, withLocalChanges }),
              ),
            ),
          ),
        jj: (actionInput: GitRunStackedActionInput) =>
          jjWorkflow.runStackedAction(actionInput, options),
      })(input),
    ),
    resolvePullRequest: route("GitWorkflowService.resolvePullRequest", workflowRouting, {
      git: gitManager.resolvePullRequest,
      jj: jjWorkflow.resolvePullRequest,
    }),
    preparePullRequestThread: route(
      "GitWorkflowService.preparePullRequestThread",
      workflowRouting,
      {
        git: (input) =>
          input.mode === "local"
            ? ensureGit("GitWorkflowService.preparePullRequestThread", input.cwd).pipe(
                Effect.flatMap((handle) =>
                  withCheckoutLease(
                    handle.repository.rootPath,
                    gitManager.preparePullRequestThread(input),
                  ),
                ),
              )
            : gitManager.preparePullRequestThread(input),
        jj: jjWorkflow.preparePullRequestThread,
      },
    ),
    listRefs: routeOr(
      "GitWorkflowService.listRefs",
      refsRouting,
      () => Effect.succeed(nonRepositoryListRefs()),
      { git: git.listRefs, jj: jjWorkflow.listRefs },
    ),
    createWorktree: Effect.fn("GitWorkflowService.createWorktree")((input, options) =>
      worktreeCommands.resolve(input.cwd).pipe(
        Effect.flatMap(({ create }) => {
          const resolvedOptions =
            create === ""
              ? options
              : {
                  ...options,
                  customCheckout: (checkout: CustomWorktreeCheckoutInput) =>
                    worktreeCommands
                      .run({
                        operation: "GitWorkflowService.createWorktree",
                        command: create,
                        projectCwd: input.cwd,
                        env: WorktreeCommands.worktreeCreateCommandEnv(input.cwd, checkout),
                      })
                      .pipe(Effect.map(WorktreeCommands.reportedCheckoutPath)),
                };
          return route("GitWorkflowService.createWorktree", commandRouting, {
            git: (worktreeInput: VcsCreateWorktreeInput) =>
              gitManager.createWorktree(worktreeInput, resolvedOptions),
            jj: (worktreeInput: VcsCreateWorktreeInput) =>
              jjWorkflow.createWorktree(worktreeInput, resolvedOptions),
          })(input);
        }),
      ),
    ),
    listLocalBranchNames: Effect.fn("GitWorkflowService.listLocalBranchNames")((cwd) =>
      route("GitWorkflowService.listLocalBranchNames", commandRouting, {
        git: () => git.listLocalBranchNames(cwd),
        jj: () => jjWorkflow.listLocalBranchNames(cwd),
      })({ cwd }),
    ),
    fetchRemote: route("GitWorkflowService.fetchRemote", commandRouting, {
      git: git.fetchRemote,
      jj: jjWorkflow.fetchRemote,
    }),
    remoteExists: route("GitWorkflowService.remoteExists", commandRouting, {
      git: git.remoteExists,
      jj: jjWorkflow.remoteExists,
    }),
    remoteBranchExists: route("GitWorkflowService.remoteBranchExists", commandRouting, {
      git: git.remoteBranchExists,
      jj: jjWorkflow.remoteBranchExists,
    }),
    resolveRemoteTrackingCommit: route(
      "GitWorkflowService.resolveRemoteTrackingCommit",
      commandRouting,
      {
        git: git.resolveRemoteTrackingCommit,
        jj: jjWorkflow.resolveRemoteTrackingCommit,
      },
    ),
    resolveWorktreeBaseRemote: route(
      "GitWorkflowService.resolveWorktreeBaseRemote",
      commandRouting,
      {
        git: (input) =>
          ensureGitCommand("GitWorkflowService.resolveWorktreeBaseRemote", input.cwd).pipe(
            Effect.andThen(git.resolveWorktreeBaseRemote(input)),
          ),
        jj: jjWorkflow.resolveWorktreeBaseRemote,
      },
    ),
    fetchWorktreeBaseCommit: route("GitWorkflowService.fetchWorktreeBaseCommit", commandRouting, {
      git: (input) =>
        ensureGitCommand("GitWorkflowService.fetchWorktreeBaseCommit", input.cwd).pipe(
          Effect.andThen(git.fetchWorktreeBaseCommit(input)),
        ),
      jj: jjWorkflow.fetchWorktreeBaseCommit,
    }),
    resolveDefaultBranchName: Effect.fn("GitWorkflowService.resolveDefaultBranchName")(
      (cwd: string, remoteName: string) =>
        route("GitWorkflowService.resolveDefaultBranchName", commandRouting, {
          git: () =>
            ensureGitCommand("GitWorkflowService.resolveDefaultBranchName", cwd).pipe(
              Effect.andThen(git.resolveDefaultBranchName(cwd, remoteName)),
            ),
          // Colocated jj repositories share Git's remote HEAD.
          jj: () => git.resolveDefaultBranchName(cwd, remoteName),
        })({ cwd }),
    ),
    // Dispatched on the workspace path, not the project: a Git worktree inside a colocated jj
    // project must keep being removable after the detection flip.
    removeWorktree: Effect.fn("GitWorkflowService.removeWorktree")((input) =>
      resolveWorkspaceKind(input.cwd, input.path).pipe(
        undetectableCommand("GitWorkflowService.removeWorktree", input.cwd),
        Effect.flatMap((kind) =>
          kind === null
            ? notARepositoryCommand("GitWorkflowService.removeWorktree", input.cwd)
            : worktreeCommands
                .resolve(input.cwd)
                .pipe(
                  Effect.flatMap(({ remove }) =>
                    remove !== ""
                      ? removeWithCustomCommand(kind, remove, input)
                      : kind === "git"
                        ? git.removeWorktree(input)
                        : jjWorkflow.removeWorktree(input),
                  ),
                ),
        ),
      ),
    ),
    mergeWorktree: Effect.fn("GitWorkflowService.mergeWorktree")((input) =>
      resolveWorkspaceKind(input.cwd, input.path).pipe(
        undetectableCommand("GitWorkflowService.mergeWorktree", input.cwd),
        Effect.flatMap((kind) =>
          kind === null
            ? notARepositoryCommand("GitWorkflowService.mergeWorktree", input.cwd)
            : worktreeCommands.resolve(input.cwd).pipe(
                Effect.flatMap(({ merge }) =>
                  merge === ""
                    ? Effect.fail(
                        new GitCommandError({
                          operation: "GitWorkflowService.mergeWorktree",
                          command: "worktree merge command",
                          cwd: input.cwd,
                          detail: "This project has no worktree merge command.",
                        }),
                      )
                    : mergeWithCustomCommand(kind, merge, input),
                ),
              ),
        ),
      ),
    ),
    pruneWorktrees: route("GitWorkflowService.pruneWorktrees", commandRouting, {
      git: git.pruneWorktrees,
      jj: jjWorkflow.pruneWorktrees,
    }),
    deleteLocalBranch: route("GitWorkflowService.deleteLocalBranch", commandRouting, {
      git: git.deleteLocalBranch,
      jj: jjWorkflow.deleteLocalBranch,
    }),
    createRef: route("GitWorkflowService.createRef", commandRouting, {
      git: (input) =>
        input.switchRef
          ? ensureGitCommand("GitWorkflowService.createRef", input.cwd).pipe(
              Effect.flatMap((handle) =>
                withCheckoutLease(handle.repository.rootPath, git.createRef(input)),
              ),
            )
          : git.createRef(input),
      jj: jjWorkflow.createRef,
    }),
    // The Git driver's `switchRef` needs a `Scope` the service closes locally; the declared type
    // carries none, and leaking it would reach every caller. The jj arm needs no scope.
    switchRef: route("GitWorkflowService.switchRef", commandRouting, {
      git: (input) =>
        ensureGitCommand("GitWorkflowService.switchRef", input.cwd).pipe(
          Effect.flatMap((handle) =>
            withCheckoutLease(handle.repository.rootPath, Effect.scoped(git.switchRef(input))),
          ),
        ),
      jj: jjWorkflow.switchRef,
    }),
    renameBranch: route("GitWorkflowService.renameBranch", workflowRouting, {
      git: git.renameBranch,
      jj: jjWorkflow.renameBranch,
    }),
  });
});

/** @public */
export const make = Effect.gen(function* () {
  const gitManager = yield* GitManager.GitManager;
  return yield* makeWithGitManager(gitManager);
});

export const layer = Layer.effect(GitWorkflowService, make);

/**
 * Git-only workflow layer backed directly by `GitVcsDriver` without requiring `GitManager`
 * (pull-request / stacked-action operations fail if called).
 */
export const layerGitOnly = Layer.effect(
  GitWorkflowService,
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const unsupported = (op: string) => Effect.die(`GitWorkflowService.layerGitOnly: ${op}`);
    return yield* makeWithGitManager({
      status: () => unsupported("status"),
      localStatus: () => unsupported("localStatus"),
      remoteStatus: () => unsupported("remoteStatus"),
      invalidateLocalStatus: () => Effect.void,
      invalidateRemoteStatus: () => Effect.void,
      invalidateStatus: () => Effect.void,
      resolvePullRequest: () => unsupported("resolvePullRequest"),
      preparePullRequestThread: () => unsupported("preparePullRequestThread"),
      runStackedAction: () => unsupported("runStackedAction"),
      createWorktree: (input, options) => git.createWorktree(input, options),
      updateWorktreeSubmodules: (input) => git.updateWorktreeSubmodules(input.worktreePath),
    });
  }),
).pipe(Layer.provide(WorktreeCommands.layerBuiltIn));
