// oxlint-disable effecttsgo/node-builtin-import -- the three exported name/path helpers are pure, so
// they cannot take the Path service; the operations below use the injected one.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectFileBackedSetting } from "@t3tools/shared/projectSettings";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import type { VcsWorkflowOps } from "./JjWorkflowOps.ts";
import * as JjProcess from "../vcs/JjProcess.ts";
import type { JjRepoPaths } from "../vcs/JjRepo.ts";
import {
  HEAD_REVSET,
  literalFilesetPath,
  localBookmarkRevset,
  refNameToRevset,
  splitRemoteRefName,
} from "../vcs/JjRevset.ts";
import type { JjVcsDriverShape } from "../vcs/JjVcsDriver.ts";
import { clearWorkspaceBookmark, writeWorkspaceBookmark } from "../vcs/JjWorkspaceBookmark.ts";
import type * as VcsProcess from "../vcs/VcsProcess.ts";
import { jjFailure, mapJjFailure } from "./JjFailure.ts";
import { recordRemovedTrash } from "../workspace/removedTrash.ts";
import { createVirtualWorkspace, isAbandonedBacking, removeVirtualWorkspace } from "./JjVfs.ts";
import { refreshVirtualBase, repositoryIdOf } from "./JjVfsBase.ts";
import { findSettledWorkspace, settledRevision } from "./JjVfsSettle.ts";
import { dropSettled, savedFilesFolder } from "./JjVfsSettledRecord.ts";
import {
  assertBookmarkUsable,
  trackRemoteBookmark,
  writeBookmarkUpstreamConfig,
  type JjRemoteOps,
} from "./JjRemotes.ts";
import { resolveWorkspaceRefName, strandedSegmentRows } from "./JjStatus.ts";

const WORKSPACE_NAME_PREFIX = "t3-";
const WORKSPACE_DIGEST_LENGTH = 8;
const WORKSPACE_ADD_TIMEOUT_MS = 300_000;
const WORKSPACE_NAME_PATTERN = new RegExp(
  `^${WORKSPACE_NAME_PREFIX}.+-[0-9a-f]{${WORKSPACE_DIGEST_LENGTH}}$`,
);

function bookmarkDigest(refName: string): string {
  return NodeCrypto.createHash("sha256")
    .update(refName)
    .digest("hex")
    .slice(0, WORKSPACE_DIGEST_LENGTH);
}

/**
 * `t3-<bookmark with "/" → "-">-<8 hex of sha256(bookmark)>`. The digest is not decoration:
 * without it `a/b` and `a-b` both map to `t3-a-b`, the second `jj workspace add` fails on the
 * duplicate name, and `listRefs` attributes one workspace root to two bookmarks.
 */
export function workspaceNameForRef(refName: string): string {
  return `${WORKSPACE_NAME_PREFIX}${refName.replaceAll("/", "-")}-${bookmarkDigest(refName)}`;
}

/** True for any name {@link workspaceNameForRef} could have produced. Never true for `default`. */
export function isT3WorkspaceName(name: string): boolean {
  return WORKSPACE_NAME_PATTERN.test(name);
}

/**
 * `<worktreesDir>/<repoName>/<refName with "/" → "-">`, the layout
 * `AgentSessionScanner.isT3ManagedWorktree` and `ReviewService.assertWorkspaceBoundCwd` classify
 * by string prefix. A workspace outside it stops being recognised as a thread environment.
 */
export function defaultWorkspacePathForRef(input: {
  readonly worktreesDir: string;
  readonly mainWorkspaceRoot: string;
  readonly refName: string;
}): string {
  return NodePath.join(
    input.worktreesDir,
    NodePath.basename(input.mainWorkspaceRoot),
    input.refName.replaceAll("/", "-"),
  );
}

