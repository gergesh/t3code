// oxlint-disable effecttsgo/node-builtin-import -- Fork maintenance CLI.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  commonDir,
  forkDir,
  git,
  gitOut,
  log,
  quote,
  repoRoot,
  runShellLive,
  stateDir,
  unmergedFiles,
  warn,
} from "./lib.ts";

const CATALOG_PATTERN = "apps/*/src/i18n/translations/*.json";
const ATTRIBUTES_MARKER = "# fork-tools: merge translation catalogs by key";

/**
 * Registers `json-merge.ts` as a merge driver for the translation catalogs. The driver is
 * copied into the git dir and referenced by absolute path, so it also works while a rebase
 * has checked out branches that do not contain scripts/fork. `.git/info/attributes` is local
 * and shared by every worktree, so no tracked file changes.
 */
export const installMergeDriver = () => {
  const target = NodePath.join(stateDir(), "json-merge.ts");
  NodeFS.copyFileSync(NodePath.join(forkDir(), "json-merge.ts"), target);
  const config = (key: string, value: string) => {
    const result = git("config", "--local", key, value);
    if (result.code !== 0) throw new Error(`git config ${key} failed: ${result.err}`);
  };
  config("merge.forkjson.name", "fork-tools: three-way merge of JSON catalogs by key");
  config("merge.forkjson.driver", `node ${quote(target)} %O %A %B %P`);

  const attributes = NodePath.join(commonDir(), "info", "attributes");
  NodeFS.mkdirSync(NodePath.dirname(attributes), { recursive: true });
  const existing = NodeFS.existsSync(attributes) ? NodeFS.readFileSync(attributes, "utf8") : "";
  if (!existing.includes(ATTRIBUTES_MARKER)) {
    const prefix = existing === "" || existing.endsWith("\n") ? existing : `${existing}\n`;
    NodeFS.writeFileSync(
      attributes,
      `${prefix}${ATTRIBUTES_MARKER}\n${CATALOG_PATTERN} merge=forkjson\n`,
    );
  }
};

export interface AutoResolveResult {
  /** Files this call resolved and staged. */
  readonly resolved: readonly string[];
  /** Files still needing a person or an agent. */
  readonly remaining: readonly string[];
  /** The lockfile was taken from our side and must be regenerated before it is trusted. */
  readonly lockfileStale: boolean;
}

/**
 * Handles conflicts no person needs to see: pnpm-lock.yaml takes our side and is regenerated
 * from the package.json files (during a rebase straight away, during an integration merge by
 * the final install step).
 */
export const autoResolve = (options: { regenerateLockfile: boolean }): AutoResolveResult => {
  const resolved: string[] = [];
  let lockfileStale = false;
  const unmerged = unmergedFiles();
  const lockfileConflict = unmerged.includes("pnpm-lock.yaml");
  const others = unmerged.filter((file) => file !== "pnpm-lock.yaml");

  if (lockfileConflict) {
    const checkout = git("checkout", "--ours", "--", "pnpm-lock.yaml");
    if (checkout.code === 0 && git("add", "pnpm-lock.yaml").code === 0) {
      lockfileStale = true;
      if (options.regenerateLockfile && others.length === 0) {
        log("pnpm-lock.yaml conflicted: regenerating it from package.json files...");
        const install = runShellLive(
          "pnpm install --lockfile-only --no-frozen-lockfile --ignore-scripts",
        );
        if (install === 0) {
          git("add", "pnpm-lock.yaml");
          lockfileStale = false;
          resolved.push("pnpm-lock.yaml");
        } else {
          warn("pnpm install --lockfile-only failed; leaving pnpm-lock.yaml for you");
          git("checkout", "-m", "--", "pnpm-lock.yaml");
        }
      } else {
        resolved.push("pnpm-lock.yaml");
      }
    }
  }

  return { resolved, remaining: unmergedFiles(), lockfileStale };
};

/** Contents of the three stages, for conflict reports. */
export const conflictHunks = (file: string) => {
  const path = NodePath.join(repoRoot(), file);
  if (!NodeFS.existsSync(path)) return 0;
  return (NodeFS.readFileSync(path, "utf8").match(/^<{7} /gm) ?? []).length;
};

export const describeConflicts = (files: readonly string[]) =>
  files
    .map((file) => {
      const hunks = conflictHunks(file);
      const status = gitOut("status", "--porcelain", "--", file).slice(0, 2);
      return `  ${status.trim() || "UU"} ${file}${hunks > 0 ? ` (${hunks} conflict hunk${hunks === 1 ? "" : "s"})` : ""}`;
    })
    .join("\n");
