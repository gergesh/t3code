/**
 * Settling a thread removes its virtual workspace whole, and reopening mounts it again from the
 * commit it was on. What no commit holds is saved first. See docs/internals/jujutsu.md.
 */
// oxlint-disable effecttsgo/node-builtin-import -- file modes of two trees are compared entry by entry.
import * as NodeFSP from "node:fs/promises";

import type { GitCommandError } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as JjProcess from "../vcs/JjProcess.ts";
import { virtualWorkspaceOf } from "../vcs/JjRepo.ts";
import * as JjVcsDriver from "../vcs/JjVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  firstWithoutCopy,
  identicalCopy,
  listIgnoredFiles,
  mayLeaveCheckout,
  openCheckout,
  type IgnoredPath,
} from "../workspace/ignoredFiles.ts";
import { jjFailure } from "./JjFailure.ts";
import { inspectDisk } from "./JjStorageCleanup.ts";
import * as JjVfs from "./JjVfs.ts";
import {
  dropSettled,
  listSettled,
  savedFilesFolder,
  settledFolder,
  writeSettled,
  type SettledWorkspace,
} from "./JjVfsSettledRecord.ts";
import { readOverlayIndex } from "./vfsOverlayWorker.ts";

const OPERATION = "JjVfsSettle";
const COPY_TIMEOUT_MS = 300_000;

/** PURE. A repository among the paths of an overlay, which jj does not record, or null. */
export function nestedRepository(paths: Iterable<string>): string | null {
  const all = new Set(paths);
  for (const path of all) {
    const at = /^(.+?)\/\.(?:git|jj)(?:\/|$)/u.exec(path);
    if (at) return at[1]!;
    if (path.endsWith("/HEAD")) {
      const folder = path.slice(0, -"/HEAD".length);
      if (all.has(`${folder}/objects`) && all.has(`${folder}/refs`)) return folder;
    }
  }
  return null;
}

const sameModes = async (left: string, right: string): Promise<boolean> => {
  const [a, b] = await Promise.all([NodeFSP.lstat(left), NodeFSP.lstat(right)]);
  if (a.isSymbolicLink()) return true;
  if ((a.mode & 0o777) !== (b.mode & 0o777)) return false;
  if (!a.isDirectory()) return true;
  const names = await NodeFSP.readdir(left);
  for (const name of names)
    if (!(await sameModes(`${left}/${name}`, `${right}/${name}`))) return false;
  return true;
};

/** Whether `reference` has all that an unmounted overlay holds at `top`. False in doubt. */
const overlayMatches = async (
  overlay: string,
  entries: ReturnType<typeof readOverlayIndex>,
  top: string,
  reference: string,
) => {
  let found = false;
  try {
    for (const [name, { kind, data }] of entries) {
      if (name !== top && !name.startsWith(`${top}/`)) continue;
      found = true;
      const copy = `${reference}/${name}`;
      const same =
        kind === "d"
          ? (await NodeFSP.lstat(copy)).isDirectory()
          : kind === "l"
            ? (await NodeFSP.readlink(copy)) === data
            : await identicalCopy(`${overlay}/data/${data}`, copy);
      if (!same) return false;
    }
  } catch {
    return false;
  }
  return found;
};

/**
 * What settling a virtual workspace has to save, or why it must stay. Only reads, after a snapshot.
 * It compares every tracked file with the commit, which can take half a minute in a mount that has
 * not read them yet, so run it once before taking the lease that a reopened thread waits for.
 */
