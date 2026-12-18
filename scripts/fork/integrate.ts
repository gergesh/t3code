// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Fork maintenance CLI.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { writeAgentPrompt } from "./agent.ts";
import {
  checkedOutBranches,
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
  pullRequestState,
  readJson,
  refExists,
  repoRoot,
  requireClean,
  runShellLive,
  sha,
  short,
  stateDir,
  subject,
  table,
  timestamp,
  upstreamRef,
  warn,
  writeJson,
  type Manifest,
  type PullRequestState,
} from "./lib.ts";
import { autoResolve, describeConflicts, installMergeDriver } from "./resolve.ts";

export interface IntegrateOptions {
  readonly manifestPath: string;
  readonly branch: string | undefined;
  readonly reset: boolean;
  readonly continue: boolean;
  readonly abort: boolean;
  readonly fetch: boolean;
  readonly install: boolean;
  readonly format: boolean;
  readonly check: boolean;
  readonly tests: readonly string[];
  readonly skipPullRequests: readonly number[];
  readonly agent: boolean;
  readonly selfCommand: string;
}

interface Step {
  readonly kind: "branch" | "pr";
  readonly name: string;
  /** Pinned commit to merge, so a resumed run merges what the first run planned. */
  readonly commit: string;
  readonly message: string;
}

interface Skipped {
  readonly kind: "branch" | "pr" | "carry";
  readonly name: string;
  readonly reason: string;
}

interface IntegrateState {
  readonly target: string;
  readonly base: string;
  readonly startedAt: string;
  readonly original: { readonly branch?: string | undefined; readonly sha: string };
  readonly previousTip?: string | undefined;
  readonly steps: readonly Step[];
  readonly skipped: readonly Skipped[];
  readonly merged: string[];
  lockfileStale: boolean;
}

const statePath = () => NodePath.join(stateDir(), "integrate-state.json");
const saveState = (state: IntegrateState) => writeJson(statePath(), state);
const clearState = () => NodeFS.rmSync(statePath(), { force: true });

