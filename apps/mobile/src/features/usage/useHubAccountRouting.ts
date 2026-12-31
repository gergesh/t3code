import { useMessages } from "gt-react-native";
import { useState } from "react";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { UsageLimitSourceRoutingInput } from "@t3tools/contracts/providerUsageLimits";
import type { collectHubAccountControls } from "@t3tools/shared/usageLimits";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatEnvironmentQueryError } from "../../state/query";

export function useHubAccountRouting(target: ReturnType<typeof collectHubAccountControls>[number]) {
  const m = useMessages();
  const canManage = useEnvironmentScope(target.environmentId, AuthProvidersManageScope);
  const execute = useAtomCommand(serverEnvironment.setHubAccountRouting, { reportFailure: false });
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
