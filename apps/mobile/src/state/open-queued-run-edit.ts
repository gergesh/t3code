import { makeQueuedRunsAtom } from "@t3tools/client-runtime/queued-run-edit";
import type { QueuedThreadRun } from "@t3tools/client-runtime/state/thread-workflows";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { beginQueuedRunEdit } from "./queued-run-edit";
import { environmentThreadDetails, threadEnvironment } from "./threads";

/** Opens a queued message in the composer. `onClosed` runs once a save or cancel ends the edit. */
export function openQueuedRunEdit(
  target: ScopedThreadRef,
  entry: QueuedThreadRun,
  onClosed?: () => void,
): void {
  const threadAtom = environmentThreadDetails.quietThreadAtom(target);
  const followsThreadSelection = entry.message?.followsThreadSelection === true;
  beginQueuedRunEdit(
    scopedThreadKey(target.environmentId, target.threadId),
    {
      runId: entry.run.id,
      messageId: entry.messageId,
      originalText: entry.text,
      modelSelection: followsThreadSelection
        ? (appAtomRegistry.get(threadAtom)?.projection.thread.modelSelection ??
          entry.run.modelSelection)
        : entry.run.modelSelection,
      followsThreadSelection,
      existingAttachments: entry.attachments,
      ...(entry.context ? { context: entry.context } : {}),
    },
    makeQueuedRunsAtom({
      threadId: target.threadId,
      snapshot: threadEnvironment.snapshotAtom(target.environmentId),
      detailStatus: environmentThreadDetails.statusAtom(target),
      runs: Atom.make((get) => get(threadAtom)?.projection.runs ?? null),
    }),
    onClosed,
  );
}
