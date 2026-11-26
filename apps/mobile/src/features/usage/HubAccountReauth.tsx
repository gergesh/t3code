import type { collectHubAccountsNeedingSignIn } from "@t3tools/shared/usageLimits";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useHubAccountAuth } from "./useHubAccountAuth";

export function HubAccountReauth({
  account,
}: {
  readonly account: ReturnType<typeof collectHubAccountsNeedingSignIn>[number];
}) {
  const auth = useHubAccountAuth(account);
  const gt = useGT();
  const authorizationUrl = auth.state?.authorizationUrl;
  const [revealed, setRevealed] = useState(false);
  return (
    <View className="gap-3 rounded-xl border border-border-subtle p-4">
      <Text className="text-base font-t3-medium text-foreground">
        <T>Needs sign-in</T>
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={revealed ? gt("Hide account email") : gt("Reveal account email")}
        className="min-h-11 justify-center"
        onPress={() => setRevealed(!revealed)}
      >
        <Text className="text-sm text-foreground">
          {revealed ? account.label : "••••••@••••••"}
        </Text>
      </Pressable>
      <Text className="text-xs text-foreground-muted">{account.sourceLabel}</Text>
      {!account.canReauthenticate ? (
        <Text className="text-sm text-foreground-muted">
          <T>Update the hub to reauthenticate accounts here.</T>
        </Text>
      ) : null}
      {account.canReauthenticate && auth.state === null && !auth.error ? (
        <Button
          label={gt("Sign in")}
          disabled={!auth.canManage || auth.busy}
          loading={auth.busy}
          onPress={() => void auth.start()}
        />
      ) : null}
      {auth.state?.status === "waiting" ? (
        <View className="gap-3">
          <Text className="text-sm text-foreground-muted">
            <T>Sign in with the same account.</T>
          </Text>
          {auth.state.userCode ? (
            <Text selectable className="text-base font-t3-medium text-foreground">
              {auth.state.userCode}
            </Text>
          ) : null}
          {authorizationUrl ? (
            <Button
              label={gt("Open sign-in page")}
              disabled={!auth.canManage || auth.busy}
              onPress={() => void tryOpenExternalUrl(authorizationUrl)}
            />
          ) : null}
          {auth.state.needsCallback ? (
            <>
              <Text className="text-sm text-foreground-muted">
                <T>Paste the final callback URL, even if the page does not load.</T>
              </Text>
              <SecretTextInput
                accessibilityLabel={gt("Callback URL")}
                placeholder={gt("Callback URL")}
                value={auth.callbackUrl}
                onChangeText={auth.setCallbackUrl}
                editable={!auth.busy && auth.canManage}
                onSubmitEditing={auth.setCallbackUrl}
              />
              <Button
                label={gt("Finish sign-in")}
                disabled={auth.busy || !auth.canManage || !auth.callbackUrl.trim()}
                onPress={() => void auth.complete()}
              />
            </>
          ) : null}
          <Button
            label={gt("Check sign-in")}
            disabled={auth.busy || !auth.canManage}
            onPress={() => void auth.check()}
          />
          <Button
            label={gt("Cancel")}
            tone="text"
            disabled={auth.busy || !auth.canManage}
            onPress={() => void auth.cancel()}
          />
        </View>
      ) : null}
      {auth.state?.status === "success" ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground">
          <T>Signed in</T>
        </Text>
      ) : null}
      {auth.error ? (
        <View className="gap-2">
          <Text accessibilityRole="alert" className="text-sm text-danger">
            {auth.error}
          </Text>
          <Button
            label={gt("Start again")}
            disabled={auth.busy || !auth.canManage}
            onPress={() => void auth.start()}
          />
        </View>
      ) : null}
      {auth.busy ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          <T>Signing in…</T>
        </Text>
      ) : null}
    </View>
  );
}