const tail = (file: string, lines: number) => {
  try {
    return NodeFS.readFileSync(file, "utf8").split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
};

const planSteps = (manifest: Manifest, options: IntegrateOptions, base: string) => {
  const steps: Step[] = [];
  const skipped: Skipped[] = [];

  const carryStates = new Map<number, PullRequestState>();
  for (const entry of manifest.branches) {
    if (entry.enabled === false) {
      skipped.push({
        kind: "branch",
        name: entry.name,
        reason: `disabled${entry.note ? `: ${entry.note}` : ""}`,
      });
    }
  }
  for (const entry of enabledBranches(manifest)) {
    const ref = `refs/heads/${entry.name}`;
    const remote = `refs/remotes/${manifest.originRemote}/${entry.name}`;
    let source = ref;
    if (!refExists(ref)) {
      if (refExists(remote)) {
        warn(`${entry.name}: no local branch, merging ${manifest.originRemote}/${entry.name}`);
        source = remote;
      } else {
        skipped.push({ kind: "branch", name: entry.name, reason: "branch does not exist" });
        continue;
      }
    }
    if (isAncestor(source, base)) {
      skipped.push({
        kind: "branch",
        name: entry.name,
        reason: "nothing beyond upstream (merged or empty)",
      });
      continue;
    }
    for (const number of entry.carries ?? []) {
      const state = pullRequestState(manifest, number);
      carryStates.set(number, state);
      if (state.state === "MERGED") {
        skipped.push({
          kind: "carry",
          name: `#${number} in ${entry.name}`,
          reason: "merged upstream: drop its commit from the carry branch",
        });
      }
    }
    steps.push({
      kind: "branch",
      name: entry.name,
      commit: sha(source),
      message: `Merge branch '${entry.name}'`,
    });
  }

  for (const entry of manifest.pullRequests) {
    if (entry.enabled === false) {
      skipped.push({
        kind: "pr",
        name: `#${entry.number}`,
        reason: `disabled: ${entry.note ?? "no reason given"}`,
      });
      continue;
    }
    if (options.skipPullRequests.includes(entry.number)) {
      skipped.push({ kind: "pr", name: `#${entry.number}`, reason: "skipped on the command line" });
      continue;
    }
    const state = carryStates.get(entry.number) ?? pullRequestState(manifest, entry.number);
    const label = state.title || entry.title || "";
    if (state.state === "MERGED" || state.state === "CLOSED") {
      skipped.push({
        kind: "pr",
        name: `#${entry.number} ${label}`.trim(),
        reason: `${state.state.toLowerCase()} upstream`,
      });
      continue;
    }
    const ref = `refs/fork/pr/${entry.number}`;
    const fetched = git(
      "fetch",
      "--quiet",
      manifest.upstreamRemote,
      `+pull/${entry.number}/head:${ref}`,
    );
    if (fetched.code !== 0) {
      skipped.push({
        kind: "pr",
        name: `#${entry.number} ${label}`.trim(),
        reason: `fetching its head failed: ${fetched.err.trim().split("\n")[0]}`,
      });
      continue;
    }
    if (isAncestor(ref, base)) {
      skipped.push({
        kind: "pr",
        name: `#${entry.number} ${label}`.trim(),
        reason: "already in upstream main",
      });
      continue;
    }
    steps.push({
      kind: "pr",
      name: `#${entry.number} ${label}`.trim(),
      commit: sha(ref),
      message: `Merge upstream PR #${entry.number}${label ? `: ${label}` : ""}`,
    });
  }
  return { steps, skipped };
};

const stopOnConflict = (state: IntegrateState, step: Step, options: IntegrateOptions) => {
  const files = autoResolve({ regenerateLockfile: false }).remaining;
  const continueCommand = `${options.selfCommand} integrate --continue`;
  const abortCommand = `${options.selfCommand} integrate --abort`;
  log("");
  log(`CONFLICT  merging ${step.name} (${short(step.commit)} ${subject(step.commit)})`);
  log("  files:");
  log(describeConflicts(files));
  log("");
  log(
    "Resolve the files, then `git add` them and `git commit --no-edit` (or just `git add`), then:",
  );
  log(`  ${continueCommand}`);
  log(`Start over (deletes nothing, resets ${state.target} to the previous tip):  ${abortCommand}`);
  if (options.agent) {
    const prompt = writeAgentPrompt({
      operation: "integrate",
      what: `merge of ${step.kind === "pr" ? "upstream PR" : "branch"} \`${step.name}\` into \`${state.target}\` (${state.merged.length} of ${state.steps.length} steps merged before it)`,
      files,
      details: [
        `Commit being merged: ${short(step.commit)} ${subject(step.commit)}`,
        `Both sides must survive: \`${state.target}\` already holds upstream main plus the earlier steps; the merged side is the one named above.`,
      ],
      continueCommand,
      abortCommand,
    });
    log(`Agent prompt: ${prompt}`);
  }
};

/** Merges every unmerged step; returns the step that stopped on a conflict. */
const mergeSteps = (state: IntegrateState) => {
  if (inProgress() === "merge") {
    const auto = autoResolve({ regenerateLockfile: false });
    state.lockfileStale ||= auto.lockfileStale;
    if (auto.remaining.length > 0) {
      const step = state.steps.find((candidate) => !isAncestor(candidate.commit, "HEAD"));
      if (step) return step;
      die("A merge is in progress with conflicts, but no planned step matches it.");
    }
    const committed = git("commit", "--no-verify", "--no-edit");
    if (committed.code !== 0) die(`git commit failed:\n${committed.err}`);
  } else if (inProgress() !== undefined) {
    die(`A ${inProgress()} is in progress. Finish or abort it first.`);
  }

  for (const step of state.steps) {
    if (isAncestor(step.commit, "HEAD")) {
      if (!state.merged.includes(step.name)) state.merged.push(step.name);
      continue;
    }
    log(`merging ${step.name}`);
    const result = git("merge", "--no-ff", "--no-edit", "-m", step.message, step.commit);
    if (result.code !== 0) {
      if (inProgress() !== "merge") {
        die(`git merge ${step.name} failed:\n${result.err || result.out}`);
      }
      const auto = autoResolve({ regenerateLockfile: false });
      state.lockfileStale ||= auto.lockfileStale;
      if (auto.remaining.length > 0) {
        saveState(state);
        return step;
      }
      const committed = git("commit", "--no-verify", "--no-edit");
      if (committed.code !== 0) die(`git commit failed:\n${committed.err}`);
    }
    state.merged.push(step.name);
    saveState(state);
  }
  return undefined;
};

const packageFilesChanged = (base: string) =>
  gitOut("diff", "--name-only", base, "HEAD")
    .split("\n")
    .some((file) => /(^|\/)package\.json$|^pnpm-(lock|workspace)\.yaml$/.test(file));

const commitIfDirty = (message: string) => {
  git("add", "-u");
  if (gitOut("status", "--porcelain", "--untracked-files=no") === "") return false;
  const result = git("commit", "--no-verify", "--quiet", "-m", message);
  if (result.code !== 0) die(`git commit failed:\n${result.err}`);
  return true;
};

interface Verification {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

const finalize = (state: IntegrateState, manifest: Manifest, options: IntegrateOptions) => {
  const stamp = timestamp();
  const logs = stateDir();
  const verifications: Verification[] = [];
  const notes: string[] = [];

  const runStep = (name: string, command: string) => {
    const logFile = NodePath.join(logs, `integrate-${stamp}-${name.replace(/\W+/g, "-")}.log`);
    log(`\n$ ${command}   (log: ${logFile})`);
    const code = runShellLive(command, { logFile });
    verifications.push({
      name,
      ok: code === 0,
      detail: code === 0 ? "passed" : `exit ${code}, log ${logFile}`,
    });
    if (code !== 0) log(tail(logFile, 40));
    return code === 0;
  };

  if (options.install && (state.lockfileStale || packageFilesChanged(state.base))) {
    if (runStep("install", manifest.installCommand)) {
      if (commitIfDirty("chore: refresh pnpm-lock.yaml for the integration")) {
        notes.push("committed a refreshed pnpm-lock.yaml");
      }
    }
  }
  if (options.format) {
    if (
      runStep("format", manifest.formatCommand) &&
      commitIfDirty("style: format the integration")
    ) {
      notes.push("committed formatting changes");
    }
  }
  if (options.check) runStep("check", manifest.checkCommand);
  for (const command of [...manifest.testCommands, ...options.tests])
    runStep(`test ${command}`, command);

  const rows: string[][] = [["kind", "item", "result"]];
  for (const name of state.merged) {
    const step = state.steps.find((candidate) => candidate.name === name);
    rows.push([step?.kind ?? "?", name, "merged"]);
  }
  for (const skip of state.skipped) rows.push([skip.kind, skip.name, `skipped: ${skip.reason}`]);
  for (const verification of verifications) {
    rows.push([
      "verify",
      verification.name,
      verification.ok ? "ok" : `FAILED (${verification.detail})`,
    ]);
  }

  const originRef = `${manifest.originRemote}/${state.target}`;
  const push = refExists(originRef)
    ? `git push --force-with-lease=refs/heads/${state.target}:${sha(originRef)} ${manifest.originRemote} ${state.target}`
    : `git push ${manifest.originRemote} ${state.target}`;
  const summary = [
    `${state.target} = ${short("HEAD")} on ${upstreamRef(manifest)} ${short(state.base)}`,
    state.previousTip ? `previous tip of ${state.target}: ${state.previousTip}` : "",
    ...notes,
    "",
    table(rows),
    "",
    "Nothing was pushed. To publish, run yourself:",
    `  ${push}`,
  ]
    .filter((line, index, all) => line !== "" || all[index - 1] !== "")
    .join("\n");
  const summaryFile = NodePath.join(logs, `integrate-${stamp}-summary.txt`);
  NodeFS.writeFileSync(summaryFile, `${summary}\n`);
  log(`\n${summary}\n\nsummary saved: ${summaryFile}`);

  clearState();
  return verifications.every((verification) => verification.ok) ? 0 : 3;
};

export const integrate = (options: IntegrateOptions): number => {
  const manifest = loadManifest(options.manifestPath);
  const upstream = upstreamRef(manifest);
  installMergeDriver();

  const existing = readJson<IntegrateState>(statePath());

  if (options.abort) {
    if (inProgress() === "merge") git("merge", "--abort");
    if (existing) {
      const { original, target, previousTip } = existing;
      git(
        "switch",
        "--quiet",
        "--force",
        ...(original.branch ? [original.branch] : ["--detach", original.sha]),
      );
      if (previousTip) git("update-ref", `refs/heads/${target}`, previousTip);
      else git("branch", "-D", target);
    }
    clearState();
    log("integrate aborted.");
    return 0;
  }

  let state: IntegrateState;
  if (options.continue) {
    if (!existing) return die("No integrate run to continue.");
    if (currentBranch() !== existing.target) {
      die(
        `Expected ${existing.target} to be checked out, but HEAD is ${currentBranch() ?? "detached"}.`,
      );
    }
    state = existing;
  } else {
    if (existing) {
      die(
        `An integrate run is unfinished (${existing.target}). Use \`integrate --continue\` or \`integrate --abort\`.`,
      );
    }
    if (inProgress() !== undefined)
      die(`A ${inProgress()} is in progress. Finish or abort it first.`);
    requireClean();
    if (options.fetch) fetchRemotes(manifest);
    if (!refExists(upstream)) die(`${upstream} does not exist. Is the remote configured?`);

    const target = options.branch ?? manifest.integrationBranch;
    if (target === manifest.upstreamBranch || target.startsWith(`${manifest.upstreamRemote}/`)) {
      die(`Refusing to rebuild ${target}.`);
    }
    const targetExists = refExists(`refs/heads/${target}`);
    const elsewhere = checkedOutBranches().get(target);
    if (elsewhere && NodePath.resolve(elsewhere) !== NodePath.resolve(repoRoot())) {
      die(`${target} is checked out in ${elsewhere}. Use --branch <name> for a different target.`);
    }
    if (targetExists && !options.reset) {
      die(
        `${target} already exists (${short(`refs/heads/${target}`)}). Pass --reset to rebuild it from ${upstream}; the old tip stays reachable at refs/fork-backup/${target}/.`,
      );
    }

    const base = sha(upstream);
    log(`planning against ${upstream} ${short(base)}...`);
    const plan = planSteps(manifest, options, base);
    log(`${plan.steps.length} steps, ${plan.skipped.length} skipped`);
    for (const skip of plan.skipped) log(`  skip ${skip.kind} ${skip.name}: ${skip.reason}`);

    const original = { branch: currentBranch(), sha: sha("HEAD") };
    const previousTip = targetExists ? sha(`refs/heads/${target}`) : undefined;
    if (previousTip) git("update-ref", `refs/fork-backup/${target}/${timestamp()}`, previousTip);
    const switched = git("switch", "--quiet", "-C", target, base);
    if (switched.code !== 0) die(`git switch -C ${target} failed:\n${switched.err}`);
    state = {
      target,
      base,
      startedAt: new Date().toISOString(),
      original,
      previousTip,
      steps: plan.steps,
      skipped: plan.skipped,
      merged: [],
      lockfileStale: false,
    };
    saveState(state);
  }

  const stopped = mergeSteps(state);
  if (stopped) {
    stopOnConflict(state, stopped, options);
    return 2;
  }
  return finalize(state, manifest, options);
};
