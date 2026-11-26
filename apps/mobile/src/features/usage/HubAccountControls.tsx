import type { collectHubAccountControls } from "@t3tools/shared/usageLimits";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ResetCredits } from "./UsageLimitsSection";
import { useHubAccountRouting } from "./useHubAccountRouting";

type Target = ReturnType<typeof collectHubAccountControls>[number];
function RoutingForm({ target }: { readonly target: Target }) {
  const state = useHubAccountRouting(target);
  const gt = useGT();
  const routing = target.account.routing;
  const [weight, setWeight] = useState(String(routing?.weight ?? 1));
  const [priority, setPriority] = useState(String(routing?.priority ?? 0));
  const valid =
    /^\d+$/.test(weight) &&
    Number(weight) <= 1_000_000 &&
    /^-?\d+$/.test(priority) &&
    Math.abs(Number(priority)) <= 1_000_000;
  return (
    <View className="gap-3">
      <Text className="text-xs text-foreground-muted">
        <T>Weight</T>
      </Text>
      <AppTextInput
        accessibilityLabel={gt("Weight")}
        keyboardType="number-pad"
        value={weight}
        onChangeText={setWeight}
        editable={!state.busy && state.canManage}
      />
      <Text className="text-xs text-foreground-muted">
        <T>Priority</T>
      </Text>
      <AppTextInput
        accessibilityLabel={gt("Priority")}
        keyboardType="numbers-and-punctuation"
        value={priority}
        onChangeText={setPriority}
        editable={!state.busy && state.canManage}
      />
      <View className="flex-row flex-wrap gap-2">
        <Button
          label={gt("Save")}
          disabled={!valid || state.busy || !state.canManage}
          onPress={() => void state.save({ weight: Number(weight), priority: Number(priority) })}
        />
        <Button
          label={gt("Automatic")}
          disabled={state.busy || !state.canManage || !routing?.manual}
          onPress={() => void state.save(null)}
        />
      </View>
      <Text className="text-xs text-foreground-muted">
        {routing?.manual ? <T>Manual override</T> : <T>Automatic</T>}
      </Text>
      {state.error ? (
        <Text accessibilityRole="alert" className="text-xs text-danger">
          {state.error}
        </Text>
      ) : null}
    </View>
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
  const [revealed, setRevealed] = useState(false);
  const { account, environmentId, sourceId } = target;
  return (
    <View className="gap-3 rounded-xl border border-border-subtle p-4">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={revealed ? gt("Hide account email") : gt("Reveal account email")}
        className="min-h-11 justify-center"
        onPress={() => setRevealed(!revealed)}
      >
        <Text className="text-sm text-foreground">
          {revealed ? (account.email ?? account.id) : "••••••@••••••"}
        </Text>
      </Pressable>
      <Text className="text-xs text-foreground-muted">{target.sourceLabel}</Text>
      {account.routing ? (
        <>
          <RoutingForm key={JSON.stringify(account.routing)} target={target} />
          <Text className="text-xs text-foreground-muted">
            <T>
              Zero weight excludes an account. Higher priorities are selected first; weights share
              traffic within the same priority. Manual overrides stay until you choose Automatic.
            </T>
          </Text>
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
        <Text className="text-xs text-foreground-muted">
          <T>No usage resets available.</T>
        </Text>
      )}
    </View>
  );
}
