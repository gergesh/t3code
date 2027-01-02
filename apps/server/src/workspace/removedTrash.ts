/**
 * Brings back what `settledTrash.ts` deleted from a worktree, from the main checkout's own copy.
 * A record per worktree, written before the delete, names what is missing.
 */
// oxlint-disable effecttsgo/node-builtin-import -- a digest of a path, and /proc links; neither needs a service.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  firstWithoutCopy,
  layerCheckoutInspection,
  listIgnoredFiles,
  mayLeaveCheckout,
  openCheckout,
} from "./ignoredFiles.ts";
import { withWorkspaceLease } from "./workspaceLease.ts";

const COPY_TIMEOUT_MS = 300_000;

const RecordJson = Schema.fromJsonString(
  Schema.Struct({ worktreePath: Schema.String, entries: Schema.Array(Schema.String) }),
);
const decodeRecord = Schema.decodeUnknownEffect(RecordJson);
const encodeRecord = Schema.encodeEffect(RecordJson);

const recordFile = Effect.fnUntraced(function* (stateDir: string, worktreePath: string) {
  const path = yield* Path.Path;
  const name = NodeCrypto.createHash("sha256").update(path.resolve(worktreePath)).digest("hex");
  return path.join(stateDir, "removed-trash", name);
});

/** What is missing from the worktree, or null if nothing was deleted since it was last set up. */
export const readRemovedTrash = Effect.fn("RemovedTrash.read")(function* (
  stateDir: string,
  worktreePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFileString(yield* recordFile(stateDir, worktreePath)).pipe(
    Effect.flatMap(decodeRecord),
    Effect.map((record) => record.entries),
    Effect.orElseSucceed(() => null),
  );
});

const writeRecord = Effect.fnUntraced(function* (
  stateDir: string,
  worktreePath: string,
  entries: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* recordFile(stateDir, worktreePath);
  yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
  yield* fileSystem.writeFileString(file, yield* encodeRecord({ worktreePath, entries }));
});

/** Call before the delete: one that is cut short has still taken something. */
export const recordRemovedTrash = Effect.fn("RemovedTrash.record")(function* (
  stateDir: string,
  worktreePath: string,
  entries: ReadonlyArray<string>,
) {
  const earlier = (yield* readRemovedTrash(stateDir, worktreePath)) ?? [];
  yield* writeRecord(stateDir, worktreePath, [...new Set([...earlier, ...entries])]);
});

export const forgetRemovedTrash = Effect.fn("RemovedTrash.forget")(function* (
  stateDir: string,
  worktreePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.remove(yield* recordFile(stateDir, worktreePath), { force: true });
});

const INSTALLERS = /^(?:npm|npx|pnpm|yarn|bun|bunx|vp|deno|uv|pip3?|poetry)(?:\.c?js)?$/u;

/** Whether a package manager works in `root` now, so its installed files are half-written. */
export const isInstalling = Effect.fn("RemovedTrash.isInstalling")(function* (root: string) {
  return yield* Effect.promise(async () => {
    for (const pid of await NodeFSP.readdir("/proc").catch(() => [] as string[])) {
      if (!/^\d+$/u.test(pid)) continue;
      const cwd = await NodeFSP.readlink(`/proc/${pid}/cwd`).catch(() => "");
      if (cwd !== root && !cwd.startsWith(`${root}/`)) continue;
      const args = (await NodeFSP.readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).split(
        "\0",
      );
      if (
        args.slice(0, 2).some((arg) => INSTALLERS.test(arg.split("/").at(-1) ?? "")) &&
        args.some((arg) =>
          /^(?:i|ci|install|add|remove|update|up|upgrade|sync|link|dedupe)$/u.test(arg),
        )
      )
        return true;
    }
    return false;
  });
});

/** Clones what is missing from the main checkout. Never writes over anything. */
const cloneFromMain = Effect.fn("RemovedTrash.cloneFromMain")(function* (
  root: string,
  mainRoot: string,
  missing: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const process = yield* VcsProcess.VcsProcess;
  const main = yield* openCheckout(mainRoot);
  if (main === null) return;
  // Only what the main checkout itself calls trash: a name can be tracked or precious there.
  const available = new Set((yield* listIgnoredFiles(main.git)).trash.map((entry) => entry.path));
  // Beside the worktree: on its file system, and where no snapshot of it sees half a copy.
  const staging = yield* fileSystem.makeTempDirectoryScoped({
    directory: path.dirname(root),
    prefix: ".t3-restoring-",
  });
  for (const [index, entry] of missing.entries()) {
    const target = path.join(root, entry);
    const parent = path.dirname(target);
    const free =
      available.has(entry) &&
      target.startsWith(`${root}${path.sep}`) &&
      (yield* fileSystem.realPath(parent).pipe(Effect.orElseSucceed(() => null))) === parent &&
      !(yield* fileSystem.lstat(target).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      ));
    if (!free || !(yield* mayLeaveCheckout(mainRoot, entry, "trash"))) continue;
    const copy = path.join(staging, String(index));
    // Without block sharing a copy costs more than an install, which the setup action does.
    yield* process.run({
      operation: "RemovedTrash.cloneFromMain",
      command: "cp",
      args: ["-a", "--reflink=always", "-T", "--", path.join(mainRoot, entry), copy],
      cwd: root,
      timeoutMs: COPY_TIMEOUT_MS,
    });
    yield* fileSystem.rename(copy, target);
  }
}, Effect.scoped);

/**
 * Brings back a worktree's deleted trash as far as the main checkout has it. True if the project's
 * setup action may run next to make up the difference. It may not where a precious file differs
 * from the main checkout's: setup actions copy those over, and the worktree's own would be lost.
 */
export const bringBackTrash = Effect.fn("RemovedTrash.bringBack")(
  function* (stateDir: string, worktreePath: string) {
    return yield* withWorkspaceLease(
      worktreePath,
      Effect.gen(function* () {
        const missing = (yield* readRemovedTrash(stateDir, worktreePath)) ?? [];
        const checkout = yield* openCheckout(worktreePath);
        if (checkout === null || checkout.isMain || checkout.mainRoot === null) return false;
        if (missing.length > 0) {
          // An install there is usually over in seconds; a copy of half of one helps nobody.
          yield* isInstalling(checkout.mainRoot).pipe(
            Effect.repeat({ schedule: Schedule.spaced("1 second"), while: (busy) => busy }),
            Effect.timeoutOption("1 minute"),
          );
          yield* cloneFromMain(checkout.root, checkout.mainRoot, missing).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("could not clone dependencies from the main checkout", {
                worktreePath,
                cause,
              }),
            ),
          );
          // Kept, but empty: the setup action has yet to run.
          yield* writeRecord(stateDir, worktreePath, []);
        }
        const { precious } = yield* listIgnoredFiles(checkout.git);
        const differs = yield* firstWithoutCopy(checkout.root, checkout.mainRoot, precious);
        if (differs === null) return true;
        yield* Effect.logWarning(
          "skipped setup, which could overwrite a file only this worktree has",
          {
            worktreePath,
            file: differs.path,
          },
        );
        return false;
      }).pipe(Effect.scoped),
    );
  },
  (effect, _stateDir, worktreePath) =>
    effect.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("could not bring back a worktree's dependencies", {
          worktreePath,
          cause,
        }).pipe(Effect.as(false)),
      ),
      Effect.provide(layerCheckoutInspection),
    ),
);
