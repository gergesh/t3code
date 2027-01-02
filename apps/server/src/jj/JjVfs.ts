/**
 * Virtual jj workspaces (jj-vfs): `jjfsd` serves each mount and `jj-daemon` commits what is written
 * there. Both use a private folder, `<stateDir>/jj-vfs`, never the user's own jj-daemon, and outlive
 * this server: a restart must not take a folder away from a terminal. See docs/internals/jujutsu.md.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a random id and a digest of a path; neither can fail or needs a service.
import * as NodeCrypto from "node:crypto";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import type { GitCommandError } from "@t3tools/contracts/git";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as JjProcess from "../vcs/JjProcess.ts";
import { JJ_VFS_BACKING_DIRECTORY, virtualWorkspaceOf } from "../vcs/JjRepo.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { jjFailure } from "./JjFailure.ts";
import { prefillOverlay, removeStateAside, repositoryIdOf } from "./JjVfsBase.ts";
import { dropSettled, readSettled } from "./JjVfsSettledRecord.ts";

const OPERATION = "JjVfs";
/** `sun_path` holds 108 bytes, with the terminating NUL. */
const SOCKET_PATH_MAX_BYTES = 107;
const START_TIMEOUT = Duration.seconds(10);
/** jjfsd waits up to 15 s for its last snapshot after an unmount. */
const STOP_TIMEOUT = Duration.seconds(20);
const POLL_INTERVAL = Duration.millis(50);
const SUPERVISE_INTERVAL = Duration.seconds(15);
const FIRST_ROUND_TIMEOUT = Duration.seconds(20);
const MOUNT_CONCURRENCY = 4;
const SHARE_TIMEOUT_MS = 300_000;

/**
 * `$1` is the path for the log and pid files, the rest the command. Returns once the command is in
 * its own session: the process group of the starting shell is killed when the shell returns. Under
 * systemd it also gets its own scope: stopping T3 Code's service kills everything left in it.
 */
const START_DETACHED = `
out=$1; shift
command -v "$1" >/dev/null || { echo "$1 is not installed." >&2; exit 127; }
rm -f "$out.pid"
if systemd-run --user --scope --quiet --collect true 2>/dev/null; then
  set -- systemd-run --user --scope --quiet --collect -- "$@"
fi
setsid sh -c 'echo $$ >"$0.pid"; exec "$@"' "$out" "$@" >"$out.log" 2>&1 </dev/null &
until [ -s "$out.pid" ]; do sleep 0.01; done
`;

export interface JjVfsDeps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly process: VcsProcess.VcsProcess["Service"];
}

const VirtualWorkspace = Schema.Struct({
  id: Schema.String,
  repositoryId: Schema.String,
  mount: Schema.String,
  mainWorkspaceRoot: Schema.String,
});
export type VirtualWorkspace = typeof VirtualWorkspace.Type;
const VirtualWorkspaceJson = Schema.fromJsonString(VirtualWorkspace);
const decodeWorkspace = Schema.decodeUnknownEffect(VirtualWorkspaceJson);
const encodeWorkspace = Schema.encodeEffect(VirtualWorkspaceJson);

/**
 * By jj-vfs folder for what its workspaces share (the daemon's start, the registry, which has no
 * lock of its own), and by workspace so that the supervisor never remounts one being removed.
 */
const locks = Effect.runSync(KeyedLock.make<string>());

export const jjVfsRoot = (path: Path.Path, stateDir: string) => path.join(stateDir, "jj-vfs");

const layout = (path: Path.Path, root: string) => ({
  socket: path.join(root, "run", "daemon.sock"),
  registry: path.join(root, "workspaces.toml"),
  logs: path.join(root, "logs"),
  records: path.join(root, "workspaces"),
  record: (id: string) => path.join(root, "workspaces", `${id}.json`),
  backing: (workspace: Pick<VirtualWorkspace, "id" | "repositoryId">) =>
    path.join(root, JJ_VFS_BACKING_DIRECTORY, workspace.repositoryId, workspace.id),
  states: path.join(root, "state"),
  state: (id: string) => path.join(root, "state", id),
});

