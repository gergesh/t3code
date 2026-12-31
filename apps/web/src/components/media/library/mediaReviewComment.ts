import type { MediaComment } from "@t3tools/contracts/mediaLibrary";
import { formatMediaTimeRange } from "@t3tools/shared/mediaLibrary";

import type { ReviewCommentContext } from "../../../reviewCommentContext";
import { describeRegion } from "./reviewPlayer.logic";

const MEDIA_COMMENT_SECTION_PREFIX = "media:";

/**
 * A media comment as the composer's review comment, so it reaches the agent and shows in the
 * thread like any other: the path as the file, the time range as its range, and a drawn region
 * as the excerpt. Times are milliseconds in `startIndex` and `endIndex`.
 */
export function buildMediaReviewComment(
  comment: Pick<MediaComment, "id" | "path" | "startMs" | "endMs" | "region" | "text">,
): ReviewCommentContext {
  return {
    id: `media-${comment.id}`,
    sectionId: `${MEDIA_COMMENT_SECTION_PREFIX}${comment.path}`,
    // oxlint-disable-next-line t3code/no-untranslated-copy -- stored in the review comment record sent to the agent
    sectionTitle: "Media comment",
    filePath: comment.path,
    startIndex: comment.startMs,
    endIndex: Math.max(comment.startMs, comment.endMs ?? comment.startMs),
    rangeLabel: formatMediaTimeRange(comment.startMs, comment.endMs),
    text: comment.text.trim(),
    diff: comment.region ? describeRegion(comment.region) : "",
    fenceLanguage: "text",
  };
}
