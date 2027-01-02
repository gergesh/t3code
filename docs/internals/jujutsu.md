# Jujutsu

## jj plugs in by decorating upstream services

jj support lives in new files (`apps/server/src/jj/**`, `apps/server/src/vcs/Jj*.ts`) and reaches
the rest of the server through [`JjLayers.ts`](../../apps/server/src/jj/JjLayers.ts): each layer there
requires an upstream service and provides the same tag, answering jj repositories itself and
delegating everything else unchanged. `server.ts` wraps the upstream layers with them
(`VcsDriverRegistry`, `GitWorkflowService`, `CheckpointStore`, `ReviewService`, `KnownWorkspaces`,
`SourceControlRepositoryService`, `GitManager`, `RepositoryIdentityResolver`). This keeps the fork's footprint in upstream files to a few lines,
so do not route by VCS kind inside upstream services or handlers; add a decorator method instead.

A service built outside `server.ts` (CLI layers, `ws.ts`'s discovery registry, tests) is plain
upstream and Git-only. That is deliberate.

## Detection stops at the nearest marker

[`findVcsMarkerRoot`](../../apps/server/src/vcs/JjRepo.ts) walks up and stops at the first `.jj` or
`.git`, nearest wins: a `.jj` a few levels up must not hijack a nearer Git checkout. The decorated
registry only considers jj when that marker is `.jj`, so Git repositories pay a few `stat` calls and
no jj process. A `.t3code/vcs.json` pin of `git` keeps a colocated repository on Git; a `jj` pin
selects jj without fallback.

Missing, too-old or broken jj, and jj initialised inside a linked Git worktree, fall back to Git when a
usable Git checkout sits at the same root. Otherwise the repository stays jj and every action fails
with the reason; status reports it as no repository rather than offering actions that would fail.

## `git.abandon-unreachable-commits=false` on every command we run

A colocated repository imports Git refs during jj commands. The default unreachable-commit
abandonment can rewrite local history after an external Git ref moves.
[`JjProcess.ts`](../../apps/server/src/vcs/JjProcess.ts) passes the flag on T3 Code's jj commands so a
later status read does not abandon that history. The user's jj configuration is unchanged.

## jj owns the working copy, Git owns the object store

Every jj commit is a real Git object in the store jj names in `.jj/repo/store/git_target`: `.git` when
colocated, a bare repository inside `.jj` when not. So:

- Snapshot and restore are jj only. Git's `HEAD` is not `@`; `git restore` or `git clean` bypasses
  jj's working-copy state.
- Checkpoint and review diffs use Git plumbing between captured trees.
- Only colocated workspaces mirror bookmarks to Git refs, and thread workspaces are added with
  `--no-colocate` (unless the base has `.gitmodules`). Run `JjProcess.exportBookmarks` before Git
  resolves a bookmark by name.
- Git's `HEAD` never follows a workspace that is not colocated. Read `HEAD_REVSET` through jj instead.
- `gh` and `GitManager` find the repository from their cwd. Run them in `gitDiscoveryRoot`, not the
  project folder; the `GitManager` and `RepositoryIdentityResolver` decorators do this for upstream
  callers.

[`resolveJjRepoPaths`](../../apps/server/src/vcs/JjRepo.ts) follows a secondary workspace's
`.jj/repo` pointer back to the main root so every Git call still has a `--git-dir`. A repository whose
store is missing or not Git is detected as jj and refused.

## Checkpoints are raw refs

A checkpoint pins the commit id of `@` under `refs/t3/` with `git update-ref --create-reflog`. It moves
neither the working-copy change nor a bookmark: bookmarks would appear in ref pickers, `jj commit`
would advance `@` every turn, and operation ids stop resolving after op-log pruning. After a prune jj
has forgotten the object, so restore recovers through a temporary `refs/heads/t3-restore-*` and
`jj git import`, then cleans both up. See [`JjCheckpoints.ts`](../../apps/server/src/vcs/JjCheckpoints.ts).
Restore uses `jj restore`, so change ids, descriptions, bookmarks and other workspaces survive.

## Root is never a revision

jj's synthetic root has an all-zeros id, not a usable Git object. The driver drops root parents and
returns `null` when a revset resolves to root; empty bases use Git's empty tree.

## A thread's bookmark is born on its first commit

`jj workspace add -r <base>` gets no bookmark: an empty bookmark on the base is noise in every log.
Push, commit and workspace removal create it on the work. The workspace name is a digest of the
bookmark name (`workspaceNameForRef`), and [`JjWorkspaceBookmark`](../../apps/server/src/vcs/JjWorkspaceBookmark.ts)
records the name in the colocated Git config until then. Anything that renames, switches or forgets a
T3 workspace has to move or drop the record. Only workspaces with a T3 name use their recorded
bookmark; any other workspace commits and pushes the nearest unambiguous bookmark.

## Change requests go through GitManager unchanged

jj commits and pushes the bookmark itself, then [`JjPullRequestCreate`](../../apps/server/src/jj/JjPullRequestCreate.ts)
runs `GitManager.runStackedAction({ action: "create_pr" })` in a throwaway sparse Git worktree of the
colocated store with the bookmark checked out. That step reads the branch from `HEAD`, which jj never
moves, and reads `AGENTS.md`/`CLAUDE.md` from disk, which is all the sparse checkout holds. Sparse
settings are passed per command so the user's repository config is untouched.

## Worktree layout commands can make jj workspaces

Without a `worktreeLayout` in `t3.json`, a jj project's thread workspaces come from
`GitWorkflowService.createWorktree`, which the decorator sends to `jj workspace add`. A project's own
`worktreeLayout.create` command may make a jj workspace instead of a Git worktree; `TaskFolders`
then calls [`adoptJjWorkspace`](../../apps/server/src/jj/JjAdoption.ts), which gives it the T3 name
and records the thread's branch, so it behaves exactly like one T3 made.

## Virtual workspaces are ordinary workspaces with another root

[`JjVfs.ts`](../../apps/server/src/jj/JjVfs.ts) makes a thread's folder a jj-vfs mount. The rest of the
jj lane does not know: `jj` run in the mount answers every command with the mount as its workspace
root, and [`resolveJjRepoPaths`](../../apps/server/src/vcs/JjRepo.ts) follows the mount to its backing
workspace for the repository. Keep it that way; a check for "is this virtual" outside creation,
removal and path resolution means that something below should be fixed instead.

This depends on the `jj` build that falls back to stock commands in a mount. jj-daemon itself only
answers a dozen of them, so an upstream build without the fallback fails the `jj root` probe in
`create`, and the thread gets a regular workspace.

`jj-daemon` and `jjfsd` are deliberately not children of the server: a server update must not unmount
a folder that a terminal or editor is using. Under systemd each runs in its own scope, because stopping
the service kills whatever is left in its control group. The supervisor finds them again by their socket and mount.
A mount point cannot be renamed, so storage cleanup skips its rename-aside check for virtual workspaces.

### Their dependencies come from a snapshot

[`JjVfsBase.ts`](../../apps/server/src/jj/JjVfsBase.ts) keeps one jjfsd state folder per project with the
main checkout's rebuildable files, as a btrfs subvolume, and snapshots it for each workspace.

- The whole state folder is the subvolume, not its `overlay/`. jjfsd renames files between `staging/`,
  `pins/` and `overlay/data`, which fails with `EXDEV` across subvolumes and then fails every snapshot.
- Each path is checked against the workspace's own start revision. jjfsd commits an overlay file that
  the revision does not ignore, which could be a secret, and sets one aside as `lost-*` where the
  revision tracks something.
- The base never holds precious files. They are copied from the main checkout at creation.
- Some trash never goes from one checkout to another (`mayLeaveCheckout`), here or when a reopened
  worktree gets its files back: `.alchemy`, which says what cloud resources a checkout deployed, and
  any build that holds a secrets file or a generated `wrangler.json`, which names its checkout's
  folders. `node_modules` is exempt: packages ship such files as examples.
- `/home` is usually mounted without `user_subvol_rm_allowed`: an owner may still empty a subvolume and
  `rmdir` it, so removal does not depend on `btrfs subvolume delete`.
- Tracked files still get a new mtime in every mount, so a Cargo `target` from the base rebuilds.

### Settling removes them, reopening mounts them again

[`JjVfsSettle.ts`](../../apps/server/src/jj/JjVfsSettle.ts) saves what no commit holds under
`jj-vfs/settled/<id>`, pins the commit at `refs/t3/settled-workspaces/<id>` and removes the workspace.
The record's `phase` decides what a restart does: `saved` means the workspace is still whole, so the
copies are dropped; `removing` means the copies are the only ones, so the removal is finished and never
mounted again half-removed. Precious files are compared once more after the unmount: the kernel writes
ignored files without jjfsd, so a write in place changes neither the commit nor the overlay's index. Reopening goes through the ordinary recreation of a missing worktree;
`jj edit` runs in the backing workspace before the mount, so the thread gets its own change back.

## Rebuildable ignored files

[`ignoredFiles.ts`](../../apps/server/src/workspace/ignoredFiles.ts) sorts ignored files by the rule
`git check-ignore` names, as the `jw` tool does: inside a `# jw:trash` section is trash, anything else is
precious, and doubt is precious. `# jw:trash-rules <file>` calls all of another ignore file's rules
trash. A jj workspace is asked with a private index made from `@`, because Git's own index does not know
what jj tracks there.

[`settledTrash.ts`](../../apps/server/src/settledTrash.ts) deletes trash on settle and reads `/proc` for
programs that still use the folder, so it does nothing on other systems. A record written before the
delete makes the next turn bring the files back, in the same place as a recreated worktree's setup.

## Idle workspace cleanup

Storage cleanup's sweep hands a thread's jj workspace to
[`sweepJjWorkspace`](../../apps/server/src/jj/JjStorageSweep.ts) at the point it would inspect a Git
worktree, with its own policy and bookkeeping. A tree-empty working-copy change is disposable only
when its description is empty. Removal re-inspects under the workspace lease, verifies the disk
against a private Git index before forgetting the workspace, and restores tracked edits rather than
losing them; see [`JjStorageCleanup.ts`](../../apps/server/src/jj/JjStorageCleanup.ts).
