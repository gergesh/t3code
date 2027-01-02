// oxlint-disable effecttsgo/node-builtin-import -- real Git worktrees with links, which a delete must not follow.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "./config.ts";
import { jjVfsRoot } from "./jj/JjVfs.ts";
import { settledFolder, writeSettled } from "./jj/JjVfsSettledRecord.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import { ServerActivation } from "./serverActivation.ts";
import * as Settings from "./serverSettings.ts";
import * as SettledTrash from "./settledTrash.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import { bringBackTrash, readRemovedTrash } from "./workspace/removedTrash.ts";
import { ThreadWorktreeRestore } from "./workspace/restoreMissingWorktree.ts";
import { withWorkspaceLease } from "./workspace/workspaceLease.ts";

const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, { cwd, stdio: "pipe" });
const write = (root: string, files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) {
    const file = NodePath.join(root, name);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, text);
  }
};
const read = (root: string, name: string) => NodeFS.readFileSync(NodePath.join(root, name), "utf8");
const ON_BTRFS = NodeChildProcess.spawnSync("stat", ["-f", "-c", "%T", NodeOS.tmpdir()], {
  encoding: "utf8",
}).stdout?.startsWith("btrfs");
const LONG_AGO = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z");
const shell = (id: string, worktreePath: string, overrides: object = {}) =>
  ({
    id: ThreadId.make(id),
    projectId: ProjectId.make("project"),
    worktreePath,
    status: "completed",
    activeRunId: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    settledAt: LONG_AGO,
    settledOverride: "settled",
    createdAt: LONG_AGO,
    updatedAt: LONG_AGO,
    lineage: {
      parentThreadId: null,
      rootThreadId: ThreadId.make(id),
      relationshipToParent: null,
    },
    ...overrides,
  }) as unknown as OrchestrationV2ThreadShell;

