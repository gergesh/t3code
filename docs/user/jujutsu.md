# Jujutsu

T3 Code works with [Jujutsu](https://github.com/jj-vcs/jj) (jj) repositories the way it works with
Git: status, the branch picker (bookmarks), commit, push, pull requests, review diffs, checkpoints
and worktree threads all work. Install jj 0.46 or newer on the machine that runs the server.

## What you need

- A **colocated** repository: one with both `.jj` and `.git` at its root (`jj git init --colocate`,
  or `jj git colocation enable` in an existing repository). T3 Code reads and writes Git objects
  directly, so a jj repository whose Git store lives elsewhere is not supported.
- If jj is missing or too old, a colocated repository is used as plain Git. To always use Git for a
  repository, add `.t3code/vcs.json` with `{"vcs":{"kind":"git"}}`.

## Worktree threads

A worktree thread in a jj project gets its own jj workspace, next to where Git worktrees go. The
workspace starts without a bookmark; your first commit or push creates one with the thread's branch
name. Idle workspaces are cleaned up with the same rules as worktrees (Settings → Storage).

To lay out a thread's workspace yourself, add a `worktreeLayout` to `t3.json`, as for Git. The
`create` command may run `jj workspace add "$T3_WORKTREE_PROJECT_PATH"` instead of `git worktree add`;
T3 Code adopts the workspace as the thread's own. The `remove` command should run
`jj workspace forget` for it.

To merge a thread's work from the app, add a project action that runs your merge command in the
thread's workspace. If the command removes the workspace, choose the project folder from the
"Workspace folder missing" notice to keep working in that thread.
