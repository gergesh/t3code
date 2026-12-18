#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Fork maintenance CLI.
// Keeps the fork's feature branches on upstream main and rebuilds the integration branch.
// See scripts/fork/README.md.
//
//   node scripts/fork/fork.ts status
//   node scripts/fork/fork.ts sync        [--continue | --abort] [--only a,b] [--dry-run] [--agent]
//   node scripts/fork/fork.ts integrate   [--continue | --abort] [--branch name] [--reset] [--agent]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { integrate } from "./integrate.ts";
import {
  ForkError,
  checkedOutBranches,
  countRange,
  enabledBranches,
  forkDir,
  isAncestor,
  loadManifest,
  log,
  refExists,
  stateDir,
  table,
  upstreamRef,
} from "./lib.ts";
import { sync } from "./sync.ts";

const USAGE = `usage: node scripts/fork/fork.ts <command> [options]

commands:
  status       branch table: commits ahead of / behind upstream, stack parent, worktree
  sync         fetch, then rebase every manifest branch onto upstream main (stacks respected)
  integrate    rebuild the integration branch: merge branches and upstream PR heads, refresh
               the lockfile, format, check

common options:
  --manifest <file>   manifest to use (default: manifest.json next to this script)
  --no-fetch          do not fetch remotes first
  --agent             on a conflict, also write a prompt file for a coding agent
  --continue          resume after resolving a conflict
  --abort             give up the unfinished run

sync options:
  --only <a,b>        only these branches (full names)
  --dry-run           print the plan, change nothing
  --no-update-refs    do not pass --update-refs to git rebase

integrate options:
  --branch <name>     target branch (default: integrationBranch from the manifest)
  --reset             rebuild the target when it already exists (old tip kept under refs/fork-backup/)
  --skip-pr <n,m>     leave these PRs out for this run
  --no-install        do not refresh the lockfile
  --no-format         do not run the format command
  --no-check          do not run the check command
  --test "<command>"  also run this command (repeatable)
`;

/**
 * A rebase or merge swaps the worktree to branches that do not contain scripts/fork, so the tool
 * runs from a copy under the git dir. `--continue` hints point at that copy.
 */
const relaunchFromCopy = (argv: readonly string[]) => {
  const bin = NodePath.join(stateDir(), "bin");
  if (NodePath.resolve(forkDir()) === NodePath.resolve(bin)) return undefined;
  NodeFS.rmSync(bin, { recursive: true, force: true });
  NodeFS.mkdirSync(bin, { recursive: true });
  for (const file of NodeFS.readdirSync(forkDir())) {
    if (file.endsWith(".ts") || file === "manifest.json") {
      NodeFS.copyFileSync(NodePath.join(forkDir(), file), NodePath.join(bin, file));
    }
  }
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(bin, "fork.ts"), ...argv],
    { stdio: "inherit" },
  );
  return result.status ?? 1;
};

const status = (manifestPath: string) => {
  const manifest = loadManifest(manifestPath);
  const upstream = upstreamRef(manifest);
  const worktrees = checkedOutBranches();
  const rows = [["branch", "ahead", "behind", "parent", "note"]];
  for (const entry of enabledBranches(manifest)) {
    const ref = `refs/heads/${entry.name}`;
    if (!refExists(ref)) {
      rows.push([entry.name, "-", "-", entry.parent ?? "", "missing"]);
      continue;
    }
    const base = entry.parent ? `refs/heads/${entry.parent}` : upstream;
    const where = worktrees.get(entry.name);
    rows.push([
      entry.name,
      String(countRange(`${base}..${ref}`)),
      String(countRange(`${ref}..${base}`)),
      entry.parent ?? "",
      [isAncestor(ref, upstream) ? "in upstream" : "", where ? `worktree ${where}` : ""]
        .filter(Boolean)
        .join("; "),
    ]);
  }
  log(table(rows));
  return 0;
};

const csv = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");

const main = (argv: string[]) => {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    log(USAGE);
    return argv.length === 0 ? 1 : 0;
  }
  const { values, positionals } = NodeUtil.parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      manifest: { type: "string" },
      "no-fetch": { type: "boolean" },
      agent: { type: "boolean" },
      continue: { type: "boolean" },
      abort: { type: "boolean" },
      only: { type: "string" },
      "dry-run": { type: "boolean" },
      "no-update-refs": { type: "boolean" },
      branch: { type: "string" },
      reset: { type: "boolean" },
      "skip-pr": { type: "string" },
      "no-install": { type: "boolean" },
      "no-format": { type: "boolean" },
      "no-check": { type: "boolean" },
      test: { type: "string", multiple: true },
    },
  });
  const command = positionals[0];
  if (command === undefined || !["status", "sync", "integrate"].includes(command)) {
    log(USAGE);
    return 1;
  }

  const relaunched = relaunchFromCopy(argv);
  if (relaunched !== undefined) return relaunched;

  const manifestPath = NodePath.resolve(
    values.manifest ?? NodePath.join(forkDir(), "manifest.json"),
  );
  const selfCommand = `node ${NodePath.join(forkDir(), "fork.ts")}${values.manifest ? ` --manifest ${manifestPath}` : ""}`;

  if (command === "status") return status(manifestPath);
  if (command === "sync") {
    return sync({
      manifestPath,
      only: csv(values.only),
      fetch: !values["no-fetch"],
      dryRun: values["dry-run"] ?? false,
      updateRefs: !values["no-update-refs"],
      agent: values.agent ?? false,
      continue: values.continue ?? false,
      abort: values.abort ?? false,
      selfCommand,
    });
  }
  return integrate({
    manifestPath,
    branch: values.branch,
    reset: values.reset ?? false,
    continue: values.continue ?? false,
    abort: values.abort ?? false,
    fetch: !values["no-fetch"],
    install: !values["no-install"],
    format: !values["no-format"],
    check: !values["no-check"],
    tests: values.test ?? [],
    skipPullRequests: csv(values["skip-pr"]).map(Number),
    agent: values.agent ?? false,
    selfCommand,
  });
};

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof ForkError) {
      console.error(`error: ${error.message}`);
      process.exitCode = 1;
    } else {
      throw error;
    }
  }
}
