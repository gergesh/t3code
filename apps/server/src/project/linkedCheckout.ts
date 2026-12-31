import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { isGitLinkedWorktree } from "../vcs/JjRepo.ts";

/**
 * A linked Git worktree added as its own project keeps its own sidebar group by default: it is
 * usually a long-lived line of work, while T3's own worktrees are never projects.
 */
export const makeMarkLinkedCheckout = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return Effect.fn("linkedCheckout.markLinkedCheckout")(function* (identity: RepositoryIdentity) {
    if (identity.rootPath === undefined) return identity;
    const linked = yield* isGitLinkedWorktree(fileSystem, path, identity.rootPath);
    return linked ? { ...identity, linkedCheckout: true } : identity;
  });
});
