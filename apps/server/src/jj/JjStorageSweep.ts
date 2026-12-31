import type { WorktreeKeepWhen } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type * as GitManager from "../git/GitManager.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { inspectJjStorageCleanup, removeJjStorageCleanup } from "./JjStorageCleanup.ts";

/** Default bookmarks are fetched once per repository per sweep, keyed by the sweep's own cache. */
const refreshedBySweep = new WeakMap<object, Set<string>>();

/**
 * The storage-cleanup decision for one thread's jj workspace, run from the upstream sweep at the
 * point where it would inspect a Git worktree. False, doing nothing, for anything that is not a
 * jj workspace. The sweep hands over its own policy and bookkeeping so both kinds share them.
 */
export const sweepJjWorkspace = Effect.fn("JjStorageSweep.sweepJjWorkspace")(function* <E>(input: {
  readonly worktreePath: string;
  readonly bookmark: string | null;
  readonly keepWhen: WorktreeKeepWhen;
  readonly onMerge: boolean;
  /** The sweep's age, settle and delete rules already allow removal. */
  readonly eligible: boolean;
  readonly removalReason: string;
  /** The "no commits beyond the default branch" rule applies to this thread. */
  readonly unchangedApplies: boolean;
  readonly notDueReason: string;
  readonly manual: boolean;
  readonly defaultBranches: Map<string, string | null>;
  readonly branchPullRequest: GitManager.GitManager["Service"]["branchPullRequest"];
  readonly pullRequestMerged: (
    pullRequest: GitManager.GitBranchPullRequest | null,
    worktree: {
      readonly branch: string;
      readonly defaultBranch: string;
      readonly headSha: string;
      readonly integrated: boolean;
    },
  ) => boolean;
  readonly blockedSinceCheck: (fresh: boolean) => Effect.Effect<string | null, E>;
  readonly settingsChangedSinceCheck: Effect.Effect<boolean, E>;
  readonly measure: (
    worktreePath: string,
  ) => Effect.Effect<{ readonly reason: string | null; readonly bytes: number | null }, E>;
  readonly keep: (reason: string) => void;
  readonly removed: (reason: string, bytes: number | null) => void;
  readonly invalidateStatus: Effect.Effect<void>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fileSystem.exists(path.join(input.worktreePath, ".jj")))) return false;
  if (input.bookmark === null) {
    input.keep("no bookmark is recorded for this Jujutsu workspace");
    return true;
  }
  const bookmark = input.bookmark;

  let inspection = yield* inspectJjStorageCleanup(
    input.worktreePath,
    bookmark,
    input.keepWhen,
    false,
    input.defaultBranches,
    !input.eligible,
  );
  if (inspection.reason !== null) {
    input.keep(inspection.reason);
    return true;
  }
  let eligible = input.eligible;
  let removalReason = input.removalReason;
  if (!eligible) {
    const refreshed = refreshedBySweep.get(input.defaultBranches) ?? new Set<string>();
    refreshedBySweep.set(input.defaultBranches, refreshed);
    if (!refreshed.has(inspection.mainWorkspaceRoot)) {
      const fresh = yield* inspectJjStorageCleanup(
        input.worktreePath,
        bookmark,
        input.keepWhen,
        true,
        input.defaultBranches,
      );
      if (fresh.reason !== null || fresh.commitId !== inspection.commitId) {
        input.keep(fresh.reason ?? "commit changed since check");
        return true;
      }
      inspection = fresh;
      refreshed.add(inspection.mainWorkspaceRoot);
    }
    const defaultBranch = inspection.defaultBranch;
    if (defaultBranch === null) {
      input.keep("default branch is unavailable");
      return true;
    }
    eligible = inspection.integrated && input.unchangedApplies;
    if (eligible) removalReason = "no commits beyond the default branch";
    if (!eligible && input.onMerge) {
      const pullRequest = yield* input.branchPullRequest(
        { cwd: inspection.mainWorkspaceRoot, branch: bookmark },
        { refresh: true, retryFailure: input.manual, includeHeadRepository: true },
      );
      eligible = input.pullRequestMerged(pullRequest, {
        branch: bookmark,
        defaultBranch,
        headSha: inspection.commitId,
        integrated: inspection.integrated,
      });
      if (eligible) removalReason = "pull request was merged";
    }
  }
  if (!eligible) {
    input.keep(input.notDueReason);
    return true;
  }
  const blocked = yield* input.blockedSinceCheck(false);
  if (blocked !== null) {
    input.keep(blocked);
    return true;
  }
  const measured = yield* input.measure(input.worktreePath);
  if (measured.reason !== null) {
    input.keep(measured.reason);
    return true;
  }
  const commitId = inspection.commitId;
  yield* withWorkspaceLease(
    input.worktreePath,
    Effect.gen(function* () {
      const blockedWhileMeasuring = yield* input.blockedSinceCheck(true);
      if (blockedWhileMeasuring !== null) return input.keep(blockedWhileMeasuring);
      if (yield* input.settingsChangedSinceCheck) return input.keep("settings changed since check");
      const refused = yield* removeJjStorageCleanup(
        input.worktreePath,
        bookmark,
        commitId,
        input.keepWhen,
      );
      if (refused !== null) return input.keep(refused);
      input.removed(removalReason, measured.bytes);
      yield* input.invalidateStatus;
    }),
  );
  return true;
});
