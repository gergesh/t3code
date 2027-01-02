// oxlint-disable effecttsgo/node-builtin-import -- what is installed, and what the file system can do, is probed at module load.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import { JJ_AVAILABLE, runJj, withJjRepo } from "../vcs/testing/JjTestSupport.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { layerCheckoutInspection } from "../workspace/ignoredFiles.ts";
import { readRemovedTrash } from "../workspace/removedTrash.ts";
import { makeJjRemotes } from "./JjRemotes.ts";
import * as JjVfs from "./JjVfs.ts";
import { pruneVirtualBases, refreshVirtualBase, repositoryIdOf } from "./JjVfsBase.ts";
import {
  findSettledWorkspace,
  pruneSettledWorkspaces,
  settleVirtualWorkspace,
} from "./JjVfsSettle.ts";
import { listSettled, savedFilesFolder, writeSettled } from "./JjVfsSettledRecord.ts";
import { makeJjWorkspaces } from "./JjWorkspaces.ts";

const runs = (command: string, args: string[]) =>
  NodeChildProcess.spawnSync(command, args, { stdio: "ignore" }).status === 0;
const JJ_VFS_AVAILABLE =
  JJ_AVAILABLE && ["jj-daemon", "jjfsd"].every((command) => runs(command, ["--help"]));
const ON_BTRFS = NodeChildProcess.spawnSync("stat", ["-f", "-c", "%T", NodeOS.tmpdir()], {
  encoding: "utf8",
}).stdout?.startsWith("btrfs");

const BRANCH = "feat/settle";
const write = (root: string, files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) {
    const file = NodePath.join(root, name);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, text);
  }
};
const read = (root: string, name: string) => NodeFS.readFileSync(NodePath.join(root, name), "utf8");

const withProject = <A, E>(
  use: (fixture: {
    readonly root: string;
    readonly vfsRoot: string;
    readonly stateDir: string;
    readonly mount: string;
    readonly deps: JjVfs.JjVfsDeps;
    readonly open: () => Effect.Effect<string, { readonly message: string }>;
    /** Runs `before` at the last moment before the unmount, when everything has been saved. */
    readonly settleAfter: (
      before: () => void,
    ) => Effect.Effect<
      string | null,
      { readonly message: string },
      FileSystem.FileSystem | Path.Path
    >;
    readonly settle: Effect.Effect<
      string | null,
      { readonly message: string },
      FileSystem.FileSystem | Path.Path
    >;
    readonly refresh: Effect.Effect<void, never, FileSystem.FileSystem | Path.Path>;
    readonly setVirtual: (enabled: boolean) => void;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  withJjRepo(
    { prefix: "t3-vs-", seed: true },
    ({ base, driver, fileSystem, path, process, root }) =>
      Effect.gen(function* () {
        write(root, {
          ".gitignore":
            "# jw:trash\nnode_modules\n/.alchemy\ndist\n\n.env*\nlocal\n/pkg/.alchemy\n",
          "pkg/index.ts": "x",
        });
        yield* runJj(root, ["commit", "-m", "rules"]);
        yield* runJj(root, ["bookmark", "move", "main", "--to", "@-"]);
        write(root, { "node_modules/a/index.js": "main", ".env": "main", ".env.same": "same" });
        const vfsRoot = JjVfs.jjVfsRoot(path, base);
        let enabled = true;
        const ops = makeJjWorkspaces({
          driver,
          process,
          fileSystem,
          path,
          worktreesDir: path.join(base, "worktrees"),
          bookmarkTo: makeJjRemotes({ driver, process }).bookmarkTo,
          virtualWorkspaces: { root: vfsRoot, enabled: Effect.sync(() => enabled) },
        });
        const deps = { fileSystem, path, process };
        const mount = path.join(base, "worktrees", "thread");
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const vfs = JjVfs.make(deps, vfsRoot);
            for (const workspace of yield* vfs.records)
              yield* vfs.discard(workspace, "none").pipe(Effect.ignore);
            const pid = yield* fileSystem.readFileString(
              path.join(vfsRoot, "logs", "jj-daemon.pid"),
            );
            // The daemon outlives its starter by design.
            yield* Effect.sync(() => globalThis.process.kill(Number(pid), "SIGKILL"));
          }).pipe(Effect.ignore),
        );
        return yield* use({
          root,
          vfsRoot,
          stateDir: base,
          mount,
          deps,
          open: () =>
            ops
              .createWorktree({ cwd: root, refName: "main", newRefName: BRANCH, path: mount })
              .pipe(Effect.map(({ worktree }) => worktree.path)),
          settleAfter: (before) =>
            settleVirtualWorkspace(mount).pipe(
              Effect.provideService(VcsProcess.VcsProcess, {
                run: (input) =>
                  Effect.suspend(() => {
                    // Not the one that clears the way for mounting it again.
                    if (input.command === "fusermount3" && !input.args.includes("-z")) before();
                    return process.run(input);
                  }),
              }),
              Effect.provide(layerCheckoutInspection),
            ),
          settle: settleVirtualWorkspace(mount).pipe(Effect.provide(layerCheckoutInspection)),
          refresh: refreshVirtualBase(vfsRoot, repositoryIdOf(root), root).pipe(
            Effect.provideService(VcsProcess.VcsProcess, process),
          ),
          setVirtual: (next) => {
            enabled = next;
          },
        });
      }).pipe(Effect.scoped),
  );