export const make = (deps: JjVfsDeps, root: string) => {
  const { fileSystem, path, process } = deps;
  const withServices = <A, E, R>(
    effect: Effect.Effect<A, E, R | FileSystem.FileSystem | Path.Path | VcsProcess.VcsProcess>,
  ) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(VcsProcess.VcsProcess, process),
    );
  const paths = layout(path, root);

  const shared = <A, E>(effect: Effect.Effect<A, E>) => locks.withLock(root, effect);
  const exclusive = <A, E, R>(id: string, effect: Effect.Effect<A, E, R>) =>
    locks.withLock(`${root}\0${id}`, effect);

  const run = (
    command: string,
    cwd: string,
    args: ReadonlyArray<string>,
    options: { readonly timeoutMs?: number; readonly allowNonZeroExit?: boolean } = {},
  ) =>
    process
      .run({
        operation: OPERATION,
        command,
        args,
        cwd,
        timeoutMs: options.timeoutMs ?? 10_000,
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.mapError((cause) => jjFailure(OPERATION, cwd, `${command} could not run.`, cause)),
        Effect.filterOrFail(
          (result) => options.allowNonZeroExit === true || result.exitCode === 0,
          (result) => jjFailure(OPERATION, cwd, result.stderr.trim() || `${command} failed.`),
        ),
      );

  const exists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));

  const failedFs = (detail: string) =>
    Effect.mapError((cause: unknown) => jjFailure(OPERATION, root, detail, cause));

  /** True once `check` is, false if it is not in time. */
  const waitFor = (check: Effect.Effect<boolean>, timeout: Duration.Duration) =>
    check.pipe(
      Effect.repeat({ schedule: Schedule.spaced(POLL_INTERVAL), until: (done) => done }),
      Effect.timeoutOption(timeout),
      Effect.map(Option.isSome),
    );

  /**
   * Starts a program in its own session, so that it outlives this server, with its output in
   * `logs/<name>.log` and its pid in `logs/<name>.pid`.
   */
  const startDetached = Effect.fn("JjVfs.startDetached")(function* (
    name: string,
    command: string,
    args: ReadonlyArray<string>,
  ) {
    yield* fileSystem
      .makeDirectory(paths.logs, { recursive: true })
      .pipe(failedFs("Could not create the jj-vfs log folder."));
    yield* run("sh", root, [
      "-c",
      START_DETACHED,
      "sh",
      path.join(paths.logs, name),
      command,
      ...args,
    ]);
  });

  const logTail = (name: string) =>
    fileSystem.readFileString(path.join(paths.logs, `${name}.log`)).pipe(
      Effect.map((text) => text.trim().split("\n").slice(-3).join("\n")),
      Effect.orElseSucceed(() => ""),
    );

  const daemonAnswers = run("jj-daemon", root, ["debug", "stats", "--socket", paths.socket], {
    allowNonZeroExit: true,
  }).pipe(
    Effect.map((result) => result.exitCode === 0),
    Effect.orElseSucceed(() => false),
  );

  const ensureDaemon = Effect.fn("JjVfs.ensureDaemon")(function* () {
    if ((yield* exists(paths.socket)) && (yield* daemonAnswers)) return;
    // jj-daemon refuses a socket folder that others can open.
    yield* fileSystem
      .makeDirectory(path.dirname(paths.socket), { recursive: true, mode: 0o700 })
      .pipe(failedFs("Could not create the jj-daemon socket folder."));
    yield* startDetached("jj-daemon", "jj-daemon", [
      "serve",
      "--socket",
      paths.socket,
      "--registry",
      paths.registry,
    ]);
    if (!(yield* waitFor(daemonAnswers, START_TIMEOUT))) {
      return yield* jjFailure(
        OPERATION,
        root,
        `jj-daemon did not start. ${yield* logTail("jj-daemon")}`.trim(),
      );
    }
  }, shared);

  // Reads rather than stats: the kernel answers a stat of a dead mount from its cache.
  const isMounted = (mount: string) =>
    fileSystem
      .readFileString(path.join(mount, ".jj", "working_copy", "type"))
      .pipe(Effect.isSuccess);

  const ensureMounted = Effect.fn("JjVfs.ensureMounted")(function* (workspace: VirtualWorkspace) {
    if (yield* isMounted(workspace.mount)) return;
    // A jjfsd that was killed leaves a mount that answers nothing; elsewhere this does nothing.
    yield* run("fusermount3", root, ["-u", "-z", workspace.mount], { allowNonZeroExit: true });
    yield* fileSystem
      .makeDirectory(workspace.mount, { recursive: true })
      .pipe(failedFs(`Could not create ${workspace.mount}.`));
    const name = `jjfsd-${workspace.id}`;
    yield* startDetached(name, "jjfsd", [
      "--daemon-socket",
      paths.socket,
      "--workspace",
      `${workspace.repositoryId}/${workspace.id}`,
      "--mount",
      workspace.mount,
      "--state-dir",
      paths.state(workspace.id),
    ]);
    if (!(yield* waitFor(isMounted(workspace.mount), START_TIMEOUT))) {
      return yield* jjFailure(
        OPERATION,
        workspace.mount,
        `jjfsd did not mount the workspace. ${yield* logTail(name)}`.trim(),
      );
    }
  });

  /** Whether the jjfsd recorded for this workspace still runs, and is not another process by now. */
  const isServing = Effect.fn("JjVfs.isServing")(function* (id: string) {
    const commandLine = yield* fileSystem
      .readFileString(path.join(paths.logs, `jjfsd-${id}.pid`))
      .pipe(
        Effect.flatMap((pid) => fileSystem.readFileString(`/proc/${pid.trim()}/cmdline`)),
        Effect.orElseSucceed(() => ""),
      );
    return commandLine.includes(`/${id}\0`);
  });

  /** Takes the mount down, which fails while anything uses it, and waits for the last snapshot. */
  const unmount = Effect.fn("JjVfs.unmount")(function* (workspace: VirtualWorkspace) {
    if (yield* isMounted(workspace.mount)) {
      // The snapshot the unmount would otherwise have to wait for.
      yield* run("jj", workspace.mount, ["--no-pager", "log", "-r", "none()"], {
        timeoutMs: 60_000,
      });
      yield* run("fusermount3", root, ["-u", workspace.mount]);
    } else {
      yield* run("fusermount3", root, ["-u", "-z", workspace.mount], { allowNonZeroExit: true });
    }
    const stopped = isServing(workspace.id).pipe(Effect.map((serving) => !serving));
    if (!(yield* waitFor(stopped, STOP_TIMEOUT))) {
      return yield* jjFailure(
        OPERATION,
        workspace.mount,
        "jjfsd is still saving this workspace. Try again in a moment.",
      );
    }
  });

  /** Folders in which jjfsd put bytes that no snapshot saw. */
  const lostFolders = (id: string) =>
    fileSystem.readDirectory(paths.state(id)).pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
      Effect.map((entries) =>
        entries
          .filter((entry) => entry.startsWith("lost-"))
          .map((entry) => path.join(paths.state(id), entry)),
      ),
    );

  /**
   * Removes everything T3 Code made for an unmounted workspace, but not the commits, nor bytes that
   * no snapshot saw. Its record goes last, so that a removal cut short can be finished.
   */
  const destroy = Effect.fn("JjVfs.destroy")(function* (
    workspace: VirtualWorkspace,
    workspaceName: string,
    /** A workspace that was never whole: an entry left in jj-daemon's registry must not keep it. */
    unfinished = false,
  ) {
    const unregister = shared(
      run("jj-daemon", root, [
        "workspace",
        "remove",
        "--registry",
        paths.registry,
        "--repository-id",
        workspace.repositoryId,
        "--workspace-name",
        workspace.id,
      ]),
    );
    yield* unfinished ? unregister.pipe(Effect.ignore) : unregister;
    yield* JjProcess.jjCommand(
      process,
      OPERATION,
      workspace.mainWorkspaceRoot,
      ["workspace", "forget", workspaceName],
      { ignoreWorkingCopy: true, allowNonZeroExit: true, timeoutMs: 30_000 },
    ).pipe(Effect.ignore);
    const state = paths.state(workspace.id);
    const unsaved = yield* lostFolders(workspace.id);
    if (unsaved.length > 0) {
      yield* Effect.logWarning("kept files of a virtual workspace that no snapshot saw", {
        workspace: workspaceName,
        folders: unsaved,
      });
    } else {
      yield* withServices(removeStateAside(root, state)).pipe(Effect.ignore({ log: true }));
    }
    yield* Effect.forEach(
      [
        paths.backing(workspace),
        path.join(paths.logs, `jjfsd-${workspace.id}.log`),
        path.join(paths.logs, `jjfsd-${workspace.id}.pid`),
      ],
      (target) => fileSystem.remove(target, { recursive: true, force: true }),
      { discard: true },
    ).pipe(failedFs("Could not remove the virtual workspace's data."));
    // Only an empty folder: anything else at the mount point is not the workspace's.
    yield* fileSystem.readDirectory(workspace.mount).pipe(
      Effect.flatMap((entries) =>
        entries.length === 0
          ? fileSystem.remove(workspace.mount, { recursive: true })
          : Effect.void,
      ),
      Effect.ignore,
    );
    yield* fileSystem
      .remove(paths.record(workspace.id), { force: true })
      .pipe(failedFs("Could not remove the virtual workspace's record."));
  });

  const discard = (workspace: VirtualWorkspace, workspaceName: string) =>
    unmount(workspace).pipe(Effect.andThen(destroy(workspace, workspaceName)));

  const records = fileSystem.readDirectory(paths.records).pipe(
    Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
    Effect.flatMap(
      Effect.forEach((entry) =>
        fileSystem
          .readFileString(path.join(paths.records, entry))
          .pipe(Effect.flatMap(decodeWorkspace), Effect.option),
      ),
    ),
    Effect.map((all) => all.flatMap((entry) => (Option.isSome(entry) ? [entry.value] : []))),
  );

  const create = Effect.fn("JjVfs.create")(function* (input: {
    readonly mount: string;
    readonly mainWorkspaceRoot: string;
    readonly workspaceName: string;
    readonly startRevset: string;
    /** What a settled thread's workspace had: the change it was on, and files no commit holds. */
    readonly resume?: {
      readonly edit: boolean;
      readonly saved: { readonly folder: string; readonly paths: ReadonlyArray<string> };
    };
  }) {
    if (Buffer.byteLength(paths.socket) > SOCKET_PATH_MAX_BYTES) {
      return yield* jjFailure(OPERATION, root, `The socket path ${paths.socket} is too long.`);
    }
    const parent = path.dirname(input.mount);
    const realParent = yield* fileSystem
      .realPath(parent)
      .pipe(failedFs(`Could not resolve ${parent}.`));
    const workspace: VirtualWorkspace = {
      id: NodeCrypto.randomUUID(),
      repositoryId: repositoryIdOf(input.mainWorkspaceRoot),
      // As jj and the kernel name it.
      mount: path.join(realParent, path.basename(input.mount)),
      mainWorkspaceRoot: input.mainWorkspaceRoot,
    };
    const backing = paths.backing(workspace);
    yield* Effect.forEach(
      [paths.records, path.dirname(backing)],
      (directory) => fileSystem.makeDirectory(directory, { recursive: true }),
      { discard: true },
    ).pipe(failedFs("Could not create the jj-vfs folder."));
    yield* ensureDaemon();
    const build = Effect.gen(function* () {
      const start = yield* JjProcess.jjCommand(
        process,
        OPERATION,
        input.mainWorkspaceRoot,
        ["log", "--no-graph", "--limit", "1", "-T", "commit_id", "-r", input.startRevset],
        { ignoreWorkingCopy: true },
      ).pipe(
        Effect.mapError((cause) =>
          jjFailure(OPERATION, root, "Could not read the base revision.", cause),
        ),
      );
      yield* fileSystem
        .makeDirectory(paths.states, { recursive: true, mode: 0o700 })
        .pipe(failedFs("Could not create the jj-vfs state folder."));
      const prefill = withServices(
        prefillOverlay({
          root,
          repositoryId: workspace.repositoryId,
          mainWorkspaceRoot: input.mainWorkspaceRoot,
          commitId: start.stdout.trim(),
          state: paths.state(workspace.id),
          ...(input.resume === undefined ? {} : { saved: input.resume.saved }),
        }),
      ).pipe(failedFs("Could not put back the files saved when the thread was settled."));
      const addBacking = JjProcess.jjCommand(
        process,
        OPERATION,
        input.mainWorkspaceRoot,
        [
          "workspace",
          "add",
          "--no-colocate",
          // Its files are never read: the mount has them.
          "--sparse-patterns",
          "empty",
          "--name",
          input.workspaceName,
          "-r",
          input.startRevset,
          backing,
        ],
        { timeoutMs: 60_000 },
      ).pipe(
        Effect.mapError((cause) =>
          jjFailure(OPERATION, root, "Could not add the backing workspace.", cause),
        ),
        // Before the mount, so that jjfsd starts with the thread's own change as the working copy.
        // jj refuses one that became immutable, and the thread then goes on in a child of it.
        Effect.andThen(
          input.resume?.edit === true
            ? JjProcess.jjCommand(process, OPERATION, backing, ["edit", start.stdout.trim()], {
                allowNonZeroExit: true,
              }).pipe(Effect.ignore)
            : Effect.void,
        ),
      );
      yield* Effect.all([addBacking, prefill], { concurrency: 2, discard: true });
      yield* shared(
        run("jj-daemon", root, [
          "workspace",
          "add-vfs",
          "--registry",
          paths.registry,
          "--repository-id",
          workspace.repositoryId,
          "--workspace-name",
          workspace.id,
          "--mount",
          workspace.mount,
          "--backing",
          backing,
        ]),
      );
      // Before the mount: a server killed from here on mounts it when it starts again, and one
      // killed earlier leaves only a backing workspace, which the next attempt replaces.
      yield* encodeWorkspace(workspace).pipe(
        Effect.flatMap((json) => fileSystem.writeFileString(paths.record(workspace.id), json)),
        failedFs("Could not record the virtual workspace."),
      );
      yield* ensureMounted(workspace);
      // Stock jj refuses to run in a mount, and an older build lacks most commands: `jj root` is
      // one that only a suitable jj answers there.
      yield* run("jj", workspace.mount, ["--no-pager", "root"]);
    }).pipe(
      Effect.onError(() =>
        unmount(workspace).pipe(
          Effect.ignore,
          Effect.andThen(destroy(workspace, input.workspaceName, true)),
          Effect.ignore,
        ),
      ),
    );
    // The supervisor must not mount it too once it is recorded.
    yield* exclusive(workspace.id, build);
  });

  const recorded = (id: string) => exists(paths.record(id));

  /**
   * Bun can't link packages from its cache into a mount, so an install writes a full copy. This makes
   * the copies share the cache's disk blocks. It only looks at what is new, and doing without it costs
   * nothing but space.
   */
  const shareWithCache = run("nice", root, ["-n", "19", "jjfsd-share", paths.states], {
    timeoutMs: SHARE_TIMEOUT_MS,
    allowNonZeroExit: true,
  }).pipe(Effect.ignore);

  return {
    create,
    destroy,
    discard,
    lostFolders,
    paths,
    unmount,
    ensureDaemon,
    ensureMounted,
    exclusive,
    recorded,
    records,
    shareWithCache,
  };
};

