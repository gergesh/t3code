import type * as Path from "effect/Path";

const MAX_PATH_LENGTH = 4096;
const MAX_SEGMENT_LENGTH = 255;

export const isHiddenName = (name: string) => name.startsWith(".");

/** Both paths must already be resolved: no `..`, no links. */
export const isWithin = (path: Path.Path, candidate: string, root: string) => {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
};

/**
 * The segments of a path a guest names relative to the shared folder, or null when the name is
 * not one a guest may use. The query decoder has already run, so an encoded `..` arrives here
 * as `..`; every character that could move a path somewhere else is refused rather than escaped:
 * `..`, a leading slash, a backslash (a separator on Windows hosts), NUL, and any hidden name.
 */
export const parseSharePath = (raw: string): ReadonlyArray<string> | null => {
  if (raw.length > MAX_PATH_LENGTH || raw.includes("\0") || raw.includes("\\")) return null;
  if (raw.startsWith("/")) return null;
  const segments: Array<string> = [];
  for (const segment of raw.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === ".." || isHiddenName(segment) || segment.length > MAX_SEGMENT_LENGTH) {
      return null;
    }
    segments.push(segment);
  }
  return segments;
};
