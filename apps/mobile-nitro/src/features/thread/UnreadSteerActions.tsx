import { useAtomValue } from "@effect/atom-react";
import { queuedRunEditBlockedReason } from "@t3tools/client-runtime/queued-run-edit";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  deriveThreadQueueWorkflowState,
  threadCanWithdrawSteers,
} from "@t3tools/client-runtime/state/thread-workflows";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { isCurrentQueuedRunEdit } from "../../state/threadRun.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { steerWithdrawal } from "../../state/withdrawnSteer.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { openQueuedRunEdit } from "./openQueuedRunEdit.ts";

const BUTTON_LAYOUT = {
  width: 28,
  height: 28,
  alignItems: "center",
  justifyContent: "center",
} as const;

function showFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  void showAlert(title, atomCommandFailureMessage(result, mNow));
}

async function editSteer(target: ScopedThreadRef, messageId: MessageId) {
  const title = mNow(msg("Could not edit the steer"));
  const noEditOpen = () => isCurrentQueuedRunEdit(target, null);
  const blocked = queuedRunEditBlockedReason(
    {
      openQuestionCount:
        appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(target))?.userInputs
          .length ?? 0,
      otherEditOpen: !noEditOpen(),
    },
    mNow,
  );
  if (blocked !== null) {
    void showAlert(title, blocked);
    return;
  }
  const result = await steerWithdrawal.queue(target, messageId);
  if (result._tag === "Failure") {
    showFailure(title, result);
    return;
  }
  const { runId, projection } = result;
  const entry =
    projection === null
      ? undefined
      : deriveThreadQueueWorkflowState(projection).queuedRuns.find(({ run }) => run.id === runId);
  if (entry === undefined) return;
  const steerAgain = () => void steerWithdrawal.steerAgain(target, runId);
  // Another edit opened while the provider answered.
  if (noEditOpen()) openQueuedRunEdit(target, entry, steerAgain);
  else steerAgain();
}

/** Takes back a steer the agent has not read, where its provider can. */
export function UnreadSteerActions(props: {
  readonly target: ScopedThreadRef;
  readonly messageId: MessageId;
  /** False for a guest's message, which must stay their words. */
  readonly canEdit: boolean;
}) {
  const { target, messageId } = props;
  const theme = useTheme();
  const m = useMessages();
  const [busy, setBusy] = useState(false);
  const supported = useAtomValue(
    environmentThreadDetails.structureValueAtom(target, threadCanWithdrawSteers),
  );
  const permitted = useAtomValue(
    orchestrationEnvironment.withdrawSteer.permissionAtom(target.environmentId),
  );
  if (!supported || !permitted) return null;
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    await action();
    setBusy(false);
  };
  return (
    <>
      {props.canEdit ? (
        <Pressable
          onPress={() => void run(() => editSteer(target, messageId))}
          accessibilityTitle={m(msg("Edit steer"))}
          layout={BUTTON_LAYOUT}
        >
          <Icon name="pencil" size={13} color={theme.iconSubtle} />
        </Pressable>
      ) : null}
      <Pressable
        onPress={() =>
          void run(async () =>
            showFailure(
              mNow(msg("Could not cancel the steer")),
              await steerWithdrawal.cancel(target, messageId),
            ),
          )
        }
        accessibilityTitle={m(msg("Cancel steer"))}
        layout={BUTTON_LAYOUT}
      >
        <Icon name="xmark" size={12} color={theme.iconSubtle} />
      </Pressable>
    </>
  );
}
