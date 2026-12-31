// oxlint-disable effecttsgo/node-builtin-import -- Fork maintenance CLI.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { forkDir, repoRoot, stateDir, timestamp } from "./lib.ts";

export interface ConflictContext {
  readonly operation: "sync" | "integrate";
  /** What git was doing, for example a rebase of a branch onto upstream main. */
  readonly what: string;
  readonly files: readonly string[];
  readonly details: readonly string[];
  readonly continueCommand: string;
  readonly abortCommand: string;
}

/** Ready-to-paste prompt for a coding agent that resolves one conflict and resumes the tool. */
export const writeAgentPrompt = (context: ConflictContext) => {
  const dir = NodePath.join(stateDir(), "prompts");
  NodeFS.mkdirSync(dir, { recursive: true });
  const file = NodePath.join(dir, `${timestamp()}-${context.operation}.md`);
  const body = `# Resolve a ${context.operation} conflict in the fork

You are working in the git worktree \`${repoRoot()}\`. The fork maintenance tool (${forkDir()}) stopped because git hit a conflict that needs judgment.

## What stopped

${context.what}

Conflicted files:
${context.files.map((entry) => `- ${entry}`).join("\n")}

${context.details.join("\n")}

## What to do

1. Read AGENTS.md. Run \`git status\` and \`git diff\` to see the conflict hunks. Read both sides' commits (\`git log -p\` for the commit being applied, and for the upstream commits touching the same lines) so the result keeps the intent of both: the fork's feature, and whatever upstream changed underneath it.
2. Resolve every conflicted file. Translation catalogs (\`apps/*/src/i18n/translations/*.json\`) merge by key: keep every key from both sides. Do not leave conflict markers.
3. Make the change inside the commit being applied. If reconciling needs new code that no branch owns, it belongs in a branch (add it to the branch being processed, or create \`yoav/integration-fixes\` and list it last in scripts/fork/manifest.json). Never leave hand-written code only in a merge commit: the next run rebuilds it and the code is lost.
4. \`git add\` the resolved files. Do not commit with \`--no-verify\`-style shortcuts and do not abort.
5. Resume: \`${context.continueCommand}\`
   If the tool reports another conflict, repeat. If you must give up: \`${context.abortCommand}\`.

Never push, and never touch origin/* or upstream/* refs. Report which files you resolved and any behavior you had to choose between.
`;
  NodeFS.writeFileSync(file, body);
  return file;
};
