/**
 * Deletes the rebuildable ignored files (`# jw:trash` rules) of worktrees whose threads are all
 * settled, and the whole workspace where it is virtual. Independent of storage cleanup: the markers are the opt-in, and the worktree stays.
 * Linux only, where /proc shows whether anything still runs there.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ProviderSessionJson } from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "./config.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import { forkParked } from "./serverActivation.ts";
import * as Settings from "./serverSettings.ts";
import {
  SETTLE_SCRIPT_GRACE_MS,
  storageCleanupThreadIdle,
  worktreeSettlementChain,
} from "./storageCleanup.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { jjVfsRoot } from "./jj/JjVfs.ts";
import {
  examineVirtualWorkspace,
  findSettledWorkspace,
  pruneSettledWorkspaces,
  settleVirtualWorkspace,
} from "./jj/JjVfsSettle.ts";
import * as JjProcess from "./vcs/JjProcess.ts";
import { virtualWorkspaceOf } from "./vcs/JjRepo.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import { removeWorktreeIgnoredPaths } from "./vcs/worktreeRemoval.ts";
import {
  layerCheckoutInspection,
  listIgnoredFiles,
  openCheckout,
  processUsing,
} from "./workspace/ignoredFiles.ts";
import { bringBackTrash, readRemovedTrash, recordRemovedTrash } from "./workspace/removedTrash.ts";
import { ThreadWorktreeRestore } from "./workspace/restoreMissingWorktree.ts";
import { withWorkspaceLease } from "./workspace/workspaceLease.ts";
import { resolveManagedWorktreeRoots } from "./worktreesDirectory.ts";

const FIRST_SWEEP_DELAY = "5 minutes";
const SWEEP_INTERVAL = "1 hour";
const PAUSE_BETWEEN_WORKTREES = "5 seconds";

const decodeSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJson),
);

export class SettledTrash extends Context.Service<
  SettledTrash,
  {
    /**
     * Cleans one worktree now if nothing forbids it. Returns what it deleted, which is `.` for a
     * virtual workspace, or why it did not.
     */
    readonly clean: (
      worktreePath: string,
    ) => Effect.Effect<{ readonly kept: string } | { readonly deleted: ReadonlyArray<string> }>;
    /** Cleans every settled worktree not known to be clean, one at a time. */
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/settledTrash") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const engine = yield* Orchestrator.OrchestratorV2;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const scripts = yield* PendingSettleScripts.PendingSettleScripts;
  const settingsService = yield* Settings.ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const terminals = yield* TerminalManager.TerminalManager;
  const services = yield* Effect.context<
    | ChildProcessSpawner.ChildProcessSpawner
    | FileSystem.FileSystem
    | Path.Path
    | ServerConfig.ServerConfig
  >();
  const isLinux = (yield* HostProcess.Platform) === "linux";

  const canonical = (target: string) =>
    fs.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));
  const holds = (root: string, target: string) =>
    target === root || target.startsWith(`${root}${path.sep}`);
  /** Worktrees known to be clean, with the thread trees that use them. */
  const clean = new Map<string, ReadonlySet<ThreadId>>();
  const worktreeRestore = yield* ThreadWorktreeRestore;
  const vfsRoot = jjVfsRoot(path, config.stateDir);
  const vfsDeps = { fileSystem: fs, path, process: yield* VcsProcess.VcsProcess };
  const slot = yield* Semaphore.make(1);

  /** Why the worktree must be left alone for now, or the thread trees that use it. */
  const usage = Effect.fn("SettledTrash.usage")(function* (root: string) {
    for (const project of yield* projectStore.listShells())
      if (holds(root, yield* canonical(project.workspaceRoot)))
        return "contains a project checkout";
    const settings = yield* settingsService.getSettings;
    const now = yield* Clock.currentTimeMillis;
    const roots = new Set<ThreadId>();
    for (const binding of yield* projections.getThreadWorktreePaths({ includeArchived: true })) {
      const folder = yield* canonical(binding.worktreePath);
      // A thread above, in or below the worktree has its files in reach.
      if (!holds(root, folder) && !holds(folder, root)) continue;
      const thread = yield* projections.getThreadShell(binding.threadId);
      if (thread === null) continue;
      const byId = new Map([[thread.id, thread]]);
      for (let current = thread; current.settledAt === null;) {
        const parentId = current.lineage.parentThreadId;
        const parent =
          parentId === null || byId.has(parentId)
            ? null
            : yield* projections.getThreadShell(parentId);
        if (parent === null) break;
        byId.set(parent.id, parent);
        current = parent;
      }
      const chain = worktreeSettlementChain(thread, byId, now, settings);
      if (chain.length === 0) return "a thread that uses it is not settled";
      if (!storageCleanupThreadIdle(thread, now, settings))
        return "a thread that uses it is running or has pending work";
      if (chain.some((member) => scripts.has(member.id))) return "settle script is queued";
      const since = Math.max(
        ...chain.map((member) =>
          DateTime.toEpochMillis(member.settledAt === null ? member.createdAt : member.updatedAt),
        ),
      );
      if (now - since < SETTLE_SCRIPT_GRACE_MS) return "settled moments ago";
      roots.add(thread.lineage.rootThreadId);
      for (const member of chain) roots.add(member.id);
    }
    if (roots.size === 0) return "no thread uses it";
    for (const terminal of yield* terminals.listMetadata) {
      if (terminal.status !== "starting" && terminal.status !== "running") continue;
      for (const folder of [terminal.cwd, terminal.worktreePath])
        if (folder !== null && holds(root, yield* canonical(folder))) return "open terminal";
    }
    const sessions = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_provider_sessions
      WHERE status <> 'stopped'
    `.pipe(NodeSqliteClient.readOnly);
    for (const row of sessions) {
      const session = yield* decodeSession(row.payload_json);
      if (
        holds(root, yield* canonical(session.cwd)) &&
        (yield* providerSessions.isLive(session.id))
      )
        return "provider session is still open";
    }
    return roots;
  });

  const cleanOne = Effect.fn("SettledTrash.clean")(
    function* (worktreePath: string) {
      const kept = (reason: string) => ({ kept: reason });
      if (!isLinux) return kept("running processes cannot be checked here");
      if (!(yield* fs.exists(worktreePath))) return kept("folder is gone");
      const root = yield* fs.realPath(worktreePath);
      if (
        root !==
        path.join(yield* fs.realPath(path.dirname(worktreePath)), path.basename(worktreePath))
      )
        return kept("worktree is a symbolic link");
      const managed = yield* resolveManagedWorktreeRoots(yield* settingsService.getSettings);
      if (!managed.some((folder) => root !== folder && holds(folder, root)))
        return kept("outside the managed worktree folder");
      const before = yield* usage(root);
      if (typeof before === "string") return kept(before);

      const inspect = Effect.gen(function* () {
        const checkout = yield* openCheckout(root);
        if (checkout === null || checkout.isMain || checkout.mainRoot === null)
          return "not a linked worktree";
        if (checkout.kind === "git" && (yield* fs.exists(path.join(checkout.git.gitDir, "locked"))))
          return "worktree is locked";
        return { checkout, files: yield* listIgnoredFiles(checkout.git) };
      }).pipe(Effect.scoped);
      // Most worktrees have nothing to delete: find that out without holding the lease.
      const first = yield* inspect;
      if (typeof first === "string") return kept(first);
      const virtual = (yield* virtualWorkspaceOf(fs, path, root)) !== null;
      if (virtual && !first.files.marked) return kept("the repository has no `# jw:trash` rules");
      if (!virtual && first.files.trash.length === 0) {
        clean.set(root, before);
        return { deleted: [] };
      }
      if (virtual) {
        // Ahead of the lease: it is the slow part, and quick when it runs again under it.
        const examined = yield* examineVirtualWorkspace(root);
        if (typeof examined === "string") {
          yield* Effect.logInfo("kept a settled thread's virtual workspace", {
            worktreePath,
            reason: examined,
          });
          return kept(examined);
        }
      }
      return yield* withWorkspaceLease(
        root,
        Effect.gen(function* () {
          const roots = yield* usage(root);
          if (typeof roots === "string") return kept(roots);
          if (virtual) {
            const using = yield* processUsing(root);
            if (using === null) return kept("running processes cannot be checked here");
            if (using.length > 0) return kept(`process ${using[0]} uses it`);
            const reason = yield* settleVirtualWorkspace(root);
            if (reason !== null) {
              yield* Effect.logInfo("kept a settled thread's virtual workspace", {
                worktreePath,
                reason,
              });
              return kept(reason);
            }
            yield* Effect.logInfo("removed a settled thread's virtual workspace", { worktreePath });
            return { deleted: ["."] };
          }
          if (first.checkout.kind === "jj") {
            // A stale workspace has files on disk that its commit, which says what is tracked, lacks.
            const status = yield* JjProcess.jjCommand(
              yield* VcsProcess.VcsProcess,
              "SettledTrash.status",
              root,
              ["status"],
              {
                config: [["snapshot.auto-track", '"none()"']],
                allowNonZeroExit: true,
                retryStaleWorkspace: false,
              },
            );
            if (status.exitCode !== 0) return kept("working-copy snapshot failed");
          }
          const latest = yield* inspect;
          if (typeof latest === "string") return kept(latest);
          const using = yield* processUsing(root);
          if (using === null) return kept("running processes cannot be checked here");
          if (using.length > 0) return kept(`process ${using[0]} uses it`);
          const entries = latest.files.trash.map((entry) => entry.path);
          yield* recordRemovedTrash(config.stateDir, worktreePath, entries);
          yield* removeWorktreeIgnoredPaths(root, entries);
          clean.set(root, roots);
          yield* Effect.logInfo("deleted the rebuildable files of a settled worktree", {
            worktreePath,
            entries: entries.length,
          });
          return { deleted: entries };
        }),
      );
    },
    (effect, worktreePath) =>
      effect.pipe(
        Effect.provideService(VcsProcess.BackgroundGitWork, true),
        Effect.catch((cause) =>
          Effect.logWarning("could not delete a settled worktree's rebuildable files", {
            worktreePath,
            cause,
          }).pipe(Effect.as({ kept: "could not be inspected or emptied" })),
        ),
        // The only trace of why a settled worktree still has its files.
        Effect.tap((result) =>
          "kept" in result
            ? Effect.annotateCurrentSpan({ "settled_trash.kept": result.kept })
            : Effect.void,
        ),
        Effect.provide(layerCheckoutInspection),
        Effect.provideContext(services),
        slot.withPermits(1),
      ),
  );

  const forgetUnused = Effect.gen(function* () {
    const bindings = yield* projections.getThreadWorktreePaths({ includeArchived: true });
    // The same spelling the mount was recorded with, whose folder is gone now.
    const used = new Set<string>();
    for (const { worktreePath } of bindings) {
      used.add(path.resolve(worktreePath));
      used.add(
        path.join(yield* canonical(path.dirname(worktreePath)), path.basename(worktreePath)),
      );
    }
    yield* pruneSettledWorkspaces(vfsDeps, vfsRoot, (mount) => used.has(mount));
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("could not forget deleted threads' settled workspaces", { cause }),
    ),
  );
  const sweep = Effect.gen(function* () {
    yield* forgetUnused;
    const bindings = yield* projections.getThreadWorktreePaths({ includeArchived: true });
    for (const worktreePath of new Set(bindings.map((binding) => binding.worktreePath))) {
      if (!(yield* fs.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)))) continue;
      if (clean.has(yield* canonical(worktreePath))) continue;
      const result = yield* cleanOne(worktreePath);
      if ("deleted" in result && result.deleted.length > 0)
        yield* Effect.sleep(PAUSE_BETWEEN_WORKTREES);
      else yield* Effect.sleep("100 millis");
    }
  }).pipe(
    Effect.catch((cause) => Effect.logWarning("settled worktree sweep failed", { cause })),
    Effect.withSpan("SettledTrash.sweep"),
  );

  if (isLinux) {
    yield* forkParked(
      sweep.pipe(Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)), Effect.delay(FIRST_SWEEP_DELAY)),
    );
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("lifecycle"), (event) => {
        if (event.type === "thread.deleted") return forgetUnused;
        if (event.type !== "thread.settled" && event.type !== "thread.unsettled")
          return Effect.void;
        const thread = event.payload;
        for (const [root, threads] of clean)
          if (threads.has(thread.id) || threads.has(thread.lineage.rootThreadId))
            clean.delete(root);
        const worktreePath = thread.worktreePath;
        if (worktreePath === null) return Effect.void;
        if (event.type === "thread.settled")
          return cleanOne(worktreePath).pipe(
            // The settle script and the thread's terminals finish first.
            Effect.delay(SETTLE_SCRIPT_GRACE_MS + 5_000),
            Effect.forkScoped,
            Effect.asVoid,
          );
        // Ahead of the next message, which does the same if this has not finished.
        // A removal that still runs has the lease, and writes what to bring back only near its end.
        return withWorkspaceLease(
          worktreePath,
          findSettledWorkspace(vfsDeps, vfsRoot, path.resolve(worktreePath)),
        ).pipe(
          Effect.flatMap((settled) =>
            settled === null ? Effect.void : worktreeRestore.restore(thread),
          ),
          Effect.catch((cause) =>
            Effect.logWarning("could not mount a reopened thread's workspace yet", {
              worktreePath,
              cause,
            }),
          ),
          Effect.andThen(readRemovedTrash(config.stateDir, worktreePath)),
          Effect.flatMap((missing) =>
            missing === null || missing.length === 0
              ? Effect.void
              : bringBackTrash(config.stateDir, worktreePath),
          ),
          Effect.forkScoped,
          Effect.asVoid,
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("settled worktree event stream failed", { cause }),
        ),
      ),
    );
  }
  return SettledTrash.of({ clean: cleanOne, sweep });
});

export const layer = Layer.effect(SettledTrash, make);
