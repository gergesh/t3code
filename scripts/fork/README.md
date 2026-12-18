# Fork tools

Keeps a fork's feature branches on top of upstream `main` and rebuilds the integration branch that runs daily. Everything here only adds files, so it never conflicts with upstream.

```
node scripts/fork/fork.ts status
node scripts/fork/fork.ts sync        # rebase every manifest branch onto upstream/main
node scripts/fork/fork.ts integrate   # rebuild the integration branch from them
```

Node 22.18+ runs the `.ts` files directly. There are no dependencies, so it works on a fresh checkout before `pnpm install`.

The tool copies itself to `<git-common-dir>/fork-tools/bin` and runs from there, because a rebase or merge checks out branches that do not contain `scripts/fork`. The `--continue` hints it prints point at that copy. State (`sync-state.json`, `integrate-state.json`, logs, agent prompts) lives next to it, inside `.git`.

## The manifest

[`manifest.json`](./manifest.json) is the one file to edit.

| Field                                                             | Meaning                                                                                                                                                                                      |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `branches`                                                        | Fork branches in merge order. `parent` stacks one on another listed earlier (`sync` rebases the parent first, then the child onto it). `enabled: false` keeps an entry documented but inert. |
| `branches[].carries`                                              | Upstream PR numbers a branch carries as commits (`Upstream-PR:` trailer). `integrate` reports when one has merged, so you can drop the commit.                                               |
| `pullRequests`                                                    | Upstream PRs merged into the integration branch at their current head (`git fetch upstream pull/N/head`), after the branches. Merged or closed PRs are skipped and reported.                 |
| `integrationBranch`                                               | Default target of `integrate`.                                                                                                                                                               |
| `installCommand`, `formatCommand`, `checkCommand`, `testCommands` | What `integrate` runs after merging. Defaults: `pnpm install --no-frozen-lockfile`, `pnpm run fmt`, `pnpm run check`, no tests.                                                              |

Code that only the integration needs (glue between two branches) belongs in a branch: create `yoav/integration-fixes` off upstream main, enable its manifest entry and keep it last. Never leave hand-written code only in the merge; the next rebuild drops it.

## sync

`sync` fetches `upstream` and `origin`, then for each enabled branch runs `git rebase --onto <new base> <old base> <branch> --update-refs` (plus `--rebase-merges` when the branch contains merges). Rerere is on. The old base is the merge base with upstream, or for a stacked branch the parent's tip from before this run, so already-rebased parents are not replayed.

- Translation catalogs (`apps/*/src/i18n/translations/*.json`) merge by key through a git merge driver the tool installs (`merge.forkjson`, `.git/info/attributes`; no tracked file changes). Only a key changed differently on both sides conflicts.
- A `pnpm-lock.yaml` conflict takes upstream's file and regenerates it with `pnpm install --lockfile-only`.
- Branches already contained in upstream, missing locally, or checked out in another worktree are reported and skipped; their children are blocked.
- Any other conflict stops the run and prints the branch, the commit being applied and the files. Resolve, `git add`, then `sync --continue`. `sync --abort` gives the run up (branches finished earlier stay rebased). `--dry-run` prints the plan, `--only a,b` limits the run.

It never pushes. At the end it prints one `git push --force-with-lease=<ref>:<sha> origin <branch>` per rebased branch for you to run.

## integrate

`integrate` builds the target from `upstream/main`:

1. Plans: every enabled branch that exists and has commits beyond upstream, then every enabled PR whose `gh pr view` state is open. Merged and closed PRs are listed as skipped; a PR whose state cannot be read is merged anyway with a warning.
2. Creates the target with `git switch -C` (it refuses an existing target without `--reset`; the old tip is kept under `refs/fork-backup/<target>/`), then merges each step with `--no-ff`. The merge driver and lockfile handling above apply.
3. Runs the install command if any package file changed or the lockfile conflicted, commits the refreshed lockfile, runs the format command (committing changes), `check`, and `--test "<cmd>"` commands. Output goes to a log under `.git/fork-tools/`; failures print the log tail.
4. Prints a summary (merged, skipped and why, verification results, the push command) and saves it next to the logs.

A conflict stops the run with the merge in progress. Resolve it, `git add`, then `integrate --continue` (it commits the merge if you did not; steps already merged are skipped). `--abort` restores the previous target. `--agent` also writes a ready-to-paste prompt for a coding agent under `.git/fork-tools/prompts/`.

Useful flags: `--branch <name>`, `--reset`, `--skip-pr 123,456`, `--no-install`, `--no-format`, `--no-check`, `--no-fetch`.

## Safety

- Nothing is pushed, and `origin/*` and `upstream/*` refs are never written. The tool prints the push commands instead.
- Both commands refuse to start on a dirty worktree or during another merge or rebase.
- Rebases only move the branches in the manifest (and, through `--update-refs`, branches pointing into the rebased range).
- A single run state exists per clone; a second `sync` or `integrate` while one is unfinished is refused.
