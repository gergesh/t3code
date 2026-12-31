import type * as GitWorkflowService from "../git/GitWorkflowService.ts";

/**
 * The workflow calls jj answers itself. Typed from `GitWorkflowService` so a signature change
 * upstream fails to compile here instead of drifting.
 */
export type VcsWorkflowOps = Pick<
  GitWorkflowService.GitWorkflowService["Service"],
  | "hasCommit"
  | "hasRefNamed"
  | "status"
  | "localStatus"
  | "remoteStatus"
  | "invalidateLocalStatus"
  | "invalidateRemoteStatus"
  | "invalidateStatus"
  | "pullCurrentBranch"
  | "runStackedAction"
  | "resolvePullRequest"
  | "preparePullRequestThread"
  | "listRefs"
  | "createWorktree"
  | "listLocalBranchNames"
  | "fetchRemote"
  | "remoteExists"
  | "remoteBranchExists"
  | "resolveRemoteTrackingCommit"
  | "resolveWorktreeBaseRemote"
  | "fetchWorktreeBaseCommit"
  | "removeWorktree"
  | "pruneWorktrees"
  | "deleteLocalBranch"
  | "createRef"
  | "switchRef"
  | "renameBranch"
>;
