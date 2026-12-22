# Agent roles

A role gives a thread a standing brief, such as "you are the engineer: build, then ask the reviewer".
Roles live in your repository, so everyone who opens the project gets the same team.

## Define roles

Add one markdown file per role in `.agents/roles/` at the project root. The file name is the role's
name: `.agents/roles/engineer.md` is `@engineer`. Names use lowercase letters, digits, `-`, and `_`.

```markdown
---
title: Engineer
description: Builds features and fixes bugs
provider: codex
model: gpt-6.2-sol
runtime_mode: auto-accept-edits
allow: [reviewer, qa]
skills: [adapt-app, test-app]
tools: [delegate_task, task_status, orchestrator_capabilities, t3_thread_*]
---

You build the app. Before you reply "done", ask @reviewer for a review and @qa to test it.
```

Every frontmatter field is optional:

- `title` and `description` help agents choose a role.
- `provider` (a provider instance or driver, such as `codex` or `claudeAgent`) and `model` are the
  defaults a new thread or task in the role starts with.
- `runtime_mode` is the permission mode a thread or task in the role starts with. It never goes
  above the mode of the thread that starts it.
- `allow` lists the roles this role may hand work to. Leave it out to allow every role. Use `[]` to
  allow none.
- `skills` lists the only project and personal skills the agent sees, which keeps its context
  small. Leave it out to keep every skill. Use `[]` to keep none. A skill you turned off in settings
  or on the thread stays off even when the role lists it. Skills built into the agent, such as
  Claude Code's `code-review`, stay. With Claude, the listed skills keep their descriptions even
  where the project's `.claude/settings.json` shows them by name only, and subagents the agent
  starts with its own `Agent` tool see the same skills. A listed skill the project doesn't have
  shows as a warning in the role picker.
- `tools` lists the only T3 Code tools the agent sees, by name or with a trailing `*`, such as
  `t3_thread_*`. It works on every provider. Leave it out to keep every tool.

Fields T3 Code doesn't know are ignored, so the same file can also carry another tool's settings.

## Start work in a role

A role is chosen when the work starts. In a new thread, pick it with the **Role** control under the
composer, next to the permissions. Picking a role also selects its model and permission mode, which
you can still change before you send. A role file with a mistake is listed there with the reason.

An agent chooses one with these tools:

- `delegate_task` takes a `role`. The child starts in that role and reports back to the thread that
  asked.
- `t3_thread_launch` takes a `role` and a `message`. The new thread starts in that role.
- `orchestrator_capabilities` lists the roles the calling thread may use.

The brief goes at the top of the first message, so it shows in the thread's first prompt. A role
that is not in the caller's `allow` list is refused.

A thread in a role carries a `role:<name>` tag from the moment it is created, so its first session
already has the role's limits. Remove the tag and the thread's tools come back; the brief it
already received stays in its conversation.

Only the thread's first message carries the brief. Editing the role file later never sends the
brief again: start a new thread to give an agent the new brief. Edits to `tools` reach a running
thread within a few seconds. Edits to `skills` reach it when its provider session next starts.
