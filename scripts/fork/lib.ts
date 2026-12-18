// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/extends-native-error -- Fork maintenance CLI: synchronous git/gh subprocesses and plain console output, deliberately dependency-free so it runs on a fresh checkout before `pnpm install`.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface BranchEntry {
  readonly name: string;
  /** Another manifest branch this one is stacked on. Absent means upstream main. */
  readonly parent?: string;
  /** `false` keeps the entry documented but out of sync and integrate. */
  readonly enabled?: boolean;
  readonly note?: string;
  /** Upstream PRs whose changes this branch carries, so their state is reported. */
  readonly carries?: readonly number[];
}

export interface PullRequestEntry {
  readonly number: number;
  readonly title?: string;
  readonly enabled?: boolean;
  readonly note?: string;
}

export interface Manifest {
  readonly upstreamRemote: string;
  readonly originRemote: string;
  readonly upstreamBranch: string;
  readonly upstreamRepo: string;
  readonly integrationBranch: string;
  readonly installCommand: string;
  readonly formatCommand: string;
  readonly checkCommand: string;
  readonly testCommands: readonly string[];
  readonly branches: readonly BranchEntry[];
  readonly pullRequests: readonly PullRequestEntry[];
}

export interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

export class ForkError extends Error {}

export const die = (message: string): never => {
  throw new ForkError(message);
};

export const log = (message = "") => console.log(message);
export const warn = (message: string) => console.warn(`warning: ${message}`);

export const run = (
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: Record<string, string>; input?: string } = {},
): Run => {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    input: options.input,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  return {
    code: result.status ?? 1,
    out: result.stdout ?? "",
    err: result.stderr ?? (result.error ? String(result.error) : ""),
  };
};

/** Runs a shell command line with output streamed to the terminal; returns its exit code. */
export const runShellLive = (commandLine: string, options: { logFile?: string } = {}) => {
  if (options.logFile) {
    const fd = NodeFS.openSync(options.logFile, "w");
    try {
      return (
        NodeChildProcess.spawnSync("bash", ["-c", commandLine], {
          stdio: ["inherit", fd, fd],
        }).status ?? 1
      );
    } finally {
      NodeFS.closeSync(fd);
    }
  }
  return NodeChildProcess.spawnSync("bash", ["-c", commandLine], { stdio: "inherit" }).status ?? 1;
};

const GIT_ENV = {
  GIT_EDITOR: "true",
  GIT_MERGE_AUTOEDIT: "no",
  GIT_TERMINAL_PROMPT: "0",
  // Rerere stays on so a conflict resolved once is replayed on the next run.
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "rerere.enabled",
  GIT_CONFIG_VALUE_0: "true",
  GIT_CONFIG_KEY_1: "rerere.autoupdate",
  GIT_CONFIG_VALUE_1: "true",
};

export const git = (...args: string[]) => run("git", args, { env: GIT_ENV });

export const gitOut = (...args: string[]) => {
  const result = git(...args);
  if (result.code !== 0) {
    return die(`git ${args.join(" ")} failed:\n${result.err || result.out}`);
  }
  return result.out.trim();
};

export const gitOk = (...args: string[]) => git(...args).code === 0;

export const repoRoot = () => gitOut("rev-parse", "--show-toplevel");
export const commonDir = () =>
  NodePath.resolve(repoRoot(), gitOut("rev-parse", "--git-common-dir"));
export const gitDir = () => NodePath.resolve(repoRoot(), gitOut("rev-parse", "--git-dir"));

export const stateDir = () => {
  const dir = NodePath.join(commonDir(), "fork-tools");
  NodeFS.mkdirSync(dir, { recursive: true });
  return dir;
};

export const readJson = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(NodeFS.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
};

export const writeJson = (file: string, value: unknown) =>
  NodeFS.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