export interface JjWorkspaceOpsDeps {
  readonly driver: JjVcsDriverShape;
  readonly process: VcsProcess.VcsProcess["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly worktreesDir: string;
  readonly bookmarkTo: JjRemoteOps["bookmarkTo"];
  /** Where virtual workspaces live, and whether new ones are made; absent writes files to disk. */
  readonly virtualWorkspaces?: {
    readonly root: string;
    readonly enabled: Effect.Effect<boolean>;
  };
}

export type JjWorkspaceOps = Pick<
  VcsWorkflowOps,
  "createWorktree" | "removeWorktree" | "pruneWorktrees"
>;

// Cleanup temporarily moves workspace paths; repo-wide pruning must not observe that hold.
export const workspacePruneLock = Semaphore.makeUnsafe(1);

export const makeJjWorkspaces = (deps: JjWorkspaceOpsDeps): JjWorkspaceOps => {
  const { bookmarkTo, driver, fileSystem, path, process, worktreesDir } = deps;

  const run = JjProcess.jjRunner(process);
  // Serialize each repository's adds and rollback without blocking unrelated repositories.
  const createLocks = Effect.runSync(KeyedLock.make<string>());

  const canonicalize = Effect.fn("JjWorkspaces.canonicalize")(function* (value: string) {
    let ancestor = path.resolve(value);
    const suffix: string[] = [];
    while (true) {
      const resolved = yield* fileSystem.realPath(ancestor).pipe(Effect.option);
      if (Option.isSome(resolved)) return path.join(resolved.value, ...suffix);
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return value;
      suffix.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  });

  const isJjWorkspaceDirectory = (candidate: string) =>
    fileSystem.exists(path.join(candidate, ".jj")).pipe(Effect.orElseSucceed(() => false));

  const forgetWorkspace = (
    operation: string,
    paths: { readonly mainWorkspaceRoot: string; readonly gitDir: string },
    name: string,
  ) =>
    run(operation, paths.mainWorkspaceRoot, ["workspace", "forget", name], {
      allowNonZeroExit: true,
      timeoutMs: 30_000,
    }).pipe(
      Effect.tap(() =>
        clearWorkspaceBookmark(process, {
          gitDir: paths.gitDir,
          cwd: paths.mainWorkspaceRoot,
          workspaceName: name,
        }),
      ),
    );

  /** What T3 Code keeps for a virtual workspace that is about to be forgotten, if it is one. */
  const discardVirtual = (workspace: { readonly name: string; readonly root: string }) =>
    removeVirtualWorkspace(
      { fileSystem, path, process },
      workspace.root,
      workspace.name,
      deps.virtualWorkspaces?.root,
    ).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("could not remove a virtual workspace's data", { workspace, cause }),
      ),
    );

  const pruneGitWorktrees = (operation: string, gitDir: string, cwd: string) =>
    JjProcess.colocatedGitCommand(
      process,
      operation,
      { gitDir, workTree: cwd, cwd },
      ["worktree", "prune"],
      { allowNonZeroExit: true, timeoutMs: 15_000 },
    ).pipe(Effect.ignore);

  const removeIfOnlyJjMetadata = Effect.fn("JjWorkspaces.removeIfOnlyJjMetadata")(function* (
    directory: string,
  ) {
    const entries = yield* fileSystem
      .readDirectory(directory)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    if (entries.length === 0 || (entries.length === 1 && entries[0] === ".jj")) {
      yield* fileSystem.remove(directory, { recursive: true }).pipe(Effect.ignore);
    }
  });

