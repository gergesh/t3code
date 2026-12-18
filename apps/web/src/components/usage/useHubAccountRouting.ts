import { useMessages } from "gt-react";
import { useState } from "react";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageLimitSourceRoutingInput } from "@t3tools/contracts/providerUsageLimits";
import type { collectHubAccountControls } from "@t3tools/shared/usageLimits";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatEnvironmentQueryError } from "../../state/query";

type Target = ReturnType<typeof collectHubAccountControls>[number];

export type HubAccountRoutingExecute = (value: {
  readonly environmentId: EnvironmentId;
  readonly input: UsageLimitSourceRoutingInput;
}) => Promise<AtomCommandResult<unknown, unknown>>;

export function useHubAccountRouting(target: Target) {
  const canManage = useEnvironmentScope(target.environmentId, AuthProvidersManageScope);
  const execute = useAtomCommand(serverEnvironment.setHubAccountRouting, { reportFailure: false });
  return useHubAccountRoutingFlow(target, canManage, execute);
}

/** Saves one hub account's routing, given the command that talks to its environment. */
export function useHubAccountRoutingFlow(
  target: Target,
  canManage: boolean,
  execute: HubAccountRoutingExecute,
) {
  const m = useMessages();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (routing: UsageLimitSourceRoutingInput["routing"]) => {
    if (!canManage || busy) return;
    setBusy(true);
    setError(null);
    const result = await execute({
      environmentId: target.environmentId,
      input: {
        sourceId: target.sourceId,
        accountId: target.account.id,
        routing,
      },
    });
    setBusy(false);
    if (result._tag === "Failure") setError(formatEnvironmentQueryError(result.cause, m));
  };
  return { canManage, busy, error, save };
}
