import type { collectHubAccountControls } from "@t3tools/shared/usageLimits";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { ResetCredits } from "./UsageLimits";
import { useHubAccountRouting, type useHubAccountRoutingFlow } from "./useHubAccountRouting";

type Target = ReturnType<typeof collectHubAccountControls>[number];

function RoutingForm({ target }: { readonly target: Target }) {
  return <HubAccountRoutingForm target={target} state={useHubAccountRouting(target)} />;
}

export function HubAccountRoutingForm({
  target,
  state,
}: {
  readonly target: Target;
  readonly state: ReturnType<typeof useHubAccountRoutingFlow>;
}) {
  const routing = target.account.routing;
  const [weight, setWeight] = useState(String(routing?.weight ?? 1));
  const [priority, setPriority] = useState(String(routing?.priority ?? 0));
  const id = useId();
  const valid =
    /^\d+$/.test(weight) &&
    Number(weight) <= 1_000_000 &&
    /^-?\d+$/.test(priority) &&
    Math.abs(Number(priority)) <= 1_000_000;
  return (
    <form
      className="flex flex-wrap items-end gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) void state.save({ weight: Number(weight), priority: Number(priority) });
      }}
    >
      <label htmlFor={`${id}-weight`} className="flex flex-col gap-1 text-xs">
        <T>Weight</T>
        <Input
          id={`${id}-weight`}
          type="number"
          min={0}
          max={1000000}
          step={1}
          value={weight}
          onChange={(e) => setWeight(e.target.value)}
          disabled={state.busy || !state.canManage}
        />
      </label>
      <label htmlFor={`${id}-priority`} className="flex flex-col gap-1 text-xs">
        <T>Priority</T>
        <Input
          id={`${id}-priority`}
          type="number"
          min={-1000000}
          max={1000000}
          step={1}
          value={priority}
          onChange={(e) => setPriority(e.target.value)}
          disabled={state.busy || !state.canManage}
        />
      </label>
      <Button type="submit" size="sm" disabled={!valid || state.busy || !state.canManage}>
        <T>Save</T>
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={state.busy || !state.canManage || !routing?.manual}
        onClick={() => void state.save(null)}
      >
        <T>Automatic</T>
      </Button>
      <span className="text-xs text-muted-foreground">
        {routing?.manual ? <T>Manual override</T> : <T>Automatic</T>}
      </span>
      {state.error ? (
        <p role="alert" className="w-full text-xs text-destructive">
          {state.error}
        </p>
      ) : null}
    </form>
  );
}

export function HubAccountControls({
  target,
  now,
}: {
  readonly target: Target;
  readonly now: number;
}) {
  const gt = useGT();
  const { account, environmentId, sourceId } = target;
  return (
    <section
      className="flex flex-col gap-3 rounded-xl border p-4"
      aria-label={gt`Hub account controls`}
    >
      <div className="space-y-1">
        <RedactedSensitiveText
          value={account.email ?? account.id}
          ariaLabel={gt`Toggle account email visibility`}
          revealTooltip={gt`Click to reveal email`}
          hideTooltip={gt`Click to hide email`}
          className="w-fit"
        />
        <p className="text-xs text-muted-foreground">{target.sourceLabel}</p>
      </div>
      {account.routing ? (
        <>
          <RoutingForm key={JSON.stringify(account.routing)} target={target} />
          <p className="text-xs text-muted-foreground">
            <T>
              Zero weight excludes an account. Higher priorities are selected first; weights share
              traffic within the same priority. Manual overrides stay until you choose Automatic.
            </T>
          </p>
        </>
      ) : null}
      {account.usageLimits.resetCredits?.nextCreditId ? (
        <ResetCredits
          environmentId={environmentId}
          input={{
            sourceId,
            accountId: account.id,
            creditId: account.usageLimits.resetCredits.nextCreditId,
          }}
          credits={account.usageLimits.resetCredits}
          now={now}
        />
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>No usage resets available.</T>
        </p>
      )}
    </section>
  );
}
