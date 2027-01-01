// oxlint-disable effecttsgo/node-builtin-import -- resolving a workspace's repo pointer is a pure path computation with no Path service in reach.
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import { type VcsError, VcsRepositoryDetectionError } from "@t3tools/contracts/vcs";

export type VcsMarker = "jj" | "git";

export interface VcsMarkerRoot {
  /** Nearest ancestor of `cwd` (inclusive) holding a jj or Git marker. Realpath-normalised. */
  readonly root: string;
  /** `"jj"` when that directory holds `.jj`; `"git"` for `.git` or a bare Git directory. */
  readonly marker: VcsMarker;
}

export interface JjRepoPaths {
  /** Workspace root for `cwd`, the directory holding the `.jj` this cwd belongs to. */
  readonly workspaceRoot: string;
  /** Root of the workspace whose `.jj/repo` is the repository itself, not a pointer to it. */
  readonly mainWorkspaceRoot: string;
  /** The Git store jj commits into; `null` when it is missing or the backend is not Git. */
  readonly gitDir: string | null;
  /**
   * Where a tool that finds Git from its cwd (`gh`, GitManager) must run: the main workspace when
   * it holds the store as `.git`, else the store itself. Null exactly when `gitDir` is.
   */
  readonly gitDiscoveryRoot: string | null;
  /** True when `<workspaceRoot>/.jj/repo` is a file (a secondary workspace). */
  readonly isSecondaryWorkspace: boolean;
}

export interface UsableJjRepoPaths extends JjRepoPaths {
  readonly gitDir: string;
  readonly gitDiscoveryRoot: string;
}

const isDirectory = (fileSystem: FileSystem.FileSystem, candidate: string) =>
  fileSystem.stat(candidate).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );

const exists = (fileSystem: FileSystem.FileSystem, candidate: string) =>
  fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));

/** Bare Git directories are ancestry boundaries even though they have no `.git` entry. */
export const isBareGitRepository = Effect.fn("JjRepo.isBareGitRepository")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
): Effect.fn.Return<boolean, never> {
  return (
    (yield* fileSystem.stat(path.join(root, "HEAD")).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    )) &&
    (yield* isDirectory(fileSystem, path.join(root, "objects"))) &&
    (yield* isDirectory(fileSystem, path.join(root, "refs")))
  );
});

/** A gitdir file alone can also be a submodule or separate Git directory, not a linked worktree. */
export const isGitLinkedWorktree = Effect.fn("JjRepo.isGitLinkedWorktree")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  workspaceRoot: string,
): Effect.fn.Return<boolean, never> {
  const pointer = yield* fileSystem
    .readFileString(path.join(workspaceRoot, ".git"))
    .pipe(Effect.orElseSucceed(() => ""));
  const gitDir = /^gitdir:\s*(.+)$/m.exec(pointer)?.[1]?.trim();
  if (!gitDir) return false;
  return yield* fileSystem.stat(path.join(path.resolve(workspaceRoot, gitDir), "commondir")).pipe(
    Effect.map((info) => info.type === "File"),
    Effect.orElseSucceed(() => false),
  );
});

// Stop at the nearest marker: inner Git repositories outrank outer jj workspaces.
// Missing directories must never walk up into an unrelated repository.
export const findVcsMarkerRoot = Effect.fn("JjRepo.findVcsMarkerRoot")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
): Effect.fn.Return<VcsMarkerRoot | null, never> {
  if (!(yield* isDirectory(fileSystem, cwd))) {
    return null;
  }

  let current = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));

  for (;;) {
    if (yield* isDirectory(fileSystem, path.join(current, ".jj"))) {
      return { root: current, marker: "jj" };
    }
    if (yield* exists(fileSystem, path.join(current, ".git"))) {
      return { root: current, marker: "git" };
    }
    if (yield* isBareGitRepository(fileSystem, path, current)) {
      return { root: current, marker: "git" };
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
});

/**
 * PURE. `<workspaceRoot>/.jj/repo` in a secondary workspace is a pointer to the main repo's
 * `.jj/repo`, usually relative, and relative to `<workspaceRoot>/.jj`, not to the workspace root.
 */
export function mainWorkspaceRootFromRepoPointer(
  workspaceRoot: string,
  repoPointerContents: string,
): string {
  const pointer = repoPointerContents.trim();
  const resolved = NodePath.isAbsolute(pointer)
    ? pointer
    : NodePath.resolve(NodePath.join(workspaceRoot, ".jj"), pointer);
  return NodePath.dirname(NodePath.dirname(resolved));
}

