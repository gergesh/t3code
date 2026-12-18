// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Fork maintenance CLI.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { writeAgentPrompt } from "./agent.ts";
import {
  checkedOutBranches,
  countRange,
  currentBranch,
  die,
  enabledBranches,
  fetchRemotes,
  git,
  gitOut,
  inProgress,
  isAncestor,
  loadManifest,
  log,
  readJson,
  refExists,
  repoRoot,
  requireClean,
  sha,
  short,
  stateDir,
  subject,
  table,
  upstreamRef,
  warn,
  writeJson,
  type BranchEntry,
  type Manifest,
} from "./lib.ts";
import { autoResolve, describeConflicts, installMergeDriver } from "./resolve.ts";

export interface SyncOptions {
  readonly manifestPath: string;
  readonly only: readonly string[];
  readonly fetch: boolean;
  readonly dryRun: boolean;
  readonly updateRefs: boolean;
  readonly agent: boolean;
  readonly continue: boolean;
  readonly abort: boolean;
  /** Command that re-invokes this tool, for the hints printed on a stop. */
  readonly selfCommand: string;
}

type Status = "rebased" | "up-to-date" | "merged-upstream" | "missing" | "blocked" | "conflict";

interface Result {
  readonly status: Status;
  readonly from?: string;
  readonly to?: string;
  readonly detail?: string | undefined;
}

interface SyncState {
  readonly startedAt: string;
  readonly upstream: string;
  readonly original: { readonly branch?: string | undefined; readonly sha: string };
  readonly oldTips: Record<string, string>;
  readonly results: Record<string, Result>;
  current?: { readonly branch: string; readonly onto: string; readonly oldBase: string };
}

const statePath = () => NodePath.join(stateDir(), "sync-state.json");

const loadState = () => readJson<SyncState>(statePath());
const saveState = (state: SyncState) => writeJson(statePath(), state);
const clearState = () => NodeFS.rmSync(statePath(), { force: true });

const tipOf = (branch: string) => sha(`refs/heads/${branch}`);

const findOldBase = (entry: BranchEntry, state: SyncState, upstream: string) => {
  const branch = `refs/heads/${entry.name}`;
  if (entry.parent === undefined) return gitOut("merge-base", branch, upstream);
  const candidates = [
    state.oldTips[entry.parent],
    git("merge-base", "--fork-point", `refs/heads/${entry.parent}`, branch).out.trim(),
  ];
  for (const candidate of candidates) {
    if (candidate && candidate !== tipOf(entry.parent) && isAncestor(candidate, branch)) {
      return candidate;
    }
  }
  return gitOut("merge-base", branch, `refs/heads/${entry.parent}`);
};

const conflictReport = (state: SyncState, options: SyncOptions) => {
  const current = state.current!;
  const stopped = git("rev-parse", "--verify", "--quiet", "REBASE_HEAD");
  const commit = stopped.code === 0 ? stopped.out.trim() : "";
  const files = autoResolve({ regenerateLockfile: false }).remaining;
  const what = `rebase of \`${current.branch}\` onto \`${current.onto}\`${
    commit ? `, applying ${short(commit)} "${subject(commit)}"` : ""
  }`;
  const continueCommand = `${options.selfCommand} sync --continue`;
  const abortCommand = `${options.selfCommand} sync --abort`;
  log("");
  log(`CONFLICT  branch ${current.branch}`);
  log(`  rebasing onto ${current.onto}`);
  if (commit) log(`  while applying ${short(commit)} ${subject(commit)}`);
  log("  files:");
  log(describeConflicts(files));
  log("");
  log("Resolve the files, `git add` them, then:");
  log(`  ${continueCommand}`);
  log(`Give up on this run (restores the branch):  ${abortCommand}`);
  if (options.agent) {
    const prompt = writeAgentPrompt({
      operation: "sync",
      what,
      files,
      details: [`Rebase base: ${current.oldBase} (old) -> ${current.onto} (new).`],
      continueCommand,
      abortCommand,
    });
    log(`Agent prompt: ${prompt}`);
  }
};