export const examineVirtualWorkspace = Effect.fn("JjVfsSettle.examine")(
  function* (directory: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const process = yield* VcsProcess.VcsProcess;
    const driver = yield* JjVcsDriver.JjVcsDriver;
    const virtual = yield* virtualWorkspaceOf(fileSystem, path, directory);
    if (virtual === null) return "not a virtual workspace";
    const { root, id } = virtual;
    const vfs = JjVfs.make({ fileSystem, path, process }, root);
    const workspace = (yield* vfs.records).find((entry) => entry.id === id);
    if (workspace === undefined || workspace.mount !== directory)
      return "T3 Code did not mount this workspace";
    const registered = (yield* driver.listWorkspaces(directory)).find(
      (entry) => entry.root === directory,
    );
    if (registered === undefined) return "jj does not list this workspace";
    const [lost] = yield* vfs.lostFolders(id);
    if (lost !== undefined) return `jjfsd set files aside in ${lost}`;

    const status = yield* JjProcess.jjCommand(process, OPERATION, directory, ["status"], {
      allowNonZeroExit: true,
      retryStaleWorkspace: false,
      timeoutMs: 60_000,
    });
    if (status.exitCode !== 0)
      return `working-copy snapshot failed: ${status.stderr.trim().split("\n")[0] ?? ""}`;
    const change = yield* driver.changeAt(directory, "@");
    const checkout = yield* openCheckout(directory);
    if (change === null || checkout === null || checkout.isMain || checkout.kind !== "jj")
      return "not a secondary workspace";
    const files = yield* listIgnoredFiles(checkout.git);
    if (!files.marked) return "the repository has no `# jw:trash` rules";

    const index = yield* fileSystem
      .readFileString(path.join(vfs.paths.state(id), "overlay", "index"))
      .pipe(Effect.orElseSucceed(() => ""));
    const overlay = yield* Effect.try({
      try: () => readOverlayIndex(index, true),
      catch: (cause) => jjFailure(OPERATION, directory, "Could not read its files.", cause),
    });
    const repository = nestedRepository(overlay.keys());
    if (repository !== null) return `contains a repository jj does not record (${repository})`;
    // Lists what the snapshot left out, such as a file over jj's size limit.
    const unrecorded = yield* inspectDisk(
      process,
      { cwd: directory, gitDir: checkout.git.gitDir, workTree: directory },
      null,
      change.commitId,
      "uncommitted-changes",
    );
    if (unrecorded !== null) return unrecorded;
    const own: IgnoredPath[] = [];
    for (const entry of files.precious)
      // What a new workspace would not get from the main checkout is its own, copy or not.
      if (
        !(yield* mayLeaveCheckout(directory, entry.path, "precious")) ||
        (yield* firstWithoutCopy(directory, workspace.mainWorkspaceRoot, [entry])) !== null
      )
        own.push(entry);
    return {
      change,
      gitDir: checkout.git.gitDir,
      index,
      own,
      precious: files.precious,
      registered,
      workspace,
    };
  },
  Effect.scoped,
  Effect.catch((cause) =>
    Effect.succeed(
      `it could not be inspected: ${"detail" in cause ? cause.detail : cause.message}`,
    ),
  ),
);

/**
 * Removes a virtual workspace that nothing uses. Returns why it stays mounted, or null once it is
 * gone and {@link findSettledWorkspace} finds what to bring it back from. Hold its workspace lease.
 */