const withSettledWorktree = <A, E, R>(
  use: (fixture: {
    readonly main: string;
    readonly worktree: string;
    readonly stateDir: string;
    readonly trash: SettledTrash.SettledTrash["Service"];
    /** Hands the server an event, and returns once it has taken it. */
    readonly emit: (type: string, thread: OrchestrationV2ThreadShell) => Effect.Effect<void>;
    /** Done when the thread's missing workspace is being restored. */
    readonly restored: Deferred.Deferred<void>;
    readonly state: {
      threads: OrchestrationV2ThreadShell[];
      projectRoots: string[];
      terminals: Array<{ status: string; cwd: string; worktreePath: string | null }>;
      queued: boolean;
    };
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const main = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-main-" }));
    NodeFS.mkdirSync(config.worktreesDir, { recursive: true });
    const worktree = NodePath.join(NodeFS.realpathSync(config.worktreesDir), "feature");
    write(main, {
      ".gitignore": "# jw:trash\nnode_modules\ndist\n.alchemy\n\n.env\n",
      "dist/tracked.js": "tracked",
    });
    git(main, "init", "-q", "-b", "main");
    git(main, "config", "user.email", "t3@example.com");
    git(main, "config", "user.name", "T3");
    git(main, "add", "-A", "-f");
    git(main, "commit", "-qm", "first");
    git(main, "worktree", "add", "-q", "-b", "feature", worktree);
    write(worktree, {
      "node_modules/a/index.js": "worktree",
      "dist/built.js": "built",
      ".env": "mine",
      "new.txt": "untracked",
    });
    write(main, { "node_modules/a/index.js": "main" });
    const state = {
      threads: [shell("thread-1", worktree)],
      projectRoots: [main],
      terminals: [] as Array<{ status: string; cwd: string; worktreePath: string | null }>,
      queued: false,
    };
    const events = yield* Queue.unbounded<{
      readonly type: string;
      readonly payload: OrchestrationV2ThreadShell;
      readonly taken: Deferred.Deferred<void>;
    }>();
    const restored = yield* Deferred.make<void>();
    const context = yield* Layer.build(
      SettledTrash.layer.pipe(Layer.provide(VcsProcess.layer)),
    ).pipe(
      Effect.provideService(ThreadWorktreeRestore, {
        restore: () => Deferred.succeed(restored, undefined).pipe(Effect.asVoid),
      } as unknown as ThreadWorktreeRestore["Service"]),
      Effect.provideService(ServerActivation, Effect.void),
      Effect.provideService(Settings.ServerSettingsService, {
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      } as unknown as Settings.ServerSettingsService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        listShells: () =>
          Effect.sync(() => state.projectRoots.map((workspaceRoot) => ({ workspaceRoot }))),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        getThreadWorktreePaths: () =>
          Effect.sync(() =>
            state.threads.map((thread) => ({
              threadId: thread.id,
              worktreePath: thread.worktreePath!,
            })),
          ),
        getThreadShell: (id: ThreadId) =>
          Effect.sync(() => state.threads.find((thread) => thread.id === id) ?? null),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      Effect.provideService(ProviderSessionManager.ProviderSessionManagerV2, {
        isLive: () => Effect.succeed(true),
      } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
      Effect.provideService(Orchestrator.OrchestratorV2, {
        streamReactorEvents: () =>
          Stream.fromQueue(events).pipe(
            Stream.flatMap((event) =>
              Stream.concat(
                Stream.make(event),
                // Pulled once the event before it has been handled.
                Stream.fromEffectDrain(Deferred.succeed(event.taken, undefined)),
              ),
            ),
          ),
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
      Effect.provideService(SqlClient.SqlClient, (() =>
        Effect.succeed([])) as unknown as SqlClient.SqlClient),
      Effect.provideService(TerminalManager.TerminalManager, {
        listMetadata: Effect.sync(() => state.terminals),
      } as unknown as TerminalManager.TerminalManager["Service"]),
      Effect.provideService(PendingSettleScripts.PendingSettleScripts, {
        has: () => state.queued,
      } as unknown as PendingSettleScripts.PendingSettleScripts["Service"]),
    );
    return yield* use({
      main,
      worktree,
      stateDir: config.stateDir,
      trash: Context.get(context, SettledTrash.SettledTrash),
      restored,
      emit: Effect.fnUntraced(function* (type, payload) {
        const taken = yield* Deferred.make<void>();
        yield* Queue.offer(events, { type, payload, taken });
        yield* Deferred.await(taken);
      }),
      state,
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "settled-trash-" }),
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
      ),
    ),
  );

// Without /proc it deletes nothing.
describe.skipIf(!NodeFS.existsSync("/proc/self/cwd"))("SettledTrash", () => {
  it.live("deletes only the rebuildable files, and brings them back from the main checkout", () =>
    withSettledWorktree(({ main, worktree, stateDir, trash }) =>
      Effect.gen(function* () {
        const result = yield* trash.clean(worktree);
        assert.sameMembers("deleted" in result ? [...result.deleted] : [result.kept], [
          "node_modules",
          "dist/built.js",
        ]);
        assert.deepEqual(NodeFS.readdirSync(worktree).toSorted(), [
          ".env",
          ".git",
          ".gitignore",
          "dist",
          "new.txt",
        ]);
        assert.deepEqual(NodeFS.readdirSync(`${worktree}/dist`), ["tracked.js"]);
        assert.isTrue(NodeFS.existsSync(`${main}/node_modules/a/index.js`));

        // `.env` differs from the main checkout's, so a setup action that copies it must not run.
        assert.isFalse(yield* bringBackTrash(stateDir, worktree));
        write(main, { ".env": "mine" });
        assert.isTrue(yield* bringBackTrash(stateDir, worktree));
        assert.deepEqual(yield* readRemovedTrash(stateDir, worktree), []);
        assert.equal(NodeFS.readFileSync(`${worktree}/.env`, "utf8"), "mine");
      }),
    ),
  );

  it.live("never brings a deployment's state or secrets over from the main checkout", () =>
    withSettledWorktree(({ main, worktree, stateDir, trash }) =>
      Effect.gen(function* () {
        write(main, {
          ".alchemy/state/app": "main's resources",
          "dist/server/.dev.vars": "main's secret",
          "dist/server/index.js": "main",
          "dist/client/app.js": "main",
          // Packages ship such files, and an install without one is broken.
          "node_modules/a/.env.example": "main",
        });
        write(worktree, {
          ".alchemy/state/app": "its own",
          "dist/server/.dev.vars": "its own",
          "dist/client/app.js": "its own",
        });
        const result = yield* trash.clean(worktree);
        assert.includeMembers("deleted" in result ? [...result.deleted] : [], [
          ".alchemy",
          "dist/server",
          "dist/client",
        ]);
        yield* bringBackTrash(stateDir, worktree);
        assert.isFalse(NodeFS.existsSync(`${worktree}/.alchemy`));
        assert.isFalse(NodeFS.existsSync(`${worktree}/dist/server`));
        // Only where blocks can be shared is anything copied at all.
        if (!ON_BTRFS) return;
        assert.equal(read(worktree, "node_modules/a/.env.example"), "main");
        assert.equal(read(worktree, "dist/client/app.js"), "main");
      }),
    ),
  );

  it.live("mounts a virtual workspace again when its thread reopens during the removal", () =>
    withSettledWorktree(({ main, worktree, stateDir, emit, restored }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = jjVfsRoot(path, stateDir);
        // The removal holds this lease, and writes its record only near its end.
        yield* withWorkspaceLease(
          worktree,
          Effect.gen(function* () {
            yield* emit("thread.unsettled", shell("thread-1", worktree));
            NodeFS.mkdirSync(settledFolder(path, root, "gone"), { recursive: true });
            yield* writeSettled({ fileSystem, path, process: yield* VcsProcess.VcsProcess }, root, {
              id: "gone",
              phase: "removing",
              mount: worktree,
              mainWorkspaceRoot: main,
              gitDir: `${main}/.git`,
              workspaceName: "gone",
              commitId: String(git(main, "rev-parse", "HEAD")).trim(),
              changeId: "z",
              edit: false,
              saved: [],
            });
          }),
        );
        yield* Deferred.await(restored);
      }).pipe(Effect.provide(VcsProcess.layer)),
    ),
  );

  it.live("leaves a worktree alone while anything may use it", () =>
    withSettledWorktree(({ main, worktree, trash, state }) =>
      Effect.gen(function* () {
        const kept = Effect.fnUntraced(function* (reason: string, target = worktree) {
          assert.deepEqual(yield* trash.clean(target), { kept: reason });
          assert.isTrue(NodeFS.existsSync(`${worktree}/node_modules/a/index.js`));
        });
        const settled = state.threads;
        state.threads = [
          ...settled,
          shell("thread-2", `${worktree}/dist`, { settledAt: null, settledOverride: null }),
        ];
        yield* kept("a thread that uses it is not settled");
        state.threads = [shell("thread-1", worktree, { activeRunId: "run", status: "running" })];
        yield* kept("a thread that uses it is running or has pending work");
        state.threads = [shell("thread-1", worktree, { updatedAt: yield* DateTime.now })];
        yield* kept("settled moments ago");
        state.threads = settled;
        state.queued = true;
        yield* kept("settle script is queued");
        state.queued = false;
        state.terminals = [{ status: "running", cwd: `${worktree}/dist`, worktreePath: null }];
        yield* kept("open terminal");
        state.terminals = [];
        state.projectRoots = [main, worktree];
        yield* kept("contains a project checkout");
        state.projectRoots = [main];
        git(main, "worktree", "lock", worktree);
        yield* kept("worktree is locked");
        git(main, "worktree", "unlock", worktree);

        const child = NodeChildProcess.spawn("sleep", ["60"], { cwd: `${worktree}/node_modules` });
        yield* kept(`process ${child.pid} uses it`);
        child.kill();

        state.threads = [shell("thread-1", main)];
        yield* kept("outside the managed worktree folder", main);
        const link = `${NodePath.dirname(worktree)}/link`;
        NodeFS.symlinkSync(worktree, link);
        yield* kept("worktree is a symbolic link", link);
      }),
    ),
  );

  it.live("counts a subagent as settled with its parent", () =>
    withSettledWorktree(({ worktree, trash, state }) =>
      Effect.gen(function* () {
        const child = shell("child", worktree, {
          settledAt: null,
          settledOverride: null,
          lineage: {
            parentThreadId: ThreadId.make("thread-1"),
            rootThreadId: ThreadId.make("thread-1"),
            relationshipToParent: "subagent",
          },
        });
        state.threads = [...state.threads, child];
        assert.property(yield* trash.clean(worktree), "deleted");
      }),
    ),
  );
});
