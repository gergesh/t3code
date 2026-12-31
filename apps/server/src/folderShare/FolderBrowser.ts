import {
  FOLDER_LIST_DEFAULT_LIMIT,
  FOLDER_LIST_FULL_SORT_LIMIT,
  FOLDER_LIST_MAX_LIMIT,
  type FolderEntry,
  FolderListError,
  type FolderListing,
  type FolderSort,
  type FolderSortDirection,
} from "@t3tools/contracts/folderShare";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { isHiddenName, isWithin } from "./folderPaths.ts";

const STAT_CONCURRENCY = 32;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export interface FolderPage {
  readonly showHidden: boolean;
  readonly sort?: FolderSort | undefined;
  readonly direction?: FolderSortDirection | undefined;
  readonly cursor?: number | undefined;
  readonly limit?: number | undefined;
}

const compareBy = (sort: FolderSort, direction: FolderSortDirection) => {
  const sign = direction === "asc" ? 1 : -1;
  return (a: FolderEntry, b: FolderEntry) => {
    if (sort === "name" && a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    const primary =
      sort === "size"
        ? a.size - b.size
        : sort === "modified"
          ? a.modifiedAt - b.modifiedAt
          : collator.compare(a.name, b.name);
    return (primary !== 0 ? primary : collator.compare(a.name, b.name)) * sign;
  };
};

export const makeFolderLister = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  // A link is followed to its target. Null for an entry whose target cannot be read, is neither
  // a file nor a folder, or (with `contain`) lies outside the root or behind a hidden name.
  const statEntry = Effect.fn("FolderBrowser.statEntry")(function* (
    dir: string,
    name: string,
    showHidden: boolean,
    contain: string | undefined,
  ) {
    const real = yield* fs.realPath(path.join(dir, name));
    if (contain !== undefined) {
      if (!isWithin(path, real, contain)) return null;
      if (!showHidden && path.relative(contain, real).split(path.sep).some(isHiddenName)) {
        return null;
      }
    }
    const info = yield* fs.stat(real);
    if (info.type !== "File" && info.type !== "Directory") return null;
    return {
      name,
      kind: info.type === "File" ? "file" : "directory",
      size: info.type === "File" ? Number(info.size) : 0,
      modifiedAt: Option.getOrElse(
        Option.map(info.mtime, (value) => value.getTime()),
        () => 0,
      ),
    } satisfies FolderEntry;
  });

  /**
   * One page of a folder's entries, in the requested order. A listing never names what a read of
   * the entry would refuse.
   */
  return Effect.fn("FolderBrowser.listFolder")(function* (
    dir: string,
    page: FolderPage,
    contain?: string,
  ) {
    const sort = page.sort ?? "name";
    const direction = page.direction ?? "asc";
    const cursor = page.cursor ?? 0;
    const limit = Math.min(page.limit ?? FOLDER_LIST_DEFAULT_LIMIT, FOLDER_LIST_MAX_LIMIT);

    const names = yield* fs.readDirectory(dir).pipe(
      // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error that carries only a reason code clients match on
      Effect.mapError(() => new FolderListError({ reason: "unreadable" })),
    );
    const visible = page.showHidden ? names : names.filter((name) => !isHiddenName(name));

    const statAll = (candidates: ReadonlyArray<string>) =>
      Effect.forEach(
        candidates,
        (name) =>
          statEntry(dir, name, page.showHidden, contain).pipe(Effect.orElseSucceed(() => null)),
        { concurrency: STAT_CONCURRENCY },
      ).pipe(Effect.map((entries) => entries.filter((entry) => entry !== null)));

    let entries: ReadonlyArray<FolderEntry>;
    let applied: FolderSort = sort;
    // What the page says the folder holds counts only what it can show, so a link left out of a
    // listing is not counted either. A huge folder is counted by name, unchecked.
    let total = visible.length;
    if (visible.length <= FOLDER_LIST_FULL_SORT_LIMIT) {
      const all = (yield* statAll(visible)).toSorted(compareBy(sort, direction));
      total = all.length;
      entries = all.slice(cursor, cursor + limit);
    } else {
      // Too many to stat for a sort by size or date: order by name and stat only this page.
      applied = "name";
      const sign = direction === "asc" ? 1 : -1;
      entries = yield* statAll(
        visible.toSorted((a, b) => collator.compare(a, b) * sign).slice(cursor, cursor + limit),
      );
    }
    return {
      entries,
      total,
      nextCursor: cursor + limit < total ? cursor + limit : null,
      sort: applied,
      direction,
    } satisfies FolderListing;
  });
});