  const createWorkspace = Effect.fn("JjWorkspaces.createWorkspace")(function* (
    paths: JjRepoPaths & { readonly gitDir: string },
    input: Parameters<JjWorkspaceOps["createWorktree"]>[0],
    options?: Parameters<JjWorkspaceOps["createWorktree"]>[1],
  ) {
    const operation = "JjWorkspaces.createWorktree";

    const remoteNames = yield* driver
      .listRemoteNames(input.cwd)
      .pipe(mapJjFailure(operation, input.cwd, "Could not read this repository's remotes."));
    // Resolve the selected base before tracking can create a same-named local bookmark.
    // Launch may pass a commit as refName while retaining the selected ref in baseRefName.
    let baseRefNameForConfig: string | undefined;
    let comparisonRef: string | undefined;
    // `HEAD` names no branch to compare with, and Git's own can point at an unrelated one.
    if (
      input.newRefName !== undefined &&
      input.baseRefName !== undefined &&
      input.baseRefName !== "HEAD"
    ) {
      yield* JjProcess.exportBookmarks(process, operation, paths.mainWorkspaceRoot).pipe(
        mapJjFailure(operation, input.cwd, "Could not export bookmarks to Git."),
      );
      let fullRef: string | undefined;
      if (input.baseRefName.startsWith("refs/remotes/")) {
        fullRef = input.baseRefName;
      } else {
        const resolved = yield* JjProcess.colocatedGitCommand(
          process,
          operation,
          { gitDir: paths.gitDir, cwd: input.cwd },
          ["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", input.baseRefName],
          { allowNonZeroExit: true, timeoutMs: 10_000 },
        ).pipe(mapJjFailure(operation, input.cwd, "Could not resolve the selected base ref."));
        if (resolved.exitCode === 0) {
          fullRef = resolved.stdout.trim();
        } else {
          const primaryRemote = yield* driver
            .resolvePrimaryRemoteName(input.cwd)
            .pipe(mapJjFailure(operation, input.cwd, "Could not resolve the primary remote."));
          const bookmarks = yield* driver
            .listBookmarks(input.cwd)
            .pipe(mapJjFailure(operation, input.cwd, "Could not list Jujutsu bookmarks."));
          if (
            primaryRemote !== null &&
            bookmarks.some(
              (bookmark) =>
                bookmark.remote === primaryRemote && bookmark.name === input.baseRefName,
            )
          ) {
            fullRef = `refs/remotes/${primaryRemote}/${input.baseRefName}`;
          }
        }
      }
      if (fullRef?.startsWith("refs/heads/")) {
        baseRefNameForConfig = fullRef.slice("refs/heads/".length);
      } else if (fullRef?.startsWith("refs/remotes/")) {
        const remote = splitRemoteRefName(fullRef.slice("refs/remotes/".length), remoteNames);
        if (remote !== null) {
          baseRefNameForConfig = remote.name;
          comparisonRef = fullRef;
        }
      }
    }
    const remoteBase = splitRemoteRefName(input.refName, remoteNames);
    if (remoteBase !== null) {
      // Tracked whenever a remote base is named, not only alongside `newRefName`: otherwise
      // `jj workspace add -r bookmarks(exact:"origin/featX")` registers a workspace and then
      // fails on an empty revision set, leaving a half-created directory behind.
      yield* trackRemoteBookmark({
        process,
        operation,
        cwd: input.cwd,
        gitDir: paths.gitDir,
        remoteName: remoteBase.remote,
        name: remoteBase.name,
      });
    }
    const baseRef = remoteBase?.name ?? input.refName;
    const targetRef = input.newRefName ?? baseRef;
    const workspaceName = workspaceNameForRef(targetRef);

    const workspaces = yield* driver
      .listWorkspaces(input.cwd)
      .pipe(mapJjFailure(operation, input.cwd, "Could not list Jujutsu workspaces."));
    const existing = workspaces.find((workspace) => workspace.name === workspaceName);

    if (existing !== undefined) {
      const existingRoot = existing.root;
      const abandoned =
        deps.virtualWorkspaces !== undefined &&
        (yield* isAbandonedBacking(
          { fileSystem, path, process },
          deps.virtualWorkspaces.root,
          existingRoot,
        ));
      const healthy =
        !abandoned &&
        (yield* fileSystem.exists(existingRoot).pipe(Effect.orElseSucceed(() => false))) &&
        (yield* isJjWorkspaceDirectory(existingRoot));
      if (healthy) {
        if (input.newRefName !== undefined) {
          return yield* jjFailure(
            operation,
            input.cwd,
            `Bookmark ${targetRef} already has a workspace.`,
          );
        }
        return {
          worktree: { path: existingRoot, refName: targetRef },
          newlyCreated: false as const,
        };
      }
      // A registered workspace whose directory is gone, or that holds no `.jj`, is the
      // half-created state a failed `jj workspace add` leaves behind.
      yield* discardVirtual(existing);
      yield* forgetWorkspace(operation, paths, workspaceName).pipe(Effect.ignore);
      if (abandoned) {
        yield* fileSystem.remove(existingRoot, { recursive: true }).pipe(Effect.ignore);
      } else {
        yield* removeIfOnlyJjMetadata(existingRoot);
      }
      // Forget cannot remove Git's registration when the directory was already deleted.
      yield* pruneGitWorktrees(operation, paths.gitDir, paths.mainWorkspaceRoot).pipe(
        workspacePruneLock.withPermit,
      );
    }

    const requestedPath =
      input.path ??
      defaultWorkspacePathForRef({
        worktreesDir: options?.worktreesDirectory ?? worktreesDir,
        mainWorkspaceRoot: paths.mainWorkspaceRoot,
        refName: targetRef,
      });
    const resolvedRequestedPath = yield* canonicalize(requestedPath);
    const takenByAnotherWorkspace = workspaces.some(
      (workspace) => workspace.name !== workspaceName && workspace.root === resolvedRequestedPath,
    );
    const worktreePath = takenByAnotherWorkspace
      ? `${requestedPath}-${bookmarkDigest(targetRef)}`
      : requestedPath;

    const destinationExisted = yield* fileSystem
      .exists(worktreePath)
      .pipe(Effect.orElseSucceed(() => false));
    if (destinationExisted) {
      const entries = yield* fileSystem
        .readDirectory(worktreePath)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      if (entries.length > 0) {
        return yield* jjFailure(
          operation,
          input.cwd,
          `${worktreePath} already exists and is not a Jujutsu workspace.`,
        );
      }
    }

    yield* assertBookmarkUsable(driver, operation, input.cwd, targetRef);
    let baseRevset = refNameToRevset(baseRef, remoteNames);
    const bookmarks = yield* driver
      .listBookmarks(input.cwd)
      .pipe(mapJjFailure(operation, input.cwd, "Could not list Jujutsu bookmarks."));
    if (bookmarks.some((bookmark) => bookmark.remote === null && bookmark.name === baseRef)) {
      // A bookmark outranks any other reading of the name.
    } else if (baseRef === "HEAD") {
      baseRevset = HEAD_REVSET;
    } else {
      const resolved = yield* JjProcess.colocatedGitCommand(
        process,
        operation,
        { gitDir: paths.gitDir, workTree: input.cwd, cwd: input.cwd },
        [
          "rev-parse",
          "--verify",
          "--end-of-options",
          `${baseRef === "-" ? "@{-1}" : baseRef}^{commit}`,
        ],
        { allowNonZeroExit: true, timeoutMs: 10_000 },
      ).pipe(mapJjFailure(operation, input.cwd, `Could not resolve base ${baseRef}.`));
      if (resolved.exitCode === 0) {
        baseRevset = resolved.stdout.trim();
      }
    }
    // A new name gets no bookmark here: an empty bookmark on the base is noise in every log, and
    // push or commit creates it on the work itself. The record below keeps the name until then.
    const localBookmarkNames = new Set(
      bookmarks.filter((bookmark) => bookmark.remote === null).map((bookmark) => bookmark.name),
    );
    if (input.newRefName !== undefined && localBookmarkNames.has(input.newRefName)) {
      return yield* jjFailure(operation, input.cwd, `Bookmark ${input.newRefName} already exists.`);
    }
    // A thread whose workspace vanished before its first commit is re-created by name alone,
    // and that name has no bookmark yet. It starts over on the default bookmark.
    const resumesUnbornName =
      input.newRefName === undefined &&
      baseRevset === localBookmarkRevset(baseRef) &&
      !localBookmarkNames.has(baseRef);
    const recordedName = input.newRefName ?? (resumesUnbornName ? baseRef : undefined);
    let startRevset = baseRevset;
    if (resumesUnbornName) {
      const defaultBookmark = yield* driver
        .resolveDefaultBookmark(input.cwd)
        .pipe(Effect.orElseSucceed(() => null));
      startRevset = defaultBookmark === null ? "trunk()" : localBookmarkRevset(defaultBookmark);
    }

    const vfs = deps.virtualWorkspaces;
    const services = { fileSystem, path, process };
    // A settled thread's virtual workspace comes back on the commit and with the files it had.
    const settled =
      vfs === undefined
        ? null
        : yield* findSettledWorkspace(services, vfs.root, resolvedRequestedPath);
    if (settled !== null) startRevset = yield* settledRevision(services, settled);

    // jj creates only the leaf directory; a missing parent fails with "Cannot access ...".
    yield* fileSystem
      .makeDirectory(path.dirname(worktreePath), { recursive: true })
      .pipe(mapJjFailure(operation, input.cwd, `Could not create ${path.dirname(worktreePath)}.`));

    // `git submodule update` needs a Git worktree; every other workspace stays jj-only.
    const colocate = yield* run(
      operation,
      input.cwd,
      ["file", "list", "-r", startRevset, "--", literalFilesetPath(".gitmodules")],
      { ignoreWorkingCopy: true, timeoutMs: 20_000 },
    ).pipe(
      mapJjFailure(operation, input.cwd, "Could not read the base revision's files."),
      Effect.map((result) => result.stdout.trim().length > 0),
    );
    const savedFolder =
      vfs === undefined || settled === null ? "" : savedFilesFolder(path, vfs.root, settled.id);
    const virtual =
      !colocate &&
      vfs !== undefined &&
      (yield* vfs.enabled) &&
      (yield* createVirtualWorkspace(services, vfs.root, {
        mount: worktreePath,
        mainWorkspaceRoot: paths.mainWorkspaceRoot,
        workspaceName,
        startRevset,
        ...(settled === null
          ? {}
          : {
              resume: {
                edit: settled.edit,
                saved: { folder: savedFolder, paths: settled.saved },
              },
            }),
      }).pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          // Files on disk instead would hide that, and it can work again on the next try.
          settled !== null
            ? jjFailure(
                operation,
                input.cwd,
                `Could not mount this thread's workspace again: ${cause.detail} Its work is commit ${settled.commitId}${settled.saved.length === 0 ? "" : `, and its local files are in ${savedFolder}`}.`,
                cause,
              )
            : Effect.logWarning("could not make a virtual workspace; writing its files to disk", {
                worktreePath,
                cause,
              }).pipe(Effect.as(false)),
        ),
      ));
    // `-r X` means "@ is a fresh empty child of X": the thread's edits land in `@`.
    const addWorkspace = run(
      operation,
      input.cwd,
      [
        "workspace",
        "add",
        // Explicit both ways: jj 0.47 colocates a child of a colocated repo by default.
        colocate ? "--colocate" : "--no-colocate",
        "--name",
        workspaceName,
        "-r",
        startRevset,
        worktreePath,
      ],
      { timeoutMs: WORKSPACE_ADD_TIMEOUT_MS },
    ).pipe(
      mapJjFailure(operation, input.cwd, `Could not create a workspace at ${worktreePath}.`),
      // jj can register the workspace and then fail, and a retry on a registered name fails
      // with "Workspace named '<name>' already exists".
      Effect.onError(() =>
        forgetWorkspace(operation, paths, workspaceName).pipe(
          Effect.ignore,
          Effect.andThen(
            destinationExisted
              ? Effect.void
              : fileSystem.remove(worktreePath, { recursive: true }).pipe(Effect.ignore),
          ),
        ),
      ),
    );
    if (!virtual) yield* addWorkspace;
    if (settled !== null && vfs !== undefined) {
      if (!virtual) {
        // Virtual workspaces were turned off since. The same work goes on in a regular one.
        yield* Effect.gen(function* () {
          if (settled.edit)
            yield* run(operation, worktreePath, ["edit", startRevset], { allowNonZeroExit: true });
          for (const file of settled.saved) {
            yield* fileSystem.makeDirectory(path.dirname(path.join(worktreePath, file)), {
              recursive: true,
            });
            yield* fileSystem.copy(path.join(savedFolder, file), path.join(worktreePath, file), {
              preserveTimestamps: true,
            });
          }
        }).pipe(
          mapJjFailure(operation, input.cwd, `Could not put back the files in ${savedFolder}.`),
          Effect.onError(() =>
            run(operation, paths.mainWorkspaceRoot, ["workspace", "remove", workspaceName], {
              allowNonZeroExit: true,
            }).pipe(Effect.ignore),
          ),
        );
      }
      // The project's setup must not write the main checkout's files over the thread's own.
      yield* recordRemovedTrash(path.dirname(vfs.root), worktreePath, []).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        mapJjFailure(operation, input.cwd, "Could not record the reopened workspace."),
      );
      yield* dropSettled(services, vfs.root, settled);
    }
    if (virtual && vfs !== undefined) {
      yield* refreshVirtualBase(
        vfs.root,
        repositoryIdOf(paths.mainWorkspaceRoot),
        paths.mainWorkspaceRoot,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.forkDetach,
      );
    }
    if (recordedName !== undefined) {
      yield* writeWorkspaceBookmark(process, {
        gitDir: paths.gitDir,
        cwd: input.cwd,
        workspaceName,
        bookmark: recordedName,
      });
    }

    // gh consumes a provider branch name; T3 retains the full selected remote for comparison.
    return {
      worktree: { path: worktreePath, refName: targetRef },
      newlyCreated: true as const,
      gitConfig: {
        process,
        gitDir: paths.gitDir,
        cwd: input.cwd,
        targetRef,
        ...(remoteBase !== null ? { upstreamRemoteName: remoteBase.remote } : {}),
        ...(input.newRefName !== undefined ? { newRefName: input.newRefName } : {}),
        ...(baseRefNameForConfig !== undefined ? { baseRefName: baseRefNameForConfig } : {}),
        ...(comparisonRef !== undefined ? { comparisonRef } : {}),
      },
    };
  });

  const createWorktree: JjWorkspaceOps["createWorktree"] = Effect.fn("JjWorkspaces.createWorktree")(
    function* (input, options) {
      const operation = "JjWorkspaces.createWorktree";
      const paths = yield* driver
        .ensureUsable(operation, input.cwd)
        .pipe(mapJjFailure(operation, input.cwd, "This Jujutsu repository cannot be used."));
      const created = yield* createLocks.withLock(
        paths.mainWorkspaceRoot,
        createWorkspace(paths, input, options),
      );
      yield* driver.invalidateRepoCaches(paths.mainWorkspaceRoot);
      if (!created.newlyCreated) return { worktree: created.worktree };
      const worktreePath = created.worktree.path;
      const progress = options?.progress;
      if (progress?.onWorktreeClaimed) {
        yield* progress.onWorktreeClaimed(worktreePath);
      }
      yield* createLocks.withLock(
        paths.mainWorkspaceRoot,
        writeWorktreeGitConfig(created.gitConfig),
      );
      const hasSubmodules = yield* fileSystem
        .exists(path.join(worktreePath, ".gitmodules"))
        .pipe(Effect.orElseSucceed(() => false));
      if (hasSubmodules) {
        const projectFile =
          options?.submodules != null
            ? null
            : yield* fileSystem.readFileString(path.join(worktreePath, T3_PROJECT_FILE_NAME)).pipe(
                Effect.flatMap((contents) => {
                  const parsed = parseT3ProjectFile(contents);
                  return parsed === null
                    ? Effect.logWarning("t3.json is invalid; initializing submodules recursively", {
                        worktreePath,
                      }).pipe(Effect.as(null))
                    : Effect.succeed(parsed);
                }),
                Effect.orElseSucceed(() => null),
              );
        const mode = resolveProjectFileBackedSetting(
          "worktreeSubmodules",
          options?.submodules ?? null,
          projectFile,
        );
        if (mode.value === "none") {
          if (progress?.onSubmodulesDisabled) {
            yield* progress.onSubmodulesDisabled({
              source: mode.source === "t3.json" ? "t3.json" : "settings",
            });
          }
        } else {
          if (progress?.onSubmodulesStarted) {
            yield* progress.onSubmodulesStarted();
          }
          yield* process
            .run({
              operation: `${operation}.updateSubmodules`,
              command: "git",
              cwd: worktreePath,
              args: [
                "submodule",
                "update",
                "--init",
                ...(mode.value === "recursive" ? ["--recursive"] : []),
              ],
              env: { LC_ALL: "C" },
              allowNonZeroExit: true,
              timeoutMs: WORKSPACE_ADD_TIMEOUT_MS,
            })
            .pipe(
              Effect.flatMap((result) =>
                Effect.gen(function* () {
                  // VcsProcess buffers stderr, where Git writes submodule progress.
                  if (progress?.onSubmoduleLine) {
                    for (const line of `${result.stdout}\n${result.stderr}`.split(/\r?\n/)) {
                      if (line.length > 0) yield* progress.onSubmoduleLine(line);
                    }
                  }
                  if (result.exitCode !== 0) {
                    return yield* jjFailure(operation, worktreePath, result.stderr.trim());
                  }
                }),
              ),
              Effect.matchEffect({
                onFailure: (cause) =>
                  Effect.logWarning(
                    "worktree submodule checkout failed; submodule paths are empty",
                    {
                      worktreePath,
                      cause,
                    },
                  ).pipe(
                    Effect.andThen(
                      progress?.onSubmodulesFinished
                        ? progress.onSubmodulesFinished({ ok: false, detail: cause.message })
                        : Effect.void,
                    ),
                  ),
                onSuccess: () =>
                  progress?.onSubmodulesFinished
                    ? progress.onSubmodulesFinished({ ok: true, detail: null })
                    : Effect.void,
              }),
            );
        }
      }
      return { worktree: created.worktree };
    },
  );

  const removeWorktree: JjWorkspaceOps["removeWorktree"] = Effect.fn("JjWorkspaces.removeWorktree")(
    function* (input) {
      const operation = "JjWorkspaces.removeWorktree";
      const paths = yield* driver
        .ensureUsable(operation, input.cwd)
        .pipe(mapJjFailure(operation, input.cwd, "This Jujutsu repository cannot be used."));
      const workspaces = yield* driver
        .listWorkspaces(input.cwd)
        .pipe(mapJjFailure(operation, input.cwd, "Could not list Jujutsu workspaces."));

      const target = yield* canonicalize(input.path);
      const matched = workspaces.find((workspace) => workspace.root === target);

      if (matched === undefined) {
        const directoryExists = yield* fileSystem
          .exists(input.path)
          .pipe(mapJjFailure(operation, input.cwd, `Could not inspect ${input.path}.`));
        if (!directoryExists) {
          yield* pruneGitWorktrees(operation, paths.gitDir, paths.mainWorkspaceRoot).pipe(
            workspacePruneLock.withPermit,
          );
          return;
        }
        return yield* jjFailure(
          operation,
          input.cwd,
          `No Jujutsu workspace is registered at ${input.path}.`,
        );
      }
      if (matched.name === "default" || matched.root === paths.mainWorkspaceRoot) {
        // Keep the main-workspace guard before any bookmark movement or filesystem mutation.
        return yield* jjFailure(
          operation,
          input.cwd,
          `${input.path} is the main Jujutsu workspace and cannot be removed.`,
        );
      }

      const directoryExists = yield* fileSystem
        .exists(matched.root)
        .pipe(Effect.orElseSucceed(() => false));
      if (!directoryExists) {
        yield* discardVirtual(matched);
        yield* forgetWorkspace(operation, paths, matched.name).pipe(Effect.ignore);
        yield* driver.invalidateRepoCaches(paths.mainWorkspaceRoot);
        yield* pruneGitWorktrees(operation, paths.gitDir, paths.mainWorkspaceRoot).pipe(
          workspacePruneLock.withPermit,
        );
        return;
      }

      // `currentChange`, not `changeAt`: `changeAt` always passes `--ignore-working-copy` and so
      // reports the last snapshot, under which an agent that just wrote files reads as empty.
      const change = yield* driver.currentChange(input.path).pipe(Effect.option);
      const segment = yield* driver
        .currentSegment(input.path)
        .pipe(mapJjFailure(operation, input.path, "Could not read the workspace segment."));
      const stranded = strandedSegmentRows(segment).length > 0;
      // An unreadable workspace is not a licence to delete it.
      const dirty = Option.isNone(change) || !change.value.empty || stranded;

      if (dirty && input.force !== true) {
        return yield* jjFailure(
          operation,
          input.cwd,
          "Workspace has uncommitted or unbookmarked changes. Force removal deletes the workspace directory. Only snapshotted Jujutsu changes are retained; ignored files and files excluded by snapshot size limits may be lost.",
        );
      }

      const segmentBookmark = yield* resolveWorkspaceRefName(driver, input.path, segment).pipe(
        mapJjFailure(operation, input.path, "Could not resolve the workspace bookmark."),
      );
      if (stranded && segmentBookmark !== null) {
        // `jj workspace add -r <bookmark>` leaves the bookmark on the base, so the agent's own
        // commits sit on no ref. Moving the bookmark to `@-` first is the jj spelling of what
        // git's worktree branch does for free; a failure here must not block the removal.
        yield* bookmarkTo({
          cwd: input.path,
          name: segmentBookmark,
          revset: "@-",
          operation,
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("could not move the workspace bookmark before removing it", {
              worktreePath: input.path,
              bookmark: segmentBookmark,
              cause,
            }),
          ),
        );
      }

      const removedVirtual = yield* removeVirtualWorkspace(
        { fileSystem, path, process },
        matched.root,
        matched.name,
        deps.virtualWorkspaces?.root,
      ).pipe(mapJjFailure(operation, input.cwd, `Could not remove workspace ${matched.name}.`));
      if (!removedVirtual) {
        yield* run(operation, paths.mainWorkspaceRoot, ["workspace", "remove", matched.name], {
          timeoutMs: WORKSPACE_ADD_TIMEOUT_MS,
        }).pipe(mapJjFailure(operation, input.cwd, `Could not remove workspace ${matched.name}.`));
      }
      yield* driver.invalidateRepoCaches(paths.mainWorkspaceRoot);
    },
  );

  const pruneWorktrees: JjWorkspaceOps["pruneWorktrees"] = Effect.fn("JjWorkspaces.pruneWorktrees")(
    function* (input) {
      const operation = "JjWorkspaces.pruneWorktrees";
      const paths = yield* driver
        .ensureUsable(operation, input.cwd)
        .pipe(mapJjFailure(operation, input.cwd, "This Jujutsu repository cannot be used."));
      const workspaces = yield* driver
        .listWorkspaces(input.cwd)
        .pipe(mapJjFailure(operation, input.cwd, "Could not list Jujutsu workspaces."));

      for (const workspace of workspaces) {
        // The name filter keeps a user's own workspace on an unmounted volume registered; only
        // directories T3 created are reclaimed. `default` can never match.
        if (!isT3WorkspaceName(workspace.name)) {
          continue;
        }
        const present = yield* fileSystem
          .exists(workspace.root)
          .pipe(Effect.orElseSucceed(() => false));
        if (present) {
          continue;
        }
        yield* discardVirtual(workspace);
        yield* forgetWorkspace(operation, paths, workspace.name).pipe(Effect.ignore);
        yield* driver.invalidateRepoCaches(paths.mainWorkspaceRoot);
      }

      // A colocated repository can hold `git worktree` admin entries created before jj detection
      // was enabled, and nothing else reclaims them once the project routes to the jj arm.
      yield* pruneGitWorktrees(operation, paths.gitDir, paths.mainWorkspaceRoot);
    },
    workspacePruneLock.withPermit,
  );

  return { createWorktree, removeWorktree, pruneWorktrees };
};