/** Makes a virtual workspace on `mount`, or fails and leaves nothing behind. */
export const createVirtualWorkspace = (
  deps: JjVfsDeps,
  root: string,
  input: Parameters<ReturnType<typeof make>["create"]>[0],
) => make(deps, root).create(input);

/**
 * False, doing nothing, if `directory` is not where T3 Code mounts a virtual workspace. Works for one
 * that is not mounted, or whose folder is gone, if `root` names its jj-vfs folder.
 */
export const removeVirtualWorkspace = Effect.fn("JjVfs.removeVirtualWorkspace")(function* (
  deps: JjVfsDeps,
  directory: string,
  workspaceName: string,
  root?: string,
) {
  const vfsRoot =
    root ?? (yield* virtualWorkspaceOf(deps.fileSystem, deps.path, directory))?.root ?? null;
  if (vfsRoot === null) return false;
  const vfs = make(deps, vfsRoot);
  const workspace = (yield* vfs.records).find((entry) => entry.mount === directory);
  if (workspace === undefined) return false;
  yield* vfs.exclusive(workspace.id, vfs.discard(workspace, workspaceName));
  return true;
});

/** Whether `directory` is the backing workspace of a virtual one that was never finished. */
export const isAbandonedBacking = Effect.fn("JjVfs.isAbandonedBacking")(function* (
  deps: JjVfsDeps,
  root: string,
  directory: string,
) {
  const vfs = make(deps, root);
  return (
    directory.startsWith(`${deps.path.join(root, JJ_VFS_BACKING_DIRECTORY)}${deps.path.sep}`) &&
    !(yield* vfs.recorded(deps.path.basename(directory)))
  );
});