export const settleVirtualWorkspace = Effect.fn("JjVfsSettle.settle")(function* (
  directory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const process = yield* VcsProcess.VcsProcess;
  const driver = yield* JjVcsDriver.JjVcsDriver;
  const deps = { fileSystem, path, process };
  const virtual = yield* virtualWorkspaceOf(fileSystem, path, directory);
  if (virtual === null) return "not a virtual workspace";
  const { root, id } = virtual;
  const vfs = JjVfs.make(deps, root);

  const settle = Effect.gen(function* () {
    const examined = yield* examineVirtualWorkspace(directory);
    if (typeof examined === "string") return examined;
    const { change, gitDir, index, own, precious, registered, workspace } = examined;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const folder = settledFolder(path, root, id);
        const target = savedFilesFolder(path, root, id);
        // Of an earlier attempt, which left the workspace whole.
        yield* fileSystem.remove(folder, { recursive: true, force: true });
        yield* fileSystem.makeDirectory(path.join(root, "settled"), {
          recursive: true,
          mode: 0o700,
        });
        yield* fileSystem.makeDirectory(folder, { mode: 0o700 });
        yield* fileSystem.makeDirectory(target, { mode: 0o700 });
        for (const { path: entry } of own) {
          yield* fileSystem.makeDirectory(path.dirname(path.join(target, entry)), {
            recursive: true,
            mode: 0o700,
          });
          yield* process.run({
            operation: OPERATION,
            command: "cp",
            args: ["-a", "-T", "--", path.join(directory, entry), path.join(target, entry)],
            cwd: root,
            timeoutMs: COPY_TIMEOUT_MS,
          });
        }
        if (own.length > 0)
          yield* process.run({
            operation: OPERATION,
            command: "sync",
            args: ["-f", target],
            cwd: root,
            timeoutMs: COPY_TIMEOUT_MS,
          });
        const unequal = yield* firstWithoutCopy(directory, target, own);
        if (unequal !== null) return `${unequal.path} could not be saved`;
        for (const { path: entry } of own)
          if (
            !(yield* Effect.promise(() =>
              sameModes(path.join(directory, entry), path.join(target, entry)).catch(() => false),
            ))
          )
            return `${entry} could not be saved with its permissions`;

        // An empty change without a description goes with its workspace, as jj does it.
        const edit =
          !change.empty || change.description !== "" || change.parentCommitIds.length !== 1;
        const kept = edit ? change : yield* driver.changeAt(directory, "@-");
        if (kept === null) return "the workspace has no commit to come back to";
        const changeId = yield* JjProcess.jjCommand(
          process,
          OPERATION,
          directory,
          ["log", "--no-graph", "-T", "change_id", "-r", kept.commitId],
          { ignoreWorkingCopy: true },
        );
        const settled: SettledWorkspace = {
          id,
          phase: "saved",
          mount: directory,
          mainWorkspaceRoot: workspace.mainWorkspaceRoot,
          gitDir,
          workspaceName: registered.name,
          commitId: kept.commitId,
          changeId: changeId.stdout.trim(),
          edit,
          saved: own.map((entry) => entry.path),
        };
        yield* writeSettled(deps, root, settled);
        const unmounted = yield* vfs.unmount(workspace).pipe(Effect.result);
        if (unmounted._tag === "Failure")
          return `it could not be unmounted: ${unmounted.failure.detail}`;
        // The unmount took a last snapshot. Any difference was written while this looked.
        const last = yield* driver.changeAt(workspace.mainWorkspaceRoot, `${registered.name}@`);
        const latestIndex = yield* fileSystem.readFileString(
          path.join(vfs.paths.state(id), "overlay", "index"),
        );
        if (last?.commitId !== change.commitId || latestIndex !== index)
          return "it was written to while it was being removed";
        const [lost] = yield* vfs.lostFolders(id);
        if (lost !== undefined) return `jjfsd set files aside in ${lost}`;
        // Writing in place changes neither: the kernel does it without jjfsd. So what is about to be
        // deleted is read once more, now that nothing can write to it.
        const saved = new Set(own);
        const overlay = readOverlayIndex(index, true);
        for (const entry of precious) {
          const reference = saved.has(entry) ? target : workspace.mainWorkspaceRoot;
          if (
            !(yield* Effect.promise(() =>
              overlayMatches(
                path.join(vfs.paths.state(id), "overlay"),
                overlay,
                entry.path,
                reference,
              ),
            ))
          )
            return `${entry.path} was written to while it was being removed`;
        }
        yield* writeSettled(deps, root, { ...settled, phase: "removing" });
        // From here a stopped server finishes the removal when it starts again.
        yield* vfs.destroy(workspace, registered.name).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("a settled virtual workspace is not fully removed yet", {
              directory,
              cause,
            }),
          ),
        );
        return null;
      }),
    ).pipe(
      Effect.catch((cause) =>
        Effect.succeed(
          `it could not be saved: ${"detail" in cause ? cause.detail : cause.message}`,
        ),
      ),
      Effect.tap((reason) =>
        reason === null
          ? Effect.void
          : Effect.gen(function* () {
              const settled = (yield* listSettled(deps, root)).find((entry) => entry.id === id);
              // Past this point the copies are the only ones, and only the removal can go on.
              if (settled?.phase === "removing") return;
              yield* vfs.ensureMounted(workspace);
              if (settled !== undefined) yield* dropSettled(deps, root, settled);
              yield* fileSystem.remove(settledFolder(path, root, id), {
                recursive: true,
                force: true,
              });
            }),
      ),
    );
  });
  return yield* vfs.exclusive(id, settle);
});