/**
 * The per-thread PR base and upstream, written where git records them. A jj bookmark is
 * `refs/heads/<name>` in the colocated store, so the whole git-side PR machinery reads these back.
 * The upstream keys go on the thread's own bookmark, not on the base it was cut from: they are what
 * `resolveBranchHeadContext` reads to decide whether a pull request head is cross-repository.
 */
const writeWorktreeGitConfig = Effect.fn("JjWorkspaces.writeWorktreeGitConfig")(function* (input: {
  readonly process: VcsProcess.VcsProcess["Service"];
  readonly gitDir: string | null;
  readonly cwd: string;
  readonly targetRef: string;
  readonly upstreamRemoteName?: string;
  readonly newRefName?: string;
  readonly baseRefName?: string;
  readonly comparisonRef?: string;
}): Effect.fn.Return<void, never> {
  const gitDir = input.gitDir;
  if (gitDir === null) {
    return;
  }
  if (input.upstreamRemoteName !== undefined) {
    yield* writeBookmarkUpstreamConfig(input.process, {
      gitDir,
      cwd: input.cwd,
      name: input.targetRef,
      remoteName: input.upstreamRemoteName,
    });
  }
  if (input.newRefName === undefined || input.baseRefName === undefined) {
    return;
  }
  yield* JjProcess.colocatedGitCommand(
    input.process,
    "JjWorkspaces.writeWorktreeGitConfig",
    { gitDir, cwd: input.cwd },
    ["config", `branch.${input.newRefName}.gh-merge-base`, input.baseRefName],
    { allowNonZeroExit: true, timeoutMs: 10_000 },
  ).pipe(Effect.ignore);
  if (input.comparisonRef !== undefined) {
    yield* JjProcess.colocatedGitCommand(
      input.process,
      "JjWorkspaces.writeWorktreeGitConfig",
      { gitDir, cwd: input.cwd },
      ["config", `branch.${input.newRefName}.t3-merge-base-ref`, input.comparisonRef],
      { allowNonZeroExit: true, timeoutMs: 10_000 },
    ).pipe(Effect.ignore);
  }
});