/** jj records its Git store in `store/git_target`, relative to `store` unless it is absolute. */
const resolveGitStore = Effect.fn("JjRepo.resolveGitStore")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  mainWorkspaceRoot: string,
): Effect.fn.Return<string | null, never> {
  const store = path.join(mainWorkspaceRoot, ".jj", "repo", "store");
  const target = yield* fileSystem
    .readFileString(path.join(store, "git_target"))
    .pipe(Effect.orElseSucceed(() => ""));
  if (target.trim() === "") return null;
  const gitDir = path.resolve(store, target.trim());
  return (yield* isDirectory(fileSystem, gitDir)) ? gitDir : null;
});

/** Where a jj-vfs directory keeps the workspaces that jj runs a mount's commands in. */
export const JJ_VFS_BACKING_DIRECTORY = "backing";

/**
 * The virtual workspace mounted at `workspaceRoot`, or null for any other folder. A mount's `.jj`
 * only names the workspace and links to jj-daemon's socket, `<root>/run/daemon.sock`; the
 * repository is found through its backing workspace, `<root>/backing/<repositoryId>/<id>`.
 */
export const virtualWorkspaceOf = Effect.fn("JjRepo.virtualWorkspaceOf")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  workspaceRoot: string,
) {
  const dotJj = path.join(workspaceRoot, ".jj");
  return yield* Effect.gen(function* () {
    const type = yield* fileSystem.readFileString(path.join(dotJj, "working_copy", "type"));
    if (type !== "jj_daemon") return null;
    const identity = yield* fileSystem.readFileString(
      path.join(dotJj, "working_copy", "workspace"),
    );
    const socket = yield* fileSystem.readLink(path.join(dotJj, "daemon.sock"));
    const field = (key: string) =>
      new RegExp(`^${key} = "([0-9a-f-]+)"$`, "m").exec(identity)?.[1] ?? null;
    const repositoryId = field("repository_id");
    const id = field("workspace_name");
    if (repositoryId === null || id === null) return null;
    const root = path.dirname(path.dirname(socket));
    return {
      root,
      id,
      backingRoot: path.join(root, JJ_VFS_BACKING_DIRECTORY, repositoryId, id),
    };
  }).pipe(Effect.orElseSucceed(() => null));
});

export const resolveJjRepoPaths = Effect.fn("JjRepo.resolveJjRepoPaths")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  workspaceRoot: string,
): Effect.fn.Return<JjRepoPaths, VcsError> {
  const resolvedWorkspaceRoot = yield* fileSystem
    .realPath(workspaceRoot)
    .pipe(Effect.orElseSucceed(() => workspaceRoot));
  const virtual = yield* virtualWorkspaceOf(fileSystem, path, resolvedWorkspaceRoot);
  const metadataRoot = virtual?.backingRoot ?? resolvedWorkspaceRoot;
  const repoPointer = path.join(metadataRoot, ".jj", "repo");
  const isMainWorkspace = yield* isDirectory(fileSystem, repoPointer);

  let mainWorkspaceRoot = resolvedWorkspaceRoot;
  if (!isMainWorkspace) {
    const pointerContents = yield* fileSystem.readFileString(repoPointer).pipe(
      Effect.mapError(
        (cause) =>
          new VcsRepositoryDetectionError({
            operation: "JjRepo.resolveJjRepoPaths",
            cwd: workspaceRoot,
            detail: "Could not read the Jujutsu workspace repository pointer.",
            cause,
          }),
      ),
    );
    const pointedRoot = mainWorkspaceRootFromRepoPointer(metadataRoot, pointerContents);
    mainWorkspaceRoot = yield* fileSystem
      .realPath(pointedRoot)
      .pipe(Effect.orElseSucceed(() => pointedRoot));
  }

  const gitDir = yield* resolveGitStore(fileSystem, path, mainWorkspaceRoot);

  return {
    workspaceRoot: resolvedWorkspaceRoot,
    mainWorkspaceRoot,
    gitDir,
    gitDiscoveryRoot: gitDir === path.join(mainWorkspaceRoot, ".git") ? mainWorkspaceRoot : gitDir,
    isSecondaryWorkspace: !isMainWorkspace,
  } satisfies JjRepoPaths;
});