export const refExists = (ref: string) =>
  gitOk("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
export const sha = (ref: string) => gitOut("rev-parse", `${ref}^{commit}`);
export const short = (ref: string) => gitOut("rev-parse", "--short=10", `${ref}^{commit}`);
export const isAncestor = (ancestor: string, descendant: string) =>
  gitOk("merge-base", "--is-ancestor", ancestor, descendant);
export const countRange = (range: string) => Number(gitOut("rev-list", "--count", range));

export const subject = (ref: string) => gitOut("log", "-1", "--format=%s", ref);

export const isDirty = () => gitOut("status", "--porcelain", "--untracked-files=no") !== "";

export const requireClean = () => {
  if (isDirty()) {
    die("The worktree has uncommitted changes. Commit or stash them first.");
  }
};

export const currentBranch = () => {
  const result = git("symbolic-ref", "--quiet", "--short", "HEAD");
  return result.code === 0 ? result.out.trim() : undefined;
};

export const inProgress = (gitDirectory = gitDir()) => {
  if (
    NodeFS.existsSync(NodePath.join(gitDirectory, "rebase-merge")) ||
    NodeFS.existsSync(NodePath.join(gitDirectory, "rebase-apply"))
  ) {
    return "rebase" as const;
  }
  if (NodeFS.existsSync(NodePath.join(gitDirectory, "MERGE_HEAD"))) return "merge" as const;
  if (NodeFS.existsSync(NodePath.join(gitDirectory, "CHERRY_PICK_HEAD")))
    return "cherry-pick" as const;
  return undefined;
};

export const unmergedFiles = () =>
  gitOut("diff", "--name-only", "--diff-filter=U")
    .split("\n")
    .filter((line) => line !== "");

/** Branch name -> path of the worktree that has it checked out. */
export const checkedOutBranches = () => {
  const map = new Map<string, string>();
  let path = "";
  for (const line of gitOut("worktree", "list", "--porcelain").split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    else if (line.startsWith("branch refs/heads/")) {
      map.set(line.slice("branch refs/heads/".length), path);
    }
  }
  return map;
};

export const loadManifest = (file: string): Manifest => {
  const raw = readJson<Partial<Manifest>>(file);
  if (!raw) return die(`Cannot read manifest ${file}`);
  const manifest: Manifest = {
    upstreamRemote: raw.upstreamRemote ?? "upstream",
    originRemote: raw.originRemote ?? "origin",
    upstreamBranch: raw.upstreamBranch ?? "main",
    upstreamRepo: raw.upstreamRepo ?? "pingdotgg/t3code",
    integrationBranch: raw.integrationBranch ?? "yoav/integration",
    installCommand: raw.installCommand ?? "pnpm install --no-frozen-lockfile",
    formatCommand: raw.formatCommand ?? "pnpm run fmt",
    checkCommand: raw.checkCommand ?? "pnpm run check",
    testCommands: raw.testCommands ?? [],
    branches: raw.branches ?? [],
    pullRequests: raw.pullRequests ?? [],
  };
  const names = new Set<string>();
  for (const branch of manifest.branches) {
    if (names.has(branch.name)) die(`Manifest lists ${branch.name} twice.`);
    if (branch.parent !== undefined && !names.has(branch.parent)) {
      die(`${branch.name}: parent ${branch.parent} must be listed earlier in the manifest.`);
    }
    names.add(branch.name);
  }
  return manifest;
};

export const enabledBranches = (manifest: Manifest) =>
  manifest.branches.filter((branch) => branch.enabled !== false);

export const upstreamRef = (manifest: Manifest) =>
  `${manifest.upstreamRemote}/${manifest.upstreamBranch}`;

export const fetchRemotes = (manifest: Manifest) => {
  for (const remote of [manifest.upstreamRemote, manifest.originRemote]) {
    if (!gitOk("remote", "get-url", remote)) {
      warn(`remote ${remote} is not configured; skipping fetch`);
      continue;
    }
    log(`fetching ${remote}...`);
    const result = git("fetch", "--quiet", "--prune", remote);
    if (result.code !== 0) die(`git fetch ${remote} failed:\n${result.err}`);
  }
};

export interface PullRequestState {
  readonly number: number;
  readonly state: "OPEN" | "MERGED" | "CLOSED" | "UNKNOWN";
  readonly title: string;
  readonly head: string;
  readonly mergeable: string;
}

export const pullRequestState = (manifest: Manifest, number: number): PullRequestState => {
  const result = run("gh", [
    "pr",
    "view",
    String(number),
    "-R",
    manifest.upstreamRepo,
    "--json",
    "state,title,headRefOid,mergeable",
  ]);
  if (result.code !== 0) {
    warn(`gh pr view ${number} failed: ${result.err.trim().split("\n")[0]}`);
    return { number, state: "UNKNOWN", title: "", head: "", mergeable: "UNKNOWN" };
  }
  const json = JSON.parse(result.out) as {
    state: PullRequestState["state"];
    title: string;
    headRefOid: string;
    mergeable: string;
  };
  return {
    number,
    state: json.state,
    title: json.title,
    head: json.headRefOid,
    mergeable: json.mergeable,
  };
};

export const table = (rows: readonly (readonly string[])[]) => {
  if (rows.length === 0) return "";
  const widths = rows[0]!.map((_, column) =>
    Math.max(...rows.map((row) => (row[column] ?? "").length)),
  );
  return rows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths[column]!))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
};

export const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export const timestamp = () => new Date().toISOString().replace(/[:.]/g, "-");

export const forkDir = () => NodePath.resolve(import.meta.dirname);
