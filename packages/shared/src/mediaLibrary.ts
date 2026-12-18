import type { MediaLibraryFile, MediaLibraryKind } from "@t3tools/contracts/mediaLibrary";

import { audioMimeTypeFromExtension, mediaMimeTypeFromExtension } from "./mediaPreview.ts";

// SVG and ICO are assets, not renders; neither is worth a thumbnail in a render library.
const EXCLUDED_IMAGE_EXTENSIONS = new Set([".svg", ".ico"]);

/** The library kind of a file name, from its extension alone. */
export function mediaLibraryKindForPath(path: string): MediaLibraryKind | null {
  const dot = path.lastIndexOf(".");
  if (dot <= path.lastIndexOf("/") + 1) return null;
  const extension = path.slice(dot).toLowerCase();
  if (EXCLUDED_IMAGE_EXTENSIONS.has(extension)) return null;
  const mime = mediaMimeTypeFromExtension(extension) ?? audioMimeTypeFromExtension(extension);
  if (mime === null) return null;
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  return null;
}

// A run folder or file name ends in one of these: a counter, a date, or a timestamp.
const VERSION_SUFFIXES = [
  /(?:^|[-_. ]+)\d{4}-?\d{2}-?\d{2}(?:[-_T. ]?\d{2}[-_:]?\d{2}(?:[-_:]?\d{2})?)?$/u,
  /[-_. ]+\d{8,14}$/u,
  /[-_. ]*\(\d+\)$/u,
  /[-_. ]*v\d+(?:\.\d+)*$/iu,
  /[-_. ]+(?:take|run|r|final|render)?[-_. ]*\d+$/iu,
  /[-_. ]+(?:final|latest|new|copy)$/iu,
];

/**
 * A name with its version marks removed: `promo-003` and `promo_v2` are both `promo`, and a run
 * folder named only by its date is empty.
 */
export function stripVersionSuffix(name: string): string {
  let current = name;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = VERSION_SUFFIXES.reduce((value, suffix) => value.replace(suffix, ""), current);
    if (next === current) break;
    current = next;
  }
  return current;
}

/** Renders of one thing: the same name, whatever its counter, timestamp or run folder. */
export interface MediaLibraryGroup {
  readonly key: string;
  readonly kind: MediaLibraryKind;
  /** Where the family lives, with version marks removed; shown as its title. */
  readonly title: string;
  /** Newest first. */
  readonly versions: ReadonlyArray<MediaLibraryFile>;
}

function groupKeyFor(file: MediaLibraryFile): { readonly key: string; readonly title: string } {
  const segments = file.path.split("/");
  const fileName = segments.pop() ?? file.path;
  const dot = fileName.lastIndexOf(".");
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const directories = segments.map(stripVersionSuffix).filter((segment) => segment.length > 0);
  const title = [...directories, stripVersionSuffix(stem) || stem].join("/");
  return { key: `${file.kind}:${title.toLowerCase()}`, title };
}

/** Groups files into families of versions, families and versions both newest first. */
export function groupMediaLibraryFiles(
  files: ReadonlyArray<MediaLibraryFile>,
): ReadonlyArray<MediaLibraryGroup> {
  const groups = new Map<string, { title: string; versions: MediaLibraryFile[] }>();
  for (const file of files) {
    const { key, title } = groupKeyFor(file);
    const group = groups.get(key);
    if (group) group.versions.push(file);
    else groups.set(key, { title, versions: [file] });
  }
  return [...groups.entries()]
    .map(([key, group]) => {
      const versions = [...group.versions].sort(
        (a, b) => b.modifiedAtMs - a.modifiedAtMs || a.path.localeCompare(b.path),
      );
      return { key, kind: versions[0]!.kind, title: group.title, versions };
    })
    .sort((a, b) => b.versions[0]!.modifiedAtMs - a.versions[0]!.modifiedAtMs);
}

/** `1:02.350`, or `1:02:03.350` from an hour on; the label a comment carries to an agent. */
function formatMediaTimestamp(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const millis = total % 1000;
  const seconds = Math.floor(total / 1000) % 60;
  const minutes = Math.floor(total / 60_000) % 60;
  const hours = Math.floor(total / 3_600_000);
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}.${pad(millis, 3)}`
    : `${minutes}:${pad(seconds)}.${pad(millis, 3)}`;
}

export function formatMediaTimeRange(startMs: number, endMs: number | null): string {
  return endMs === null || endMs <= startMs
    ? formatMediaTimestamp(startMs)
    : `${formatMediaTimestamp(startMs)}–${formatMediaTimestamp(endMs)}`;
}

/** `mm:ss:ff` for a player; frames are counted from the whole second below `fps`. */
export function formatPlayerTimecode(seconds: number, framesPerSecond: number | null): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const whole = Math.floor(safe);
  const minutes = Math.floor(whole / 60);
  const pad = (value: number) => String(value).padStart(2, "0");
  const clock = `${pad(minutes)}:${pad(whole % 60)}`;
  if (framesPerSecond === null || framesPerSecond <= 0) {
    return `${clock}.${String(Math.floor((safe - whole) * 1000)).padStart(3, "0")}`;
  }
  const frame = Math.min(
    Math.floor((safe - whole) * framesPerSecond),
    Math.ceil(framesPerSecond) - 1,
  );
  return `${clock}:${pad(frame)}`;
}
