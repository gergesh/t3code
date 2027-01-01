/** What is kept of a settled thread's virtual workspace, in `<jj-vfs folder>/settled/<id>`. */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import * as JjProcess from "../vcs/JjProcess.ts";
import type * as VcsProcess from "../vcs/VcsProcess.ts";

interface Deps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly process: VcsProcess.VcsProcess["Service"];
}

const SettledWorkspace = Schema.Struct({
  id: Schema.String,
  /**
   * `saved`: all is copied, and the workspace is still whole. `removing`: it is unmounted, and the
   * copies are all that is left of what no commit holds.
   */
  phase: Schema.Literals(["saved", "removing"]),
  mount: Schema.String,
  mainWorkspaceRoot: Schema.String,
  gitDir: Schema.String,
  workspaceName: Schema.String,
  commitId: Schema.String,
  changeId: Schema.String,
  /** The thread was editing this commit, rather than about to start one on top of it. */
  edit: Schema.Boolean,
  /** Ignored files in `files/` that the main checkout lacks or has otherwise. */
  saved: Schema.Array(Schema.String),
});
export type SettledWorkspace = typeof SettledWorkspace.Type;
const SettledJson = Schema.fromJsonString(SettledWorkspace);
const decode = Schema.decodeUnknownEffect(SettledJson);
const encode = Schema.encodeEffect(SettledJson);

export const settledFolder = (path: Path.Path, root: string, id: string) =>
  path.join(root, "settled", id);

export const savedFilesFolder = (path: Path.Path, root: string, id: string) =>
  path.join(settledFolder(path, root, id), "files");

/** Keeps the commit in Git's store even if the user's own cleanup drops it from jj. */
const pinRef = (id: string) => `refs/t3/settled-workspaces/${id}`;

export const readSettled = (deps: Pick<Deps, "fileSystem" | "path">, root: string, id: string) =>
  deps.fileSystem
    .readFileString(deps.path.join(settledFolder(deps.path, root, id), "record.json"))
    .pipe(
      Effect.flatMap(decode),
      Effect.orElseSucceed(() => null),
    );

export const writeSettled = Effect.fn("JjVfsSettled.write")(function* (
  deps: Deps,
  root: string,
  settled: SettledWorkspace,
) {
  yield* JjProcess.colocatedGitCommand(
    deps.process,
    "JjVfsSettled.pin",
    { gitDir: settled.gitDir, cwd: settled.mainWorkspaceRoot },
    ["update-ref", pinRef(settled.id), settled.commitId],
  );
  const file = deps.path.join(settledFolder(deps.path, root, settled.id), "record.json");
  yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* deps.fileSystem.open(`${file}.new`, { flag: "w", mode: 0o600 });
      yield* handle.writeAll(new TextEncoder().encode(yield* encode(settled)));
      yield* handle.sync;
    }),
  );
  yield* deps.fileSystem.rename(`${file}.new`, file);
});

/** Forgets a settled workspace: it is mounted again, was never removed, or its thread is gone. */
export const dropSettled = Effect.fn("JjVfsSettled.drop")(function* (
  deps: Deps,
  root: string,
  settled: SettledWorkspace,
) {
  yield* deps.fileSystem
    .remove(settledFolder(deps.path, root, settled.id), { recursive: true, force: true })
    .pipe(Effect.ignore({ log: true }));
  yield* JjProcess.colocatedGitCommand(
    deps.process,
    "JjVfsSettled.unpin",
    { gitDir: settled.gitDir, cwd: settled.mainWorkspaceRoot },
    ["update-ref", "-d", pinRef(settled.id)],
    { allowNonZeroExit: true },
  ).pipe(Effect.ignore);
});

export const listSettled = Effect.fn("JjVfsSettled.list")(function* (
  deps: Pick<Deps, "fileSystem" | "path">,
  root: string,
) {
  const ids = yield* deps.fileSystem
    .readDirectory(deps.path.join(root, "settled"))
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
  return (yield* Effect.forEach(ids, (id) => readSettled(deps, root, id))).filter(
    (settled) => settled !== null,
  );
});
