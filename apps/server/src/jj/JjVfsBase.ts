/**
 * The state folder a virtual workspace starts from: one btrfs subvolume per project, with the main
 * checkout's rebuildable files, snapshotted whole because jjfsd renames files between its parts.
 * All of it may fail, and a workspace then starts without. See docs/internals/jujutsu.md.
 */
// oxlint-disable effecttsgo/node-builtin-import -- a digest and random names; neither needs a service.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { runServerWorker } from "../vcs/worktreeRemoval.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  layerCheckoutInspection,
  ignoredAtCommit,
  listIgnoredFiles,
  mayLeaveCheckout,
  openCheckout,
  type Checkout,
} from "../workspace/ignoredFiles.ts";
import { isInstalling } from "../workspace/removedTrash.ts";
import { OVERLAY_INDEX_VERSION, type OverlayJob } from "./vfsOverlayWorker.ts";

const OPERATION = "JjVfsBase";
/** A snapshot can wait for a btrfs transaction; past this an install is the better bet. */
const PREFILL_TIMEOUT = Duration.seconds(15);
const BUILD_TIMEOUT = Duration.minutes(10);
/** An install writes for a while after its package manager's process is gone, or between two. */
const QUIET_MS = 10_000;
const READY_PREFIX = "ready-";
/** Raise it when `mayLeaveCheckout` starts to leave out more. */
const BASE_RULES = 2;

class JjVfsBaseError extends Schema.TaggedError<JjVfsBaseError>()("JjVfsBaseError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const BaseJson = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(OVERLAY_INDEX_VERSION),
    /** A base made under other rules is not used, and the next refresh replaces it. */
    rules: Schema.Literal(BASE_RULES),
    mainWorkspaceRoot: Schema.String,
    /** The subvolume in this folder. */
    state: Schema.String,
    fingerprint: Schema.String,
    paths: Schema.Array(Schema.String),
  }),
);
const decodeBase = Schema.decodeUnknownEffect(BaseJson);
const encodeBase = Schema.encodeEffect(BaseJson);
const encodeJob = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const repositoryIdOf = (mainWorkspaceRoot: string) =>
  NodeCrypto.createHash("sha256").update(mainWorkspaceRoot).digest("hex").slice(0, 16);

/** One build, and one change of the ready snapshot, per project at a time. */
const locks = Effect.runSync(KeyedLock.make<string>());
const building = new Set<string>();

const basesRoot = Effect.fnUntraced(function* (root: string) {
  return (yield* Path.Path).join(root, "bases");
});

const btrfs = Effect.fnUntraced(function* (cwd: string, args: ReadonlyArray<string>) {
  const process = yield* VcsProcess.VcsProcess;
  yield* process.run({
    operation: OPERATION,
    command: "btrfs",
    args: ["subvolume", ...args],
    cwd,
    timeoutMs: 60_000,
  });
});

/**
 * Removes a subvolume or a plain folder, in a child process as it can hold an install. Without `user_subvol_rm_allowed` only root may
 * delete a subvolume, but its owner may empty it and then remove it like a folder.
 */
const removeWithSubvolume = Effect.fn("JjVfsBase.removeWithSubvolume")(function* (folder: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (yield* fileSystem.exists(folder))
    yield* btrfs(path.dirname(folder), ["delete", folder]).pipe(Effect.ignore);
  if (!(yield* fileSystem.exists(folder))) return;
  const failure = yield* runServerWorker(["__delete-tree", folder]).pipe(
    Effect.provide(NodeServices.layer),
  );
  if (failure !== undefined) return yield* new JjVfsBaseError({ detail: failure });
});

const removedFolder = (path: Path.Path, root: string) => path.join(root, "removed");

/** Empties what {@link removeStateAside} moved, also what a stopped server left there. */
export const emptyRemoved = Effect.fn("JjVfsBase.emptyRemoved")(
  function* (root: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = removedFolder(path, root);
    if (!(yield* fileSystem.exists(folder))) return;
    yield* locks.withLock(
      folder,
      Effect.gen(function* () {
        for (const name of yield* fileSystem.readDirectory(folder))
          yield* removeWithSubvolume(path.join(folder, name));
      }),
    );
  },
  Effect.catch((cause) => Effect.logWarning("could not delete removed jj-vfs data yet", { cause })),
);