const age = (root: string) => {
  // A base is not built from files that changed just now.
  const past = 1_767_225_600;
  for (const name of ["node_modules", ".gitignore", ".alchemy", "dist", "pkg/dist"])
    if (NodeFS.existsSync(NodePath.join(root, name)))
      NodeFS.utimesSync(NodePath.join(root, name), past, past);
};

describe.skipIf(!JJ_VFS_AVAILABLE)("settling a virtual workspace", () => {
  it.live("removes it whole, and brings back its edits and its own local files", () =>
    withProject(({ root, vfsRoot, stateDir, mount, deps, open, settle }) =>
      Effect.gen(function* () {
        yield* open();
        write(mount, {
          "seed.txt": "edited",
          "new.txt": "new",
          // Over jj's default size limit, which only some builds apply in a mount.
          "big.bin": "b".repeat(3_000_000),
          "node_modules/b.js": "installed here",
          ".env": "changed here",
          ".env.same": "same",
          "local/deep/key": "only here",
        });
        NodeFS.chmodSync(`${mount}/local/deep/key`, 0o600);
        const change = yield* runJj(mount, ["log", "--no-graph", "-r", "@", "-T", "change_id"]);

        assert.isNull(yield* settle);
        assert.isFalse(NodeFS.existsSync(mount));
        assert.deepEqual(NodeFS.readdirSync(`${vfsRoot}/state`), []);
        assert.deepEqual(NodeFS.readdirSync(`${vfsRoot}/workspaces`), []);
        const [settled] = yield* listSettled(deps, vfsRoot);
        assert.sameMembers([...settled!.saved], [".env", "local"]);
        const folder = savedFilesFolder(deps.path, vfsRoot, settled!.id);
        assert.equal(NodeFS.statSync(folder).mode & 0o777, 0o700);

        write(root, { ".env": "main moved on" });
        yield* open();
        assert.equal(read(mount, "seed.txt"), "edited");
        assert.equal(read(mount, "new.txt"), "new");
        assert.lengthOf(read(mount, "big.bin"), 3_000_000);
        assert.equal(read(mount, ".env"), "changed here");
        assert.equal(read(mount, ".env.same"), "same");
        assert.equal(read(mount, "local/deep/key"), "only here");
        assert.equal(NodeFS.statSync(`${mount}/local/deep/key`).mode & 0o777, 0o600);
        // The same change, still being edited, not a new one on top of it.
        assert.equal(
          yield* runJj(mount, ["log", "--no-graph", "-r", "@", "-T", "change_id"]),
          change,
        );
        assert.lengthOf(yield* listSettled(deps, vfsRoot), 0);
        // So that the project's setup does not write the main checkout's `.env` over this one.
        assert.deepEqual(yield* readRemovedTrash(stateDir, mount), []);
      }),
    ),
  );

  it.live("keeps it mounted when something would be lost", () =>
    withProject(({ vfsRoot, mount, deps, open, settle }) =>
      Effect.gen(function* () {
        yield* open();
        const kept = Effect.fnUntraced(function* (reason: string) {
          assert.include(yield* settle, reason);
          assert.equal(read(mount, ".env"), "mine");
          assert.lengthOf(yield* listSettled(deps, vfsRoot), 0);
          assert.lengthOf(NodeFS.readdirSync(`${vfsRoot}/workspaces`), 1);
        });
        write(mount, { ".env": "mine", "node_modules/repo/.git/HEAD": "ref: refs/heads/main" });
        yield* kept("contains a repository");
        NodeFS.rmSync(`${mount}/node_modules`, { recursive: true });
        write(mount, { "clone/.git/HEAD": "ref: refs/heads/main", "clone/file": "x" });
        yield* kept("contains a repository");
        NodeFS.rmSync(`${mount}/clone`, { recursive: true });

        const [id] = NodeFS.readdirSync(`${vfsRoot}/state`);
        NodeFS.mkdirSync(`${vfsRoot}/state/${id}/lost-1`);
        yield* kept("jjfsd set files aside");
        NodeFS.rmdirSync(`${vfsRoot}/state/${id}/lost-1`);

        const busy = NodeFS.openSync(`${mount}/seed.txt`, "r");
        yield* kept("could not be unmounted");
        NodeFS.closeSync(busy);

        // A named pipe has no bytes to save.
        NodeChildProcess.execFileSync("mkfifo", [`${vfsRoot}/pipe`]);
        NodeFS.chmodSync(`${vfsRoot}/settled`, 0o500);
        yield* kept("could not be saved");
        NodeFS.chmodSync(`${vfsRoot}/settled`, 0o700);
        assert.isNull(yield* settle);
      }),
    ),
  );

  it.live("stays when a local file is written in place after it was saved or compared", () =>
    withProject(({ root, vfsRoot, mount, deps, open, settle, settleAfter }) =>
      Effect.gen(function* () {
        write(root, { ".env.main": "as main", "local/a": "as main" });
        yield* open();
        write(mount, {
          ".env": "mine",
          ".env.main": "as main",
          ".env.same": "same",
          "local/a": "as main",
        });
        // Same length, so neither the overlay's index nor a size shows it.
        const inPlace = (name: string, text: string) => () => {
          const file = NodeFS.openSync(`${mount}/${name}`, "r+");
          NodeFS.writeSync(file, text);
          NodeFS.closeSync(file);
        };
        for (const [name, text] of [
          [".env", "MINE"],
          [".env.main", "AS MAIN"],
          ["local/a", "AS MAIN"],
        ] as const) {
          assert.include(
            yield* settleAfter(inPlace(name, text)),
            `${name.split("/")[0]} was written to`,
          );
          assert.equal(read(mount, name), text);
          assert.lengthOf(yield* listSettled(deps, vfsRoot), 0);
        }
        // What was written is then saved like any other local file.
        assert.isNull(yield* settle);
        yield* open();
        assert.equal(read(mount, ".env"), "MINE");
        assert.equal(read(mount, ".env.main"), "AS MAIN");
        assert.equal(read(mount, "local/a"), "AS MAIN");
      }),
    ),
  );

  it.live("finishes or forgets a settle that a stopped server left, by how far it got", () =>
    withProject(({ root, vfsRoot, mount, deps, open, settle }) =>
      Effect.gen(function* () {
        const mountAll = JjVfs.mountVirtualWorkspaces(deps, vfsRoot, () => Effect.void);
        yield* open();
        write(mount, { "seed.txt": "edited", ".env": "mine" });
        const vfs = JjVfs.make(deps, vfsRoot);
        const [workspace] = yield* vfs.records;
        const record = NodeFS.readFileSync(`${vfsRoot}/workspaces/${workspace!.id}.json`);
        assert.isNull(yield* settle);
        const [settled] = yield* listSettled(deps, vfsRoot);

        // Stopped after the unmount: the removal goes on, and nothing is mounted half-removed.
        NodeFS.writeFileSync(`${vfsRoot}/workspaces/${workspace!.id}.json`, record);
        yield* mountAll;
        assert.lengthOf(yield* vfs.records, 0);
        assert.isFalse(NodeFS.existsSync(mount));

        // Stopped before the last step of reopening: the copies stay until it has worked.
        assert.isNotNull(yield* findSettledWorkspace(deps, vfsRoot, mount));
        const backing = `${vfsRoot}/backing/${workspace!.repositoryId}/cut-short`;
        yield* runJj(root, [
          "workspace",
          "add",
          "--no-colocate",
          "--name",
          settled!.workspaceName,
          "-r",
          settled!.commitId,
          backing,
        ]);
        yield* open();
        assert.isFalse(NodeFS.existsSync(backing));
        assert.equal(read(mount, ".env"), "mine");

        // Stopped after it was mounted again, before the copies were forgotten.
        NodeFS.mkdirSync(`${vfsRoot}/settled/${settled!.id}`, { recursive: true });
        yield* writeSettled(deps, vfsRoot, settled!);
        assert.isNull(yield* findSettledWorkspace(deps, vfsRoot, mount));
        assert.lengthOf(yield* listSettled(deps, vfsRoot), 0);

        // Stopped after saving, before the unmount: the workspace is whole and stays.
        const [again] = yield* vfs.records;
        NodeFS.mkdirSync(`${vfsRoot}/settled/${again!.id}`, { recursive: true });
        yield* writeSettled(deps, vfsRoot, { ...settled!, id: again!.id, phase: "saved" });
        yield* mountAll;
        assert.lengthOf(yield* listSettled(deps, vfsRoot), 0);
        assert.equal(read(mount, "seed.txt"), "edited");

        assert.isNull(yield* settle);
        yield* pruneSettledWorkspaces(deps, vfsRoot, () => false);
        assert.deepEqual(NodeFS.readdirSync(`${vfsRoot}/settled`), []);
      }),
    ),
  );

  it.live(
    "keeps the saved files when it cannot be mounted again, and can go on without jj-vfs",
    () =>
      withProject(({ vfsRoot, mount, deps, open, settle, setVirtual }) =>
        Effect.gen(function* () {
          yield* open();
          write(mount, { "seed.txt": "edited", ".env": "mine" });
          assert.isNull(yield* settle);
          const registry = `${vfsRoot}/workspaces.toml`;
          NodeFS.renameSync(registry, `${registry}.aside`);
          NodeFS.mkdirSync(registry);
          const failure = yield* open().pipe(Effect.flip);
          assert.include(failure.message, "Could not mount this thread's workspace again");
          const [settled] = yield* listSettled(deps, vfsRoot);
          assert.include(failure.message, settled!.commitId);
          assert.equal(read(savedFilesFolder(deps.path, vfsRoot, settled!.id), ".env"), "mine");

          setVirtual(false);
          yield* open();
          assert.isTrue(NodeFS.existsSync(`${mount}/.jj/repo`));
          assert.equal(read(mount, "seed.txt"), "edited");
          assert.equal(read(mount, ".env"), "mine");
          assert.lengthOf(yield* listSettled(deps, vfsRoot), 0);
        }),
      ),
  );
});

