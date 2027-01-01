import { collectComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";
import type { QueuedThreadRun } from "@t3tools/client-runtime/state/thread-workflows";
import { withoutVoiceReferences } from "@t3tools/client-runtime/user-message";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { stripAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import {
  collectComposerInlineTokens,
  restoreTrailingTokenSpace,
} from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";

import { appAtomRegistry } from "../../state/registry.ts";
import { beginQueuedRunEdit } from "../../state/threadRun.ts";
import { environmentThreadDetails } from "../../state/threads.ts";

/** Opens a queued message in the composer. `onClosed` runs once a save or cancel ends the edit. */
export function openQueuedRunEdit(
  target: ScopedThreadRef,
  entry: QueuedThreadRun,
  onClosed?: () => void,
) {
  const thread = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(target));
  const followsThreadSelection = entry.message?.followsThreadSelection === true;
  const originalText = restoreTrailingTokenSpace(
    withoutVoiceReferences(
      stripAttachmentOnlyBootstrapPrompt(entry.text),
      entry.context,
      entry.attachments,
    ),
    (text) => [
      ...collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
      ...collectComposerModelMentions(text).filter((mention) =>
        /\s/u.test(text[mention.end] ?? ""),
      ),
    ],
  );
  beginQueuedRunEdit(
    target,
    {
      runId: entry.run.id,
      messageId: entry.messageId,
      originalText,
      existingAttachments: entry.attachments,
      context: entry.context,
      followsThreadSelection,
      modelSelection: followsThreadSelection
        ? (thread?.projection.thread.modelSelection ?? entry.run.modelSelection)
        : entry.run.modelSelection,
    },
    onClosed,
  );
}