/** Takes a state folder away at once. Deleting its files can take a minute, which nobody waits for. */
export const removeStateAside = Effect.fn("JjVfsBase.removeStateAside")(function* (
  root: string,
  state: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fileSystem.exists(state))) return;
  const folder = removedFolder(path, root);
  yield* fileSystem.makeDirectory(folder, { recursive: true, mode: 0o700 });
  yield* fileSystem.rename(state, path.join(folder, path.basename(state)));
  yield* emptyRemoved(root).pipe(Effect.forkDetach);
});

const writeOverlay = Effect.fnUntraced(function* (job: OverlayJob) {
  const failure = yield* runServerWorker(
    ["__write-vfs-overlay"],
    yield* encodeJob(job).pipe(Effect.orDie),
  ).pipe(Effect.provide(NodeServices.layer));
  if (failure !== undefined) return yield* new JjVfsBaseError({ detail: failure });
});

const readBase = Effect.fnUntraced(function* (folder: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(folder, "base.json")).pipe(
    Effect.flatMap(decodeBase),
    Effect.orElseSucceed(() => null),
  );
});

/**
 * What tells one install or build of the main checkout from the next: its manifests, lockfiles and
 * patches, and the times of its rebuildable folders and of the records package managers leave.
 */
const fingerprintOf = Effect.fn("JjVfsBase.fingerprint")(function* (
  checkout: Checkout,
  paths: ReadonlyArray<string>,
  tracked: ReadonlyArray<string>,
) {
  const watched = [
    ...tracked.filter((file) =>
      /(?:^|\/)(?:package\.json|bunfig\.toml|\.npmrc|\.gitignore|pyproject\.toml|[^/]*lock[^/]*\.(?:json|ya?ml|lock|toml)|[^/]*\.lockb?|pnpm-workspace\.yaml|patches\/.+)$/u.test(
        file,
      ),
    ),
    ...paths.flatMap((path) =>
      path.split("/").at(-1) === "node_modules"
        ? ["", "/.bin", "/.modules.yaml", "/.package-lock.json", "/.yarn-state.yml"].map(
            (name) => path + name,
          )
        : [path],
    ),
  ];
  return yield* Effect.promise(async () => {
    const hash = NodeCrypto.createHash("sha256");
    let newest = 0;
    for (const file of watched.toSorted()) {
      const stat = await NodeFSP.lstat(`${checkout.root}/${file}`).catch(() => null);
      if (stat !== null) newest = Math.max(newest, stat.mtimeMs);
      hash.update(`${file}\0${stat?.ino}\0${stat?.size}\0${stat?.mtimeMs}\n`);
    }
    return { digest: hash.digest("hex"), newest };
  });
});

const inspectMain = Effect.gen(function* () {
  const process = yield* VcsProcess.VcsProcess;
  return Effect.fnUntraced(function* (mainWorkspaceRoot: string) {
    const checkout = yield* openCheckout(mainWorkspaceRoot);
    if (checkout === null || !checkout.isMain || checkout.kind !== "jj") return null;
    const files = yield* listIgnoredFiles(checkout.git);
    if (!files.marked) return null;
    const tracked = yield* process.run({
      operation: OPERATION,
      command: "git",
      args: ["--git-dir", checkout.git.gitDir, "ls-files", "-z"],
      cwd: checkout.root,
      maxOutputBytes: 64 * 1024 * 1024,
      ...(checkout.git.env === undefined ? {} : { env: checkout.git.env }),
    });
    const paths = yield* Effect.filter(
      files.trash.map((entry) => entry.path),
      (path) => mayLeaveCheckout(checkout.root, path, "trash"),
    );
    return {
      checkout,
      paths,
      ...(yield* fingerprintOf(checkout, paths, tracked.stdout.split("\0").filter(Boolean))),
    };
  }, Effect.scoped);
});

const takeReady = Effect.fnUntraced(function* (folder: string, base: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const ready = `${READY_PREFIX}${base}`;
  const names = yield* fileSystem.readDirectory(folder);
  return names.includes(ready) ? ready : null;
});

/** Snapshots the base once ahead of the next workspace: that can take seconds on a busy disk. */
const prepareReady = Effect.fn("JjVfsBase.prepareReady")(function* (folder: string) {
  const base = yield* readBase(folder);
  if (base === null || (yield* takeReady(folder, base.state)) !== null) return;
  // Named only once it is whole, which a snapshot is when the command returns.
  yield* btrfs(folder, ["snapshot", base.state, `${READY_PREFIX}${base.state}`]);
});