const driveRebase = (first: ReturnType<typeof git>) => {
  let result = first;
  for (let attempt = 0; attempt < 200; attempt++) {
    if (result.code === 0 && inProgress() === undefined) return { ok: true as const };
    if (inProgress() !== "rebase") {
      return { ok: false as const, fatal: result.err || result.out };
    }
    const auto = autoResolve({ regenerateLockfile: true });
    if (auto.remaining.length > 0) return { ok: false as const };
    result = git("rebase", "--continue");
    if (result.code !== 0 && /No changes|nothing to commit|empty/i.test(result.err + result.out)) {
      result = git("rebase", "--skip");
    }
  }
  return { ok: false as const, fatal: "rebase did not settle after 200 steps" };
};

const finish = (state: SyncState, manifest: Manifest, options: SyncOptions) => {
  const rows = [["branch", "result", "old -> new"]];
  const pushes: string[] = [];
  for (const [name, result] of Object.entries(state.results)) {
    const range = result.from && result.to ? `${result.from} -> ${result.to}` : "";
    rows.push([name, result.status, [range, result.detail].filter(Boolean).join("  ")]);
    if (result.status === "rebased" && !options.dryRun) {
      const remote = `${manifest.originRemote}/${name}`;
      pushes.push(
        refExists(remote)
          ? `git push --force-with-lease=refs/heads/${name}:${sha(remote)} ${manifest.originRemote} ${name}`
          : `git push ${manifest.originRemote} ${name}`,
      );
    }
  }
  log("");
  log(table(rows));
  const failed = Object.values(state.results).filter(
    (result) => result.status === "blocked" || result.status === "missing",
  );
  if (pushes.length > 0) {
    log("");
    log("Nothing was pushed. To publish the rebased branches, run yourself:");
    for (const push of pushes) log(`  ${push}`);
  }
  const { original } = state;
  if (!options.dryRun) {
    const target =
      original.branch && refExists(`refs/heads/${original.branch}`) ? original.branch : undefined;
    git("switch", "--quiet", ...(target ? [target] : ["--detach", original.sha]));
  }
  clearState();
  return failed.some((result) => result.status === "blocked") ? 1 : 0;
};

const freshState = (manifest: Manifest, options: SyncOptions): SyncState => {
  const upstream = upstreamRef(manifest);
  if (options.fetch) fetchRemotes(manifest);
  if (!refExists(upstream)) die(`${upstream} does not exist. Is the remote configured?`);
  const oldTips: Record<string, string> = {};
  for (const entry of manifest.branches) {
    if (refExists(`refs/heads/${entry.name}`)) oldTips[entry.name] = tipOf(entry.name);
  }
  const state: SyncState = {
    startedAt: new Date().toISOString(),
    upstream: sha(upstream),
    original: { branch: currentBranch(), sha: sha("HEAD") },
    oldTips,
    results: {},
  };
  if (!options.dryRun) saveState(state);
  return state;
};

