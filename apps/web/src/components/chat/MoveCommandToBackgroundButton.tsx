import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useThreadShell } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

/** Lets a command the agent is waiting on keep running while the turn continues. Claude only. */
export function MoveCommandToBackgroundButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
}) {
  const gt = useGT();
  const move = useAtomCommand(orchestrationEnvironment.moveCommandToBackground);
  const canOperate = useAtomValue(
    orchestrationEnvironment.moveCommandToBackground.permissionAtom(props.environmentId),
  );
  const shell = useThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  const providers = useEnvironmentProviders().get(props.environmentId);
  const instanceId = shell?.runtime?.providerInstanceId ?? shell?.modelSelection.instanceId;
  const driver = providers?.find((provider) => provider.instanceId === instanceId)?.driver;
  const [moving, setMoving] = useState(false);
  if (!canOperate || driver !== "claudeAgent") return null;

  const moveToBackground = async () => {
    if (moving) return;
    setMoving(true);
    const result = await move({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, itemId: props.itemId },
    });
    setMoving(false);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt`Could not move the command to the background` });
    }
  };

  return (
    <Button size="sm" variant="outline" disabled={moving} onClick={() => void moveToBackground()}>
      <T>Move to background</T>
    </Button>
  );
}