/** Builds a project's base if it has none, or its main checkout was installed or built since. */
const refreshBase = Effect.fn("JjVfsBase.refresh")(function* (
  folder: string,
  mainWorkspaceRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const inspect = yield* inspectMain;
  const main = yield* inspect(mainWorkspaceRoot);
  if (main === null || main.paths.length === 0) return;
  const current = yield* readBase(folder);
  if (current?.fingerprint !== main.digest) {
    if (
      (yield* Clock.currentTimeMillis) - main.newest < QUIET_MS ||
      (yield* isInstalling(main.checkout.root))
    )
      return;
    yield* fileSystem.makeDirectory(folder, { recursive: true, mode: 0o700 });
    const name = `base-${NodeCrypto.randomUUID()}`;
    const state = path.join(folder, name);
    const published = yield* Effect.gen(function* () {
      yield* btrfs(folder, ["create", name]);
      yield* fileSystem.chmod(state, 0o700);
      yield* writeOverlay({
        overlay: path.join(state, "overlay"),
        add: [{ folder: main.checkout.root, paths: main.paths }],
      });
      // Anything installed meanwhile may be half in it.
      const after = yield* inspect(mainWorkspaceRoot);
      if (after?.digest !== main.digest || (yield* isInstalling(main.checkout.root))) return false;
      const record = path.join(folder, "base.json");
      const json = yield* encodeBase({
        version: OVERLAY_INDEX_VERSION,
        rules: BASE_RULES,
        mainWorkspaceRoot,
        state: name,
        fingerprint: main.digest,
        paths: main.paths,
      });
      yield* locks.withLock(
        folder,
        fileSystem
          .writeFileString(`${record}.new`, json)
          .pipe(Effect.andThen(fileSystem.rename(`${record}.new`, record))),
      );
      return true;
    }).pipe(
      Effect.timeout(BUILD_TIMEOUT),
      Effect.onError(() => removeWithSubvolume(state).pipe(Effect.ignore)),
    );
    if (!published) yield* removeWithSubvolume(state);
  }
  // Older bases, their ready snapshots, and what a killed server left half-built.
  const kept = (yield* readBase(folder))?.state;
  yield* locks.withLock(
    folder,
    Effect.gen(function* () {
      for (const name of yield* fileSystem.readDirectory(folder))
        if (/^(?:base-|ready-)/u.test(name) && name !== kept && name !== `${READY_PREFIX}${kept}`)
          yield* removeWithSubvolume(path.join(folder, name));
      yield* prepareReady(folder);
    }),
  );
});

/** Refreshes a project's base and ready snapshot. Call in the background; never fails. */
export const refreshVirtualBase = Effect.fn("JjVfsBase.refreshVirtualBase")(function* (
  root: string,
  repositoryId: string,
  mainWorkspaceRoot: string,
) {
  const path = yield* Path.Path;
  const folder = path.join(yield* basesRoot(root), repositoryId);
  if (building.has(folder)) return;
  building.add(folder);
  yield* refreshBase(folder, mainWorkspaceRoot).pipe(
    Effect.provideService(VcsProcess.BackgroundGitWork, true),
    Effect.provide(layerCheckoutInspection),
    Effect.catchCause((cause) =>
      Effect.logWarning("could not prepare dependencies for virtual workspaces", {
        mainWorkspaceRoot,
        cause,
      }),
    ),
    Effect.ensuring(Effect.sync(() => building.delete(folder))),
  );
});

/** A snapshot of the project's base at `target`, or null if the project has no base. */
const snapshotBase = Effect.fnUntraced(function* (folder: string, target: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* locks.withLock(
    folder,
    Effect.gen(function* () {
      const base = yield* readBase(folder);
      if (base === null) return null;
      const ready = yield* takeReady(folder, base.state);
      if (ready !== null) yield* fileSystem.rename(path.join(folder, ready), target);
      else yield* btrfs(folder, ["snapshot", base.state, target]);
      return base;
    }),
  );
});

