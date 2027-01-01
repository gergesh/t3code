# Jujutsu

T3 Code works with [Jujutsu](https://github.com/jj-vcs/jj) (jj) repositories the way it works with
Git: status, the branch picker (bookmarks), commit, push, pull requests, review diffs, checkpoints
and worktree threads all work. Install jj 0.46 or newer on the machine that runs the server.

## What you need

- A jj repository backed by Git, which is what `jj git init` and `jj git clone` make. It can be
  colocated (with a `.git` folder next to `.jj`) or not.
- If jj is missing or too old, a colocated repository is used as plain Git. To always use Git for a
  colocated repository, add `.t3code/vcs.json` with `{"vcs":{"kind":"git"}}`.

## Worktree threads

A worktree thread in a jj project gets its own jj workspace, next to where Git worktrees go. The
workspace starts without a bookmark; your first commit or push creates one with the thread's branch
name. Idle workspaces are cleaned up with the same rules as worktrees (Settings → Storage).

### Virtual workspaces (beta, Linux)

With **Settings → Labs → Virtual Jujutsu workspaces** on, a new worktree thread opens a mounted
folder instead of a copy of the project. Files load when something reads them, so a workspace opens
quickly and takes little space however large the project is. Agents, editors, builds and `jj` use it
like any folder, and everything written there is recorded in the repository as it happens.

Ignored files, such as `.env`, build output and `node_modules`, are not recorded. They take up real
space in T3 Code's data folder and are deleted with the workspace. Package managers can't link files
from their cache into a virtual workspace, so an install writes a full copy of the dependencies. For
Bun on btrfs, T3 Code makes that copy share the cache's disk space shortly afterwards, if
`jjfsd-share` is installed too.

Workspaces stay mounted while T3 Code restarts, and are mounted again after a reboot or a crash.
Deleting the thread's worktree, or idle cleanup, unmounts the folder; committed work stays in the
repository.

It needs three programs on the server's `PATH`: `jj-daemon` and `jjfsd` from the
[jj-vfs](https://github.com/jj-vcs/jj-vfs) project, and the `jj` built together with them, ahead of any
other `jj`. Outside a virtual workspace that `jj` works as the regular one. If something is missing,
the thread gets a regular workspace. Turning the setting off leaves existing virtual workspaces
working. As in other thread workspaces, `git` commands don't work there; use `jj`.

To lay out a thread's workspace yourself, add a `worktreeLayout` to `t3.json`, as for Git. The
`create` command may run `jj workspace add "$T3_WORKTREE_PROJECT_PATH"` instead of `git worktree add`;
T3 Code adopts the workspace as the thread's own. The `remove` command should run
`jj workspace forget` for it.

To merge a thread's work from the app, add a project action that runs your merge command in the
thread's workspace. If the command removes the workspace, choose the project folder from the
"Workspace folder missing" notice to keep working in that thread.
