import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

const FOLDER_PATH_MAX_LENGTH = 4096;

/** Entries one listing call returns; a larger folder is read with the cursor. */
export const FOLDER_LIST_DEFAULT_LIMIT = 200;
export const FOLDER_LIST_MAX_LIMIT = 1000;
/**
 * Folders with more entries than this are listed by name alone: sorting by size or date needs a
 * stat of every entry, which a huge folder must not pay for.
 */
export const FOLDER_LIST_FULL_SORT_LIMIT = 5000;
/** Shares a server keeps at once, so a runaway agent cannot grow the store without bound. */
export const FOLDER_SHARE_LIMIT = 200;

/**
 * A shared folder's link lives under this prefix: `/api/share/<token>/`. It is under `/api` so the
 * dev server, reverse proxies and tunnels that already forward the API carry it too.
 */
export const FOLDER_SHARE_ROUTE_PREFIX = "/api/share";

export const FolderSort = Schema.Literals(["name", "size", "modified"]);
export type FolderSort = typeof FolderSort.Type;

export const FolderSortDirection = Schema.Literals(["asc", "desc"]);
export type FolderSortDirection = typeof FolderSortDirection.Type;

/** Links to files and folders are followed, so an entry is one of the two; anything else is left out. */
export const FolderEntryKind = Schema.Literals(["file", "directory"]);
export type FolderEntryKind = typeof FolderEntryKind.Type;

export const FolderEntry = Schema.Struct({
  name: Schema.NonEmptyString,
  kind: FolderEntryKind,
  /** Bytes; 0 for a folder. */
  size: NonNegativeInt,
  /** Milliseconds since the epoch. */
  modifiedAt: NonNegativeInt,
});
export type FolderEntry = typeof FolderEntry.Type;

export const FolderListInput = Schema.Struct({
  /** Absolute host path of the folder (`~/` is expanded by the server). */
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(FOLDER_PATH_MAX_LENGTH)),
  showHidden: Schema.optionalKey(Schema.Boolean),
  sort: Schema.optionalKey(FolderSort),
  direction: Schema.optionalKey(FolderSortDirection),
  /** Index of the first entry, from a previous `nextCursor`. */
  cursor: Schema.optionalKey(NonNegativeInt),
  limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(FOLDER_LIST_MAX_LIMIT))),
});
export type FolderListInput = typeof FolderListInput.Type;

/** One page of a folder, as the owner's browser and a share's page both read it. */
export const FolderListing = Schema.Struct({
  entries: Schema.Array(FolderEntry),
  /** Entries in the folder after hidden ones are left out, not in this page. */
  total: NonNegativeInt,
  nextCursor: Schema.NullOr(NonNegativeInt),
  /** The order applied. Differs from the request when the folder is too large to sort by that. */
  sort: FolderSort,
  direction: FolderSortDirection,
});
export type FolderListing = typeof FolderListing.Type;

export const FolderListResult = Schema.Struct({
  /** The folder's resolved path. */
  path: TrimmedNonEmptyString,
  parentPath: Schema.NullOr(TrimmedNonEmptyString),
  listing: FolderListing,
});
export type FolderListResult = typeof FolderListResult.Type;

const FOLDER_LIST_ERROR_MESSAGES = {
  not_found: "That folder does not exist.",
  not_a_directory: "That path is not a folder.",
  unreadable: "That folder cannot be read.",
} as const;

export class FolderListError extends Schema.TaggedError<FolderListError>()("FolderListError", {
  reason: Schema.Literals(["not_found", "not_a_directory", "unreadable"]),
}) {
  override get message(): string {
    return FOLDER_LIST_ERROR_MESSAGES[this.reason];
  }
}

export const FolderShareId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export type FolderShareId = typeof FolderShareId.Type;

export const FolderShare = Schema.Struct({
  id: FolderShareId,
  /** The shared folder's resolved path on the host. */
  path: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  createdAt: NonNegativeInt,
  /** Milliseconds since the epoch; null when the link never expires. */
  expiresAt: Schema.NullOr(NonNegativeInt),
});
export type FolderShare = typeof FolderShare.Type;

export const FolderShareCreateInput = Schema.Struct({
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(FOLDER_PATH_MAX_LENGTH)),
  /** How long the link works, in milliseconds. Omit for a link that lasts until it is revoked. */
  expiresInMs: Schema.optionalKey(PositiveInt),
});
export type FolderShareCreateInput = typeof FolderShareCreateInput.Type;

export const FolderShareCreateResult = Schema.Struct({
  share: FolderShare,
  /** The link's path on this server, `/api/share/<token>/`. Only this response carries the token. */
  urlPath: TrimmedNonEmptyString,
});
export type FolderShareCreateResult = typeof FolderShareCreateResult.Type;

export const FolderShareListResult = Schema.Struct({ shares: Schema.Array(FolderShare) });
export type FolderShareListResult = typeof FolderShareListResult.Type;

export const FolderShareRevokeInput = Schema.Struct({ id: FolderShareId });
export type FolderShareRevokeInput = typeof FolderShareRevokeInput.Type;

const FOLDER_SHARE_ERROR_MESSAGES = {
  not_found: "That folder does not exist.",
  not_a_directory: "Only a folder can be shared.",
  unreadable: "That folder cannot be read.",
  too_many: "Too many folders are shared. Revoke one first.",
  unknown_share: "That share does not exist.",
  store_failed: "The shared folder list could not be saved.",
} as const;

export class FolderShareError extends Schema.TaggedError<FolderShareError>()("FolderShareError", {
  reason: Schema.Literals([
    "not_found",
    "not_a_directory",
    "unreadable",
    "too_many",
    "unknown_share",
    "store_failed",
  ]),
}) {
  override get message(): string {
    return FOLDER_SHARE_ERROR_MESSAGES[this.reason];
  }
}