interface PrefillInput {
  readonly root: string;
  readonly repositoryId: string;
  readonly mainWorkspaceRoot: string;
  /** What the workspace starts at, as Git names it. */
  readonly commitId: string;
  /** The workspace's state folder, which must not exist yet. */
  readonly state: string;
  /** Files the workspace had before it was settled, which win over the main checkout's. */
  readonly saved?: { readonly folder: string; readonly paths: ReadonlyArray<string> };
}

const fillOverlay = Effect.fnUntraced(function* (input: PrefillInput, useBase: boolean) {
  const path = yield* Path.Path;
  const folder = path.join(yield* basesRoot(input.root), input.repositoryId);
  const base = useBase ? yield* snapshotBase(folder, input.state) : null;
  const saved = input.saved?.paths ?? [];
  if (base === null && saved.length === 0) return false;
  const main = yield* openCheckout(input.mainWorkspaceRoot);
  if (main === null) return yield* new JjVfsBaseError({ detail: "the main checkout is missing" });
  const precious = yield* Effect.filter(
    (yield* listIgnoredFiles(main.git)).precious.map((entry) => entry.path),
    (entry) => mayLeaveCheckout(main.root, entry, "precious"),
  );
  const basePaths = base?.paths ?? [];
  const usable = yield* ignoredAtCommit(main.git.gitDir, input.commitId, main.root, [
    ...basePaths,
    ...precious,
  ]);
  if (input.saved !== undefined) {
    const placed = yield* ignoredAtCommit(
      main.git.gitDir,
      input.commitId,
      input.saved.folder,
      saved,
    );
    const misplaced = saved.find((entry) => !placed.has(entry));
    if (misplaced !== undefined)
      return yield* new JjVfsBaseError({ detail: `${misplaced} is not ignored there any more` });
  }
  yield* writeOverlay({
    overlay: path.join(input.state, "overlay"),
    drop: basePaths.filter((entry) => !usable.has(entry)),
    add: [
      { folder: main.root, paths: precious.filter((entry) => usable.has(entry)), mayCopy: true },
      ...(input.saved === undefined ? [] : [{ ...input.saved, mayCopy: true }]),
    ],
  });
  return true;
}, Effect.scoped);

/**
 * Gives a workspace that is not mounted its state folder: the base's files, the main checkout's precious
 * ones as they are now, which the base never holds, and the saved ones. Only paths that the
 * workspace's own revision ignores and does not track are used: jjfsd would commit or set aside any
 * other. False, leaving no folder, when there is no base or it fails. Fails only for saved files.
 */
export const prefillOverlay = Effect.fn("JjVfsBase.prefillOverlay")(function* (
  input: PrefillInput,
) {
  const clear = removeWithSubvolume(input.state).pipe(Effect.ignore);
  return yield* fillOverlay(input, true).pipe(
    Effect.timeout(PREFILL_TIMEOUT),
    Effect.tapCause(() => clear),
    Effect.catchCause((cause) =>
      Effect.logWarning("a virtual workspace starts without its dependencies", {
        mainWorkspaceRoot: input.mainWorkspaceRoot,
        cause,
      }).pipe(
        Effect.andThen(
          (input.saved?.paths ?? []).length === 0
            ? Effect.succeed(false)
            : fillOverlay(input, false).pipe(Effect.tapCause(() => clear)),
        ),
      ),
    ),
    Effect.provide(layerCheckoutInspection),
  );
});

/** Removes the bases of projects whose main checkout is gone or that `isProject` denies. */
export const pruneVirtualBases = Effect.fn("JjVfsBase.prune")(function* (
  root: string,
  isProject: (mainWorkspaceRoot: string) => boolean,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bases = yield* basesRoot(root);
  const names = yield* fileSystem
    .readDirectory(bases)
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
  for (const name of names) {
    const folder = path.join(bases, name);
    if (building.has(folder)) continue;
    const base = yield* readBase(folder);
    const gone =
      base !== null &&
      (!isProject(base.mainWorkspaceRoot) ||
        !(yield* fileSystem.exists(path.join(base.mainWorkspaceRoot, ".jj"))));
    if (!gone) continue;
    yield* locks.withLock(
      folder,
      Effect.gen(function* () {
        // First, so that nothing starts from a base that is half removed.
        yield* fileSystem.remove(path.join(folder, "base.json"), { force: true });
        for (const entry of yield* fileSystem.readDirectory(folder))
          yield* removeWithSubvolume(path.join(folder, entry));
        yield* fileSystem.remove(folder, { recursive: true });
      }),
    );
  }
});