export const sync = (options: SyncOptions): number => {
  const manifest = loadManifest(options.manifestPath);
  const upstream = upstreamRef(manifest);
  installMergeDriver();

  if (options.abort) {
    if (inProgress() === "rebase") git("rebase", "--abort");
    const state = loadState();
    clearState();
    if (state) {
      const target = state.original.branch ?? state.original.sha;
      git("switch", "--quiet", ...(state.original.branch ? [target] : ["--detach", target]));
    }
    log("sync aborted. Branches finished earlier in the run stay rebased.");
    return 0;
  }

  const existing = loadState();
  const rebasing = inProgress();
  if (rebasing && !(options.continue && existing?.current)) {
    die(
      `A ${rebasing} is in progress. Finish it, or run \`${options.selfCommand} sync --continue\` after resolving, or \`git ${rebasing} --abort\`.`,
    );
  }
  if (options.continue && !existing) die("No sync run to continue.");
  if (!options.continue && existing) {
    die(
      `A sync run is unfinished (started ${existing.startedAt}). Use \`sync --continue\` or \`sync --abort\`.`,
    );
  }
  if (!options.continue) requireClean();
  if (inProgress() === "merge" || inProgress() === "cherry-pick")
    die("Finish the current merge first.");

  const state = existing ?? freshState(manifest, options);
  log(`upstream: ${upstream} = ${short(state.upstream)}`);

  const worktrees = checkedOutBranches();
  const here = repoRoot();

  for (const entry of enabledBranches(manifest)) {
    if (options.only.length > 0 && !options.only.includes(entry.name)) continue;
    if (state.results[entry.name] && state.results[entry.name]!.status !== "conflict") continue;
    const name = entry.name;
    const set = (result: Result) => {
      state.results[name] = result;
      if (!options.dryRun) saveState(state);
    };

    if (state.current?.branch === name) {
      log(`\ncontinuing ${name}`);
      // The person may have run `git rebase --continue` themselves already.
      const outcome =
        inProgress() === "rebase"
          ? driveRebase(git("rebase", "--continue"))
          : { ok: true as const };
      if (
        outcome.ok &&
        !isAncestor(
          state.current.onto === upstream ? upstream : `refs/heads/${state.current.onto}`,
          `refs/heads/${name}`,
        )
      ) {
        die(
          `${name} is not rebased onto ${state.current.onto}. Finish its rebase, then rerun with --continue.`,
        );
      }
      if (!outcome.ok) {
        if ("fatal" in outcome) die(`${name}: ${outcome.fatal}`);
        set({ status: "conflict" });
        conflictReport(state, options);
        return 2;
      }
      set({
        status: "rebased",
        from: short(state.oldTips[name] ?? state.current.oldBase),
        to: short(tipOf(name)),
      });
      delete state.current;
      saveState(state);
      continue;
    }

    if (!refExists(`refs/heads/${name}`)) {
      const remote = `${manifest.originRemote}/${name}`;
      set({
        status: "missing",
        detail: refExists(remote)
          ? `no local branch; ${remote} exists (git branch ${name} ${remote})`
          : "no such branch",
      });
      continue;
    }
    const parentResult = entry.parent ? state.results[entry.parent] : undefined;
    if (
      entry.parent &&
      parentResult &&
      ["missing", "blocked", "conflict"].includes(parentResult.status)
    ) {
      set({ status: "blocked", detail: `parent ${entry.parent} is ${parentResult.status}` });
      continue;
    }
    if (entry.parent && !state.results[entry.parent] && !refExists(`refs/heads/${entry.parent}`)) {
      set({ status: "blocked", detail: `parent ${entry.parent} is missing` });
      continue;
    }
    const elsewhere = worktrees.get(name);
    if (elsewhere && NodePath.resolve(elsewhere) !== NodePath.resolve(here)) {
      set({ status: "blocked", detail: `checked out in ${elsewhere}` });
      continue;
    }

    const onto = entry.parent ? `refs/heads/${entry.parent}` : upstream;
    const tip = tipOf(name);
    if (isAncestor(tip, onto) && tip !== sha(onto)) {
      set({
        status: "merged-upstream",
        detail: `already contained in ${entry.parent ?? upstream}`,
      });
      continue;
    }
    if (options.dryRun && parentResult?.status === "rebased") {
      set({ status: "rebased", from: short(tip), detail: "dry run, after its parent" });
      continue;
    }
    if (isAncestor(onto, `refs/heads/${name}`)) {
      set({ status: "up-to-date", to: short(tip) });
      continue;
    }

    const oldBase = findOldBase(entry, state, upstream);
    const commits = countRange(`${oldBase}..refs/heads/${name}`);
    const merges = Number(
      gitOut("rev-list", "--count", "--merges", `${oldBase}..refs/heads/${name}`),
    );
    log(
      `\n${name}: rebasing ${commits} commit${commits === 1 ? "" : "s"} from ${short(oldBase)} onto ${entry.parent ?? upstream}${merges > 0 ? " (keeping merges)" : ""}`,
    );
    if (options.dryRun) {
      set({ status: "rebased", from: short(tip), detail: "dry run" });
      continue;
    }
    const args = ["rebase", "--onto", sha(onto), oldBase, name];
    if (options.updateRefs) args.push("--update-refs");
    if (merges > 0) args.push("--rebase-merges");
    state.current = { branch: name, onto: entry.parent ?? upstream, oldBase };
    saveState(state);
    const outcome = driveRebase(git(...args));
    if (!outcome.ok) {
      if ("fatal" in outcome) {
        git("rebase", "--abort");
        delete state.current;
        set({ status: "blocked", detail: outcome.fatal.trim().split("\n")[0] });
        warn(`${name}: ${outcome.fatal.trim()}`);
        continue;
      }
      set({ status: "conflict" });
      conflictReport(state, options);
      return 2;
    }
    delete state.current;
    set({ status: "rebased", from: short(tip), to: short(tipOf(name)) });
  }

  return finish(state, manifest, options);
};
