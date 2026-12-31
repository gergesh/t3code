import type { collectHubAccountsNeedingSignIn } from "@t3tools/shared/usageLimits";
import { T, useGT } from "gt-react";
import { useId } from "react";
import { ensureLocalApi } from "../../localApi";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { useHubAccountAuth, type useHubAccountAuthFlow } from "./useHubAccountAuth";

type Account = ReturnType<typeof collectHubAccountsNeedingSignIn>[number];

export function HubAccountReauth({ account }: { readonly account: Account }) {
  return <HubAccountReauthView account={account} auth={useHubAccountAuth(account)} />;
}

export function HubAccountReauthView({
  account,
  auth,
}: {
  readonly account: Account;
  readonly auth: ReturnType<typeof useHubAccountAuthFlow>;
}) {
  const gt = useGT();
  const authorizationUrl = auth.state?.authorizationUrl;
  const inputId = useId();
  return (
    <section className="flex flex-col gap-3 rounded-xl border p-4" aria-label={gt`Account sign-in`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-sm font-medium">
            <T>Needs sign-in</T>
          </h2>
          <RedactedSensitiveText
            value={account.label}
            ariaLabel={gt`Toggle account email visibility`}
            revealTooltip={gt`Click to reveal email`}
            hideTooltip={gt`Click to hide email`}
            className="w-fit"
          />
          <p className="text-xs text-muted-foreground">{account.sourceLabel}</p>
        </div>
        {account.canReauthenticate && auth.state === null && !auth.error ? (
          <Button
            size="sm"
            disabled={auth.busy || !auth.canManage}
            onClick={() => void auth.start()}
          >
            <T>Sign in</T>
          </Button>
        ) : null}
      </div>
      {!account.canReauthenticate ? (
        <p className="text-xs text-muted-foreground">
          <T>Update the hub to reauthenticate accounts here.</T>
        </p>
      ) : null}
      {auth.state?.status === "waiting" ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">
            <T>Sign in with the same account.</T>
          </p>
          {auth.state.userCode ? (
            <code className="text-sm select-all">{auth.state.userCode}</code>
          ) : null}
          {authorizationUrl ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!auth.canManage || auth.busy}
              onClick={() => void ensureLocalApi().shell.openExternal(authorizationUrl)}
            >
              <T>Open sign-in page</T>
            </Button>
          ) : null}
          {auth.state.needsCallback ? (
            <>
              <p className="text-xs text-muted-foreground">
                <T>Paste the final callback URL, even if the page does not load.</T>
              </p>
              <label htmlFor={inputId} className="text-xs font-medium">
                <T>Callback URL</T>
              </label>
              <Input
                id={inputId}
                type="password"
                autoComplete="off"
                value={auth.callbackUrl}
                onChange={(event) => auth.setCallbackUrl(event.target.value)}
                disabled={auth.busy || !auth.canManage}
              />
              <Button
                size="sm"
                disabled={auth.busy || !auth.canManage || !auth.callbackUrl.trim()}
                onClick={() => void auth.complete()}
              >
                <T>Finish sign-in</T>
              </Button>
            </>
          ) : null}
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={auth.busy || !auth.canManage}
              onClick={() => void auth.check()}
            >
              <T>Check sign-in</T>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={auth.busy || !auth.canManage}
              onClick={() => void auth.cancel()}
            >
              <T>Cancel</T>
            </Button>
          </div>
        </div>
      ) : null}
      {auth.state?.status === "success" ? (
        <p role="status" className="text-sm">
          <T>Signed in</T>
        </p>
      ) : null}
      {auth.error ? (
        <div role="alert" className="space-y-2 text-sm text-destructive">
          <p>{auth.error}</p>
          <Button
            size="sm"
            variant="outline"
            disabled={auth.busy || !auth.canManage}
            onClick={() => void auth.start()}
          >
            <T>Start again</T>
          </Button>
        </div>
      ) : null}
      {auth.busy ? (
        <p role="status" className="text-xs text-muted-foreground">
          <T>Signing in…</T>
        </p>
      ) : null}
    </section>
  );
}