/** Mounts every virtual workspace that is not mounted. `report` gets each one that could not be. */
export const mountVirtualWorkspaces = Effect.fn("JjVfs.mountVirtualWorkspaces")(function* (
  deps: JjVfsDeps,
  root: string,
  report: (subject: string, cause: GitCommandError | null) => Effect.Effect<void>,
) {
  const vfs = make(deps, root);
  const workspaces = yield* vfs.records;
  if (workspaces.length === 0) return;
  const attempt = (subject: string, effect: Effect.Effect<void, GitCommandError>) =>
    effect.pipe(
      Effect.matchEffect({
        onFailure: (cause) => report(subject, cause).pipe(Effect.as(false)),
        onSuccess: () => report(subject, null).pipe(Effect.as(true)),
      }),
    );
  if (!(yield* attempt(root, vfs.ensureDaemon()))) return;
  yield* Effect.forEach(
    workspaces,
    (workspace) =>
      vfs.exclusive(
        workspace.id,
        Effect.gen(function* () {
          // It may have been removed since the records were read.
          if (!(yield* vfs.recorded(workspace.id))) return;
          // The server stopped while it settled this workspace (see JjVfsSettle.ts).
          const settled = yield* readSettled(deps, root, workspace.id);
          if (settled?.phase === "removing") {
            yield* attempt(workspace.mount, vfs.destroy(workspace, settled.workspaceName));
            return;
          }
          if (settled !== null) yield* dropSettled(deps, root, settled);
          yield* attempt(workspace.mount, vfs.ensureMounted(workspace));
        }),
      ),
    { concurrency: MOUNT_CONCURRENCY, discard: true },
  );
});

