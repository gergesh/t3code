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
- `tools` lists the only T3 Code tools the agent sees, by name or with a trailing `*`, such as
  `t3_thread_*`. It works on every provider. Leave it out to keep every tool.

Fields T3 Code doesn't know are ignored, so the same file can also carry another tool's settings.

## Start work in a role

A role is chosen when the work starts, by an agent:

- `delegate_task` takes a `role`. The child starts in that role and reports back to the thread that
  asked.
- `t3_thread_launch` takes a `role` and a `message`. The new thread starts in that role.
- `orchestrator_capabilities` lists the roles the calling thread may use.

The brief goes at the top of the first message, so it shows in the thread's first prompt. A role
that is not in the caller's `allow` list is refused.

A thread in a role carries a `role:<name>` tag. Remove the tag and the thread's tools come back;
the brief it already received stays in its conversation. Edits to the role file reach a running
thread's `tools` within a few seconds, but not its brief.
