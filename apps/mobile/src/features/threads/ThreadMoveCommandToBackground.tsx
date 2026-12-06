import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import { useThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

/** Lets a command the agent is waiting on keep running while the turn continues. Claude only. */
export function ThreadMoveCommandToBackground(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
}) {
  const gt = useGT();
  const move = useAtomCommand(orchestrationEnvironment.moveCommandToBackground, {
    label: "move command to background",
  });
  const canOperate = useAtomValue(
    orchestrationEnvironment.moveCommandToBackground.permissionAtom(props.environmentId),
  );
  const shell = useThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId));
  const instanceId = shell?.runtime?.providerInstanceId ?? shell?.modelSelection.instanceId;
  const driver = providers?.find((provider) => provider.instanceId === instanceId)?.driver;
  const [moving, setMoving] = useState(false);
  // Two taps can land before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  if (!canOperate || driver !== "claudeAgent") return null;

  return (
    <View className="items-start pt-2">
      <Button
        label={gt`Move to background`}
        tone="secondary"
        size="compact"
        disabled={moving}
        onPress={() => {
          if (inFlight.current) return;
          inFlight.current = true;
          setMoving(true);
          void move({
            environmentId: props.environmentId,
            input: { threadId: props.threadId, itemId: props.itemId },
          }).finally(() => {
            inFlight.current = false;
            setMoving(false);
          });
        }}
      />
    </View>
  );
}
