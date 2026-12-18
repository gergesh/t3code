import { useMessages } from "gt-react";
import { useState } from "react";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  UsageLimitSourceAuthInput,
  UsageLimitSourceAuthState,
} from "@t3tools/contracts/providerUsageLimits";
import { formatEnvironmentQueryError } from "../../state/query";
import type { collectHubAccountsNeedingSignIn } from "@t3tools/shared/usageLimits";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

type Target = ReturnType<typeof collectHubAccountsNeedingSignIn>[number];

export type HubAccountAuthExecute = (value: {
  readonly environmentId: EnvironmentId;
  readonly input: UsageLimitSourceAuthInput;
}) => Promise<AtomCommandResult<UsageLimitSourceAuthState, unknown>>;

export function useHubAccountAuth(target: Target) {
  const canManage = useEnvironmentScope(target.environmentId, AuthProvidersManageScope);
  const execute = useAtomCommand(serverEnvironment.reauthenticateHubAccount, {
    reportFailure: false,
  });
  return useHubAccountAuthFlow(target, canManage, execute);
}

/** The sign-in flow for one hub account, given the command that talks to its environment. */
export function useHubAccountAuthFlow(
  target: Target,
  canManage: boolean,
  execute: HubAccountAuthExecute,
) {
  const m = useMessages();
  const [state, setState] = useState<UsageLimitSourceAuthState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const run = async (input: UsageLimitSourceAuthInput) => {
    setBusy(true);
    setError(null);
    const result = await execute({ environmentId: target.environmentId, input });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    setState(result.value.status === "cancelled" ? null : result.value);
    if (result.value.status !== "waiting") setCallbackUrl("");
  };
  const account = { sourceId: target.sourceId, accountId: target.accountId };
  const start = () => {
    setCallbackUrl("");
    return run({ ...account, action: "start" });
  };
  const check = () =>
    state ? run({ ...account, action: "check", requestId: state.requestId }) : Promise.resolve();
  const complete = () =>
    state
      ? run({ ...account, action: "complete", requestId: state.requestId, callbackUrl })
      : Promise.resolve();
  const cancel = () =>
    state ? run({ ...account, action: "cancel", requestId: state.requestId }) : Promise.resolve();
  return {
    state,
    canManage,
    busy,
    error,
    callbackUrl,
    setCallbackUrl,
    start,
    check,
    complete,
    cancel,
  };
}
