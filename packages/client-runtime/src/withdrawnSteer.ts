/**
 * A steer the agent has not read can be taken back from the provider. Cancelling drops it. Editing
 * puts it in the thread's queue, where the queued-message edit opens it; when that edit ends, the
 * message steers the turn again.
 */
import type { EnvironmentId, MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2WithdrawSteerInput,
  OrchestrationV2WithdrawSteerResult,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { PromoteQueuedRunInput } from "./operations/commands.ts";
import type { ThreadStructure } from "./state/models.ts";
import { type AtomCommand, runAtomCommand } from "./state/runtime.ts";
import { deriveThreadQueueWorkflowState } from "./state/threadWorkflows.ts";

interface EnvironmentInput<A> {
  readonly environmentId: EnvironmentId;
  readonly input: A;
}

/** The withdrawal's result can arrive before the thread update that holds its queued run. */
const QUEUED_RUN_WAIT = "10 seconds";

export function makeSteerWithdrawal<E1, A2, E2>(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly withdraw: AtomCommand<
    EnvironmentInput<OrchestrationV2WithdrawSteerInput>,
    OrchestrationV2WithdrawSteerResult,
    E1
  >;
  readonly promote: AtomCommand<EnvironmentInput<PromoteQueuedRunInput>, A2, E2>;
  readonly threadAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<{ readonly projection: ThreadStructure } | null>;
}) {
  const { registry } = options;

  const withdraw = (
    ref: ScopedThreadRef,
    messageId: MessageId,
    outcome: OrchestrationV2WithdrawSteerInput["outcome"],
  ) =>
    runAtomCommand(
      registry,
      options.withdraw,
      { environmentId: ref.environmentId, input: { threadId: ref.threadId, messageId, outcome } },
      { reportFailure: false },
    );

  const awaitQueued = (ref: ScopedThreadRef, runId: RunId) =>
    Effect.callback<ThreadStructure | null>((resume) => {
      const check = (thread: { readonly projection: ThreadStructure } | null) => {
        const run = thread?.projection.runs.find((candidate) => candidate.id === runId);
        // The turn can end meanwhile, which starts the message before it could be edited.
        if (run !== undefined) {
          resume(Effect.succeed(run.status === "queued" ? thread!.projection : null));
        }
      };
      const atom = options.threadAtom(ref);
      const unsubscribe = registry.subscribe(atom, check);
      check(registry.get(atom));
      return Effect.sync(unsubscribe);
    }).pipe(Effect.timeoutOption(QUEUED_RUN_WAIT), Effect.map(Option.getOrNull), Effect.runPromise);

  return {
    cancel: (ref: ScopedThreadRef, messageId: MessageId) => withdraw(ref, messageId, "cancel"),
    /** Queues the steer for editing. `projection` is null when its run is no longer editable. */
    queue: async (ref: ScopedThreadRef, messageId: MessageId) => {
      const result = await withdraw(ref, messageId, "queue");
      if (result._tag === "Failure") return result;
      const { runId } = result.value;
      return { _tag: "Queued" as const, runId, projection: await awaitQueued(ref, runId) };
    },
    /** Sends a withdrawn steer back into the turn. Where it can't, it stays queued and runs next. */
    steerAgain: async (ref: ScopedThreadRef, runId: RunId) => {
      const projection = registry.get(options.threadAtom(ref))?.projection;
      if (projection === undefined) return;
      const { activeRun, canPromoteToSteer } = deriveThreadQueueWorkflowState(projection);
      if (activeRun === null || !canPromoteToSteer) return;
      await runAtomCommand(
        registry,
        options.promote,
        {
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId, queuedRunId: runId, targetRunId: activeRun.id },
        },
        { reportFailure: false },
      );
    },
  };
}