/**
 * Keeps every virtual workspace mounted until the scope closes. Returns after the first round, so that
 * no thread resumes in an empty folder after a reboot: a file written there would block the mount.
 */
export const superviseJjVfs = Effect.fn("JjVfs.supervise")(function* (
  deps: JjVfsDeps,
  root: string,
) {
  // One warning per problem, not one per round: a missing jjfsd stays missing.
  const warned = new Set<string>();
  const round = mountVirtualWorkspaces(deps, root, (subject, cause) =>
    Effect.suspend(() => {
      if (cause === null) {
        warned.delete(subject);
        return Effect.void;
      }
      if (warned.has(subject)) return Effect.void;
      warned.add(subject);
      return Effect.logWarning("could not mount a virtual workspace; still trying", {
        subject,
        cause,
      });
    }),
  );
  const vfs = make(deps, root);
  const share = vfs.records.pipe(
    Effect.flatMap((workspaces) => (workspaces.length === 0 ? Effect.void : vfs.shareWithCache)),
  );
  yield* round.pipe(Effect.timeoutOption(FIRST_ROUND_TIMEOUT));
  const repeated = <A>(effect: Effect.Effect<A>) =>
    effect.pipe(Effect.delay(SUPERVISE_INTERVAL), Effect.forever, Effect.forkScoped);
  yield* repeated(round);
  yield* repeated(share);
});
