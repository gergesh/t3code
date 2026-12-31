import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonBlankString,
  NonNegativeInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/** The folders searched when a project's t3.json names none. */
export const MEDIA_LIBRARY_DEFAULT_FOLDERS = ["out", "renders", "output"] as const;

export const MEDIA_LIBRARY_MAX_FILES = 1_000;
export const MEDIA_LIBRARY_MAX_FOLDERS = 16;
const MEDIA_THUMBNAILS_MAX_PATHS = 24;
const MEDIA_COMMENT_TEXT_MAX_CHARS = 4_000;
const MEDIA_PATH_MAX_LENGTH = 2_048;

const MediaPath = TrimmedNonEmptyString.check(Schema.isMaxLength(MEDIA_PATH_MAX_LENGTH));

export const MediaLibraryKind = Schema.Literals(["video", "image", "audio"]);
export type MediaLibraryKind = typeof MediaLibraryKind.Type;

export const MediaLibraryFile = Schema.Struct({
  /** Workspace-relative, with `/` separators. */
  path: MediaPath,
  kind: MediaLibraryKind,
  sizeBytes: NonNegativeInt,
  modifiedAtMs: Schema.Number,
  /**
   * Tells one render of a path from the next without reading the file: its size and modified time.
   * A re-render under the same name changes it.
   */
  fingerprint: Schema.String,
});
export type MediaLibraryFile = typeof MediaLibraryFile.Type;

export const MediaLibrarySubscribeInput = Schema.Struct({
  cwd: NonBlankString,
});
export type MediaLibrarySubscribeInput = typeof MediaLibrarySubscribeInput.Type;

/** The whole library each time it changes; it is capped, so a snapshot stays small. */
export const MediaLibrarySnapshot = Schema.Struct({
  /** The folders scanned, as written in t3.json or the defaults. */
  folders: Schema.Array(Schema.String),
  files: Schema.Array(MediaLibraryFile),
  truncated: Schema.Boolean,
});
export type MediaLibrarySnapshot = typeof MediaLibrarySnapshot.Type;

export const MediaThumbnailsInput = Schema.Struct({
  cwd: NonBlankString,
  paths: Schema.Array(MediaPath).check(Schema.isMaxLength(MEDIA_THUMBNAILS_MAX_PATHS)),
});
export type MediaThumbnailsInput = typeof MediaThumbnailsInput.Type;

export const MediaThumbnail = Schema.Struct({
  path: MediaPath,
  /** Null when no poster could be made, for example without ffmpeg. */
  dataUrl: Schema.NullOr(Schema.String),
});
export type MediaThumbnail = typeof MediaThumbnail.Type;

export const MediaThumbnailsResult = Schema.Struct({
  thumbnails: Schema.Array(MediaThumbnail),
});
export type MediaThumbnailsResult = typeof MediaThumbnailsResult.Type;

export const MediaProbeInput = Schema.Struct({
  cwd: NonBlankString,
  path: MediaPath,
});
export type MediaProbeInput = typeof MediaProbeInput.Type;

/** Each field is null when ffprobe is missing or the file does not say. */
export const MediaProbeResult = Schema.Struct({
  durationSeconds: Schema.NullOr(Schema.Number),
  framesPerSecond: Schema.NullOr(Schema.Number),
  width: Schema.NullOr(NonNegativeInt),
  height: Schema.NullOr(NonNegativeInt),
});
export type MediaProbeResult = typeof MediaProbeResult.Type;

/** A rectangle on the frame, as fractions of its width and height. */
export const MediaCommentRegion = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});
export type MediaCommentRegion = typeof MediaCommentRegion.Type;

export const MediaComment = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  projectId: ProjectId,
  path: MediaPath,
  /** The file's {@link MediaLibraryFile.fingerprint} when the comment was written. */
  fingerprint: Schema.String,
  startMs: NonNegativeInt,
  /** Null for a comment on one moment. */
  endMs: Schema.NullOr(NonNegativeInt),
  region: Schema.NullOr(MediaCommentRegion),
  text: Schema.String.check(Schema.isMaxLength(MEDIA_COMMENT_TEXT_MAX_CHARS)),
  createdAt: IsoDateTime,
  /** When the comment last went to a thread. */
  sentAt: Schema.NullOr(IsoDateTime),
});
export type MediaComment = typeof MediaComment.Type;

export const MediaCommentsListInput = Schema.Struct({
  projectId: ProjectId,
  path: MediaPath,
});
export type MediaCommentsListInput = typeof MediaCommentsListInput.Type;

export const MediaCommentsListResult = Schema.Struct({
  comments: Schema.Array(MediaComment),
});
export type MediaCommentsListResult = typeof MediaCommentsListResult.Type;

/** Creates the comment, or replaces its time, region and text. The id comes from the client. */
export const MediaCommentsSaveInput = Schema.Struct({
  id: MediaComment.fields.id,
  projectId: ProjectId,
  path: MediaPath,
  fingerprint: Schema.String,
  startMs: NonNegativeInt,
  endMs: Schema.NullOr(NonNegativeInt),
  region: Schema.NullOr(MediaCommentRegion),
  text: MediaComment.fields.text,
});
export type MediaCommentsSaveInput = typeof MediaCommentsSaveInput.Type;

export const MediaCommentsDeleteInput = Schema.Struct({
  projectId: ProjectId,
  path: MediaPath,
  id: MediaComment.fields.id,
});
export type MediaCommentsDeleteInput = typeof MediaCommentsDeleteInput.Type;

export const MediaCommentsMarkSentInput = Schema.Struct({
  projectId: ProjectId,
  path: MediaPath,
  ids: Schema.Array(MediaComment.fields.id).check(Schema.isMaxLength(200)),
});
export type MediaCommentsMarkSentInput = typeof MediaCommentsMarkSentInput.Type;

export const MediaCommentsAck = Schema.Struct({});
export type MediaCommentsAck = typeof MediaCommentsAck.Type;

export class MediaLibraryError extends Schema.TaggedError<MediaLibraryError>()(
  "MediaLibraryError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
