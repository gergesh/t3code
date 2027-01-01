import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { queuedRunEditBlockedReason } from "@t3tools/client-runtime/queued-run-edit";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  deriveThreadQueueWorkflowState,
  threadCanWithdrawSteers,
} from "@t3tools/client-runtime/state/thread-workflows";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, type ColorValue } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { openQueuedRunEdit } from "../../state/open-queued-run-edit";
import { orchestrationEnvironment } from "../../state/orchestration";
import { getQueuedRunEdit } from "../../state/queued-run-edit";
import { environmentThreadDetails } from "../../state/threads";
import { useThreadStructureValue } from "../../state/use-thread-detail";
import { steerWithdrawal } from "../../state/withdrawn-steer";

/** Takes back a steer the agent has not read, where its provider can. */
export function UnreadSteerActions(props: {
  readonly target: ScopedThreadRef;
  readonly messageId: MessageId;
  readonly canEdit: boolean;
  readonly tintColor: ColorValue;
}) {
  const { target, messageId } = props;
  const m = useMessages();
  const [busy, setBusy] = useState(false);
  const supported = useThreadStructureValue(target, threadCanWithdrawSteers);
  const permitted = useAtomValue(
    orchestrationEnvironment.withdrawSteer.permissionAtom(target.environmentId),
  );
  if (!supported || !permitted) return null;

  const showFailure = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      title,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
    );
  };
  const cancel = async () => {
    setBusy(true);
    showFailure(
      m(msg("Could not cancel the steer")),
      await steerWithdrawal.cancel(target, messageId),
    );
    setBusy(false);
  };
  const edit = async () => {
    const threadKey = scopedThreadKey(target.environmentId, target.threadId);
    const blocked = queuedRunEditBlockedReason(
      {
        openQuestionCount:
          appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(target))?.userInputs
            .length ?? 0,
        otherEditOpen: getQueuedRunEdit(threadKey) !== null,
      },
      m,
    );
    if (blocked !== null) {
      Dialog.alert(m(msg("Could not edit the steer")), blocked);
      return;
    }
    setBusy(true);
    const result = await steerWithdrawal.queue(target, messageId);
    setBusy(false);
    if (result._tag === "Failure") {
      showFailure(m(msg("Could not edit the steer")), result);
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
    if (getQueuedRunEdit(threadKey) !== null) steerAgain();
    else openQueuedRunEdit(target, entry, steerAgain);
  };

  return (
    <>
      {props.canEdit ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={m(msg("Edit steer"))}
          disabled={busy}
          hitSlop={8}
          className="size-7 items-center justify-center"
          onPress={() => void edit()}
        >
          <SymbolView name="pencil" size={14} tintColor={props.tintColor} />
        </Pressable>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={m(msg("Cancel steer"))}
        disabled={busy}
        hitSlop={8}
        className="size-7 items-center justify-center"
        onPress={() => void cancel()}
      >
        <SymbolView name="xmark" size={13} tintColor={props.tintColor} />
      </Pressable>
    </>
  );
}