/** The settled workspace that was mounted at `mount`, unless it is there again. */
export const findSettledWorkspace = Effect.fn("JjVfsSettle.find")(function* (
  deps: JjVfs.JjVfsDeps,
  root: string,
  mount: string,
) {
  const settled = (yield* listSettled(deps, root)).find((entry) => entry.mount === mount);
  if (settled === undefined) return null;
  const vfs = JjVfs.make(deps, root);
  const workspaces = yield* vfs.records;
  const own = workspaces.find((entry) => entry.id === settled.id);
  if (own !== undefined) {
    if (settled.phase !== "removing") return null;
    yield* vfs.exclusive(own.id, vfs.destroy(own, settled.workspaceName));
  } else if (workspaces.some((entry) => entry.mount === mount)) {
    // It was mounted again, and the server stopped before it forgot this.
    yield* dropSettled(deps, root, settled);
    return null;
  }
  return settled;
});

/** The commit to reopen at: the recorded one, or what its change became since. */
export const settledRevision = Effect.fn("JjVfsSettle.revision")(function* (
  deps: Pick<JjVfs.JjVfsDeps, "process">,
  settled: SettledWorkspace,
): Effect.fn.Return<string, GitCommandError> {
  const cwd = settled.mainWorkspaceRoot;
  const resolve = (revset: string) =>
    JjProcess.jjCommand(
      deps.process,
      OPERATION,
      cwd,
      ["log", "--no-graph", "-T", 'commit_id ++ "\\n"', "-r", revset],
      { ignoreWorkingCopy: true, allowNonZeroExit: true },
    ).pipe(
      Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim().split("\n") : [])),
      Effect.map((commits) => (commits.length === 1 && commits[0] ? commits[0] : null)),
      Effect.orElseSucceed(() => null),
    );
  const known =
    (yield* resolve(`present(${settled.commitId}) & ::visible_heads()`)) ??
    (yield* resolve(`present(${settled.changeId})`)) ??
    (yield* resolve(`present(${settled.commitId})`));
  if (known !== null) return known;
  // jj has forgotten it. Git has not: it is pinned, and an import of a bookmark brings it back.
  const bookmark = `t3-restore-${settled.id}`;
  const gitPaths = { gitDir: settled.gitDir, cwd };
  const git = (args: ReadonlyArray<string>) =>
    JjProcess.colocatedGitCommand(deps.process, OPERATION, gitPaths, args);
  yield* git(["update-ref", `refs/heads/${bookmark}`, settled.commitId]).pipe(
    Effect.andThen(JjProcess.jjCommand(deps.process, OPERATION, cwd, ["git", "import"])),
    Effect.ensuring(
      JjProcess.jjCommand(deps.process, OPERATION, cwd, ["bookmark", "forget", bookmark]).pipe(
        Effect.andThen(git(["update-ref", "-d", `refs/heads/${bookmark}`])),
        Effect.ignore,
      ),
    ),
    Effect.mapError((cause) =>
      jjFailure(OPERATION, cwd, `Could not bring back commit ${settled.commitId}.`, cause),
    ),
  );
  return settled.commitId;
});

/** Forgets settled workspaces whose folder no thread uses any more. */
export const pruneSettledWorkspaces = Effect.fn("JjVfsSettle.prune")(function* (
  deps: JjVfs.JjVfsDeps,
  root: string,
  isUsed: (mount: string) => boolean,
) {
  for (const settled of yield* listSettled(deps, root)) {
    if (isUsed(settled.mount)) continue;
    // Finishes a removal that was cut short, which would else be mounted half-removed.
    yield* findSettledWorkspace(deps, root, settled.mount);
    yield* dropSettled(deps, root, settled);
  }
});