describe.skipIf(!JJ_VFS_AVAILABLE)("a virtual workspace's dependencies", () => {
  it.live("starts without them when there is no base", () =>
    withProject(({ root, vfsRoot, mount, open }) =>
      Effect.gen(function* () {
        write(root, { ".gitignore": "node_modules\n.env*\nlocal\n" });
        yield* open();
        assert.isFalse(NodeFS.existsSync(`${mount}/node_modules`));
        assert.isFalse(NodeFS.existsSync(`${vfsRoot}/bases`));
      }),
    ),
  );

  it.live.skipIf(!ON_BTRFS)("come from a base without secrets, each workspace on its own", () =>
    withProject(({ root, vfsRoot, mount, deps, open, settle, refresh }) =>
      Effect.gen(function* () {
        const bases = `${vfsRoot}/bases/${repositoryIdOf(root)}`;
        yield* refresh;
        assert.isFalse(NodeFS.existsSync(`${bases}/base.json`), "files that change just now");
        write(root, {
          ".alchemy/state/app": "main's resources",
          "pkg/.alchemy/state": "main's",
          "dist/server/.dev.vars": "main's secret",
          "dist/server/index.js": "main",
          "pkg/dist/server/wrangler.json": "names the main checkout's folders",
          "node_modules/a/.env.example": "main",
        });
        age(root);
        // What a server killed in the middle of a build leaves.
        NodeFS.mkdirSync(`${bases}/base-cut-short/data`, { recursive: true });
        yield* refresh;
        assert.lengthOf(
          NodeFS.readdirSync(bases).filter((name) => name.startsWith("base-")),
          1,
        );
        assert.lengthOf(
          NodeFS.readdirSync(bases).filter((name) => name.startsWith("ready-")),
          1,
        );
        const base = () => NodeFS.readdirSync(bases).find((name) => name.startsWith("base-"))!;
        const index = read(bases, `${base()}/overlay/index`);
        assert.notMatch(index, /\t(?:\.env|\.alchemy|(?:pkg\/)?dist)/);
        assert.include(index, "node_modules/a/.env.example");

        // One from before these rules can hold what they leave out: unused, then replaced.
        const old = base();
        const { rules: _, ...older } = JSON.parse(read(bases, "base.json"));
        write(bases, { "base.json": JSON.stringify(older) });
        yield* open();
        assert.isFalse(NodeFS.existsSync(`${mount}/node_modules`));
        assert.isNull(yield* settle);
        yield* refresh;
        assert.notEqual(base(), old);

        yield* open();
        assert.equal(read(mount, "node_modules/a/index.js"), "main");
        assert.equal(read(mount, ".env"), "main");
        assert.isFalse(NodeFS.existsSync(`${mount}/.alchemy`));
        assert.isFalse(NodeFS.existsSync(`${mount}/pkg/.alchemy`));
        assert.isFalse(NodeFS.existsSync(`${mount}/dist`));
        assert.isFalse(NodeFS.existsSync(`${mount}/pkg/dist`));
        write(mount, { "node_modules/a/index.js": "here", ".env": "here" });
        assert.equal(read(root, "node_modules/a/index.js"), "main");
        assert.include(yield* runJj(mount, ["st"]), "no changes");
        // jjfsd moves files between the overlay and the rest of its state.
        write(mount, { "new.txt": "new", "seed.txt": "edited" });
        assert.include(yield* runJj(mount, ["st"]), "A new.txt");

        assert.isNull(yield* settle);
        yield* open();
        assert.equal(read(mount, "new.txt"), "new");
        assert.equal(read(mount, "node_modules/a/index.js"), "main");
        assert.equal(read(mount, ".env"), "here");
        assert.isNull(yield* settle);

        yield* pruneVirtualBases(vfsRoot, () => false).pipe(
          Effect.provideService(VcsProcess.VcsProcess, deps.process),
        );
        assert.deepEqual(NodeFS.readdirSync(`${vfsRoot}/bases`), []);
      }),
    ),
  );

  it.live.skipIf(!ON_BTRFS)(
    "leave out what the workspace's revision tracks or does not ignore",
    () =>
      withProject(({ root, mount, open, refresh }) =>
        Effect.gen(function* () {
          age(root);
          yield* refresh;
          // The base was made from rules that this revision does not have.
          write(root, { ".gitignore": "# jw:trash\nother\n\nlocal\n" });
          yield* runJj(root, [
            "commit",
            "--config",
            'snapshot.auto-track="none()"',
            "-m",
            "other rules",
          ]);
          yield* runJj(root, ["bookmark", "move", "main", "--to", "@-"]);
          yield* open();
          assert.isFalse(NodeFS.existsSync(`${mount}/node_modules`));
          assert.isFalse(NodeFS.existsSync(`${mount}/.env`));
          assert.include(yield* runJj(mount, ["st"]), "no changes");
        }),
      ),
  );
});
