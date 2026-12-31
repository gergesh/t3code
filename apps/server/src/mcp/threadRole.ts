import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as AgentRoles from "../project/AgentRoles.ts";
import * as ProjectService from "../project/ProjectService.ts";

// A role file edit or a removed tag reaches a running session's tools within this long.
const ROLE_CACHE_MILLIS = 10_000;
const ROLE_CACHE_CAPACITY = 256;

/**
 * The role a thread acts as, read per MCP request. Only threads that have one are remembered,
 * so a tag added just after a thread starts applies to its very next request.
 */
export const makeThreadRoleLookup = Effect.gen(function* () {
  const agentRoles = yield* AgentRoles.AgentRoles;
  const threads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  const remembered = new Map<
    ThreadId,
    { readonly role: AgentRoles.AgentRole; readonly at: number }
  >();

  // Untraced: it runs inside `McpHttpServer.authenticateRequest`, which owns the span.
  return Effect.fnUntraced(
    function* (threadId: ThreadId) {
      if (Option.isNone(threads)) return undefined;
      const now = yield* Clock.currentTimeMillis;
      const known = remembered.get(threadId);
      if (known !== undefined && now - known.at < ROLE_CACHE_MILLIS) return known.role;
      const shell = yield* threads.value.getThreadShell(threadId);
      const name = AgentRoles.roleNameFromTags(shell?.tags);
      if (shell === null || name === undefined) {
        remembered.delete(threadId);
        return undefined;
      }
      const cwd =
        shell.worktreePath ??
        (Option.isNone(projects)
          ? undefined
          : Option.getOrUndefined(yield* projects.value.getById(shell.projectId))?.workspaceRoot);
      const role = cwd === undefined ? undefined : yield* agentRoles.get(cwd, name);
      if (role === undefined) return undefined;
      remembered.delete(threadId);
      remembered.set(threadId, { role, at: now });
      for (const oldest of remembered.keys()) {
        if (remembered.size <= ROLE_CACHE_CAPACITY) break;
        remembered.delete(oldest);
      }
      return role;
    },
    Effect.catch(() => Effect.undefined),
  );
});

/**
 * Makes a thread this machine just created act as a role. A failure leaves the thread without
 * the role's tool limits, so it is logged, but it never fails the launch that already happened.
 */
export const tagThreadWithRole = (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  threadId: ThreadId,
  roleName: string,
) =>
  threads
    .dispatch({
      type: "thread.tag.set",
      commandId: CommandId.make(`agent-role:${threadId}`),
      threadId,
      tag: AgentRoles.roleTag(roleName),
      tagged: true,
    })
    .pipe(
      Effect.asVoid,
      Effect.catch((cause) =>
        Effect.logWarning("Could not tag a thread with its role.", { threadId, roleName, cause }),
      ),
    );
