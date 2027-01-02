// oxlint-disable effecttsgo/node-builtin-import -- whether jj-vfs is installed is probed at module load.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import { resolveJjRepoPaths } from "../vcs/JjRepo.ts";
import {
  JJ_AVAILABLE,
  runJj,
  withJjRepo,
  type JjRepoFixture,
} from "../vcs/testing/JjTestSupport.ts";
import { inspectJjStorageCleanup, removeJjStorageCleanup } from "./JjStorageCleanup.ts";
import { jjVfsRoot, mountVirtualWorkspaces } from "./JjVfs.ts";
import { makeJjRemotes } from "./JjRemotes.ts";
import { makeJjWorkspaces, workspaceNameForRef, type JjWorkspaceOps } from "./JjWorkspaces.ts";

const BOOKMARK = "feat/virtual";
const JJ_VFS_AVAILABLE =
  JJ_AVAILABLE &&
  ["jj-daemon", "jjfsd"].every(
    (command) => NodeChildProcess.spawnSync(command, ["--help"]).status === 0,
  );

const withVirtualWorkspace = <A, E>(
  use: (fixture: {
    readonly cwd: string;
    readonly vfsRoot: string;
    readonly ops: JjWorkspaceOps;
    readonly repo: JjRepoFixture;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  withJjRepo({ prefix: "t3-vfs-", seed: true }, (repo) =>
    Effect.gen(function* () {
      const { base, driver, fileSystem, path, process, root } = repo;
      const vfsRoot = jjVfsRoot(path, base);
      const ops = makeJjWorkspaces({
        driver,
        process,
        fileSystem,
        path,
        worktreesDir: path.join(base, "worktrees"),
        bookmarkTo: makeJjRemotes({ driver, process }).bookmarkTo,
        virtualWorkspaces: { root: vfsRoot, enabled: Effect.succeed(true) },
      });
      yield* Effect.addFinalizer(() =>
        // The daemon outlives its starter by design; this one's folder goes away with the test.
        fileSystem.readFileString(path.join(vfsRoot, "logs", "jj-daemon.pid")).pipe(
          Effect.flatMap((pid) =>
            Effect.sync(() => globalThis.process.kill(Number(pid), "SIGKILL")),
          ),
          Effect.ignore,
        ),
      );
      const { worktree } = yield* ops.createWorktree({
        cwd: root,
        refName: "main",
        newRefName: BOOKMARK,
        path: null,
      });
      yield* Effect.addFinalizer(() =>
        ops.removeWorktree({ cwd: root, path: worktree.path, force: true }).pipe(Effect.ignore),
      );
      assert.lengthOf(yield* fileSystem.readDirectory(path.join(vfsRoot, "workspaces")), 1);
      return yield* use({ cwd: worktree.path, vfsRoot, ops, repo });
    }).pipe(Effect.scoped),
  );

describe.skipIf(!JJ_VFS_AVAILABLE)("virtual jj workspaces", () => {
  it.live("keeps what is written in the mount, and removes only the mount", () =>
    withVirtualWorkspace(({ cwd, ops, repo: { driver, fileSystem, path, root } }) =>
      Effect.gen(function* () {
        const seed = path.join(cwd, "seed.txt");
        const paths = yield* resolveJjRepoPaths(fileSystem, path, cwd);
        assert.equal(paths.workspaceRoot, cwd);
        assert.equal(paths.mainWorkspaceRoot, root);
        assert.isTrue(paths.isSecondaryWorkspace);

        const original = yield* fileSystem.readFileString(seed);
        yield* fileSystem.writeFileString(seed, "edited\n");
        assert.isFalse((yield* driver.currentChange(cwd)).empty);
        yield* runJj(cwd, ["restore"]);
        assert.equal(yield* fileSystem.readFileString(seed), original);

        // As when a thread gets its branch name: the mount goes on under the new one.
        yield* runJj(cwd, ["workspace", "rename", workspaceNameForRef("feat/renamed")]);
        yield* fileSystem.writeFileString(seed, "kept\n");
        const dirty = yield* ops.removeWorktree({ cwd: root, path: cwd }).pipe(Effect.flip);
        assert.include(dirty.message, "uncommitted");
        yield* runJj(cwd, ["commit", "-m", "kept"]);
        yield* runJj(cwd, ["bookmark", "create", BOOKMARK, "-r", "@-"]);

        yield* ops.removeWorktree({ cwd: root, path: cwd, force: true });
        assert.isFalse(yield* fileSystem.exists(cwd));
        assert.equal(yield* runJj(root, ["file", "show", "-r", BOOKMARK, "seed.txt"]), "kept\n");
        assert.lengthOf(yield* driver.listWorkspaces(root), 1);
      }),
    ),
  );

  it.live("mounts a workspace again after its jjfsd was killed, and cleans it up when idle", () =>
    withVirtualWorkspace(({ cwd, vfsRoot, repo: { driver, fileSystem, path, process, root } }) =>
      Effect.gen(function* () {
        const seed = path.join(cwd, "seed.txt");
        yield* runJj(cwd, ["bookmark", "create", BOOKMARK, "-r", "@-"]);
        const logs = path.join(vfsRoot, "logs");
        const pidFile = (yield* fileSystem.readDirectory(logs)).find(
          (entry) => entry.startsWith("jjfsd-") && entry.endsWith(".pid"),
        )!;
        const pid = Number(yield* fileSystem.readFileString(path.join(logs, pidFile)));
        globalThis.process.kill(pid, "SIGKILL");

        // Reads fail from the moment the kernel notices.
        yield* fileSystem.readFileString(seed).pipe(Effect.forever, Effect.ignore);
        const failures: Array<string> = [];
        yield* mountVirtualWorkspaces({ fileSystem, path, process }, vfsRoot, (subject, cause) =>
          Effect.sync(() => {
            if (cause !== null) failures.push(`${subject}: ${cause.detail}`);
          }),
        );
        assert.deepEqual(failures, []);
        assert.isNotEmpty(yield* fileSystem.readFileString(seed));

        const inspected = yield* inspectJjStorageCleanup(cwd, BOOKMARK);
        assert.isNull(inspected.reason);
        assert.isNull(yield* removeJjStorageCleanup(cwd, BOOKMARK, inspected.commitId));
        assert.isFalse(yield* fileSystem.exists(cwd));
        assert.lengthOf(yield* driver.listWorkspaces(root), 1);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.live("leaves a file at the destination alone when it cannot mount there", () =>
    withVirtualWorkspace(({ ops, vfsRoot, repo: { driver, fileSystem, path, base, root } }) =>
      Effect.gen(function* () {
        const destination = path.join(base, "taken");
        yield* fileSystem.writeFileString(destination, "mine\n");
        yield* ops
          .createWorktree({ cwd: root, refName: "main", newRefName: "taken", path: destination })
          .pipe(Effect.flip);
        assert.equal(yield* fileSystem.readFileString(destination), "mine\n");
        assert.lengthOf(yield* fileSystem.readDirectory(path.join(vfsRoot, "workspaces")), 1);
        assert.lengthOf(yield* driver.listWorkspaces(root), 2);
      }),
    ),
  );
});
