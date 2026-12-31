// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone git merge driver; it is copied into the git dir and run by git, so it imports nothing from this repo.
// Three-way merge of JSON catalogs by key: `translations/*.json` are flat or nested maps where
// every branch appends its own keys, which a line-based merge turns into conflicts.
//
// As a git merge driver: node json-merge.ts %O %A %B %P  (base, ours, theirs, path).
// Writes the merge into %A and exits 0, or falls back to a line merge (conflict markers, exit 1)
// when the same key was changed differently on both sides.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const isObject = (value: Json | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const equal = (a: Json | undefined, b: Json | undefined) => JSON.stringify(a) === JSON.stringify(b);

// JS moves array-index keys (integers below 2**32 - 1) to the front, which would silently
// rewrite catalog order. Hash keys with 16 digits are ordinary strings.
const INTEGER_KEY = /^(0|[1-9]\d*)$/;
const isArrayIndex = (key: string) => INTEGER_KEY.test(key) && Number(key) < 2 ** 32 - 1;
const hasIntegerKeys = (value: Json): boolean =>
  isObject(value)
    ? Object.entries(value).some(([key, child]) => isArrayIndex(key) || hasIntegerKeys(child))
    : Array.isArray(value)
      ? value.some(hasIntegerKeys)
      : false;

export interface MergeResult {
  readonly value: JsonObject;
  readonly conflicts: readonly string[];
}

export const mergeObjects = (
  base: JsonObject,
  ours: JsonObject,
  theirs: JsonObject,
  path = "",
): MergeResult => {
  const conflicts: string[] = [];
  const result: JsonObject = {};

  const resolve = (key: string): { present: boolean; value?: Json | undefined } => {
    const b = base[key];
    const o = ours[key];
    const t = theirs[key];
    if (equal(o, t)) return o === undefined ? { present: false } : { present: true, value: o };
    if (equal(o, b)) return t === undefined ? { present: false } : { present: true, value: t };
    if (equal(t, b)) return o === undefined ? { present: false } : { present: true, value: o };
    if (isObject(o) && isObject(t)) {
      const nested = mergeObjects(isObject(b) ? b : {}, o, t, `${path}${key}.`);
      conflicts.push(...nested.conflicts);
      return { present: true, value: nested.value };
    }
    conflicts.push(`${path}${key}`);
    return { present: true, value: o };
  };

  // Our order wins; keys only theirs added go right after their predecessor in theirs.
  const order = Object.keys(ours);
  let previous: string | undefined;
  for (const key of Object.keys(theirs)) {
    if (!(key in ours)) {
      order.splice(previous === undefined ? 0 : order.indexOf(previous) + 1, 0, key);
    }
    previous = key;
  }
  for (const key of order) {
    const resolved = resolve(key);
    if (resolved.present) result[key] = resolved.value as Json;
  }
  return { value: result, conflicts };
};

export const mergeJsonText = (baseText: string, oursText: string, theirsText: string) => {
  const base = baseText.trim() === "" ? {} : (JSON.parse(baseText) as Json);
  const ours = JSON.parse(oursText) as Json;
  const theirs = JSON.parse(theirsText) as Json;
  if (!isObject(base) || !isObject(ours) || !isObject(theirs)) {
    return { text: undefined, conflicts: ["<not an object>"] };
  }
  if (hasIntegerKeys(base) || hasIntegerKeys(ours) || hasIntegerKeys(theirs)) {
    return { text: undefined, conflicts: ["<integer-like keys>"] };
  }
  const merged = mergeObjects(base, ours, theirs);
  return { text: `${JSON.stringify(merged.value, null, 2)}\n`, conflicts: merged.conflicts };
};

const driver = (args: string[]) => {
  const [basePath, oursPath, theirsPath] = args;
  if (!basePath || !oursPath || !theirsPath) {
    console.error("usage: json-merge.ts <base> <ours> <theirs> [path]");
    return 2;
  }
  try {
    const merged = mergeJsonText(
      NodeFS.readFileSync(basePath, "utf8"),
      NodeFS.readFileSync(oursPath, "utf8"),
      NodeFS.readFileSync(theirsPath, "utf8"),
    );
    if (merged.text !== undefined && merged.conflicts.length === 0) {
      NodeFS.writeFileSync(oursPath, merged.text);
      return 0;
    }
  } catch {
    // Not valid JSON on one side (for example mid-conflict): use the line merge below.
  }
  // `git merge-file` writes conflict markers into the first file and returns the conflict count.
  const fallback = NodeChildProcess.spawnSync("git", [
    "merge-file",
    oursPath,
    basePath,
    theirsPath,
  ]);
  return fallback.status === 0 ? 0 : 1;
};

if (import.meta.main) {
  process.exit(driver(process.argv.slice(2)));
}
