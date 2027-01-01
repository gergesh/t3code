/**
 * Writes jjfsd's overlay of ignored files (`data/` and `index`) before a mount starts. Runs in a
 * child process: a base holds tens of thousands of files. The format is documented at the top of
 * jj-vfs's `crates/jjfsd/src/overlay_index.rs`; only its version 2 is written or read.
 */
// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const OVERLAY_INDEX_VERSION = 2;

interface Entry {
  readonly kind: "f" | "x" | "d" | "l";
  /** The file's name in `data/`, a link's target, or empty for a folder. */
  readonly data: string;
  /** A file's permission bits in octal. */
  readonly mode?: string | undefined;
}

export interface OverlayJob {
  /** The folder to write: new for a base, or a snapshot of one. */
  readonly overlay: string;
  /** Paths whose entries go away first, with what is below them. */
  readonly drop?: ReadonlyArray<string>;
  /** Files to add, in order: a later one replaces what an earlier one put at the same path. */
  readonly add?: ReadonlyArray<{
    readonly folder: string;
    readonly paths: ReadonlyArray<string>;
    /** Copies where blocks cannot be shared. Without it that fails: a base is only worth it shared. */
    readonly mayCopy?: boolean;
  }>;
}

const escape = (field: string) =>
  field
    .replaceAll("\\", "\\\\")
    .replaceAll("\t", "\\t")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r");

const unescape = (field: string) =>
  field.replace(/\\([\s\S]?)/gu, (_, next: string) =>
    next === "t" ? "\t" : next === "n" ? "\n" : next === "r" ? "\r" : next || "\\",
  );

const isAtOrBelow = (path: string, top: string) => path === top || path.startsWith(`${top}/`);

/**
 * Replays an index as jjfsd does. Throws for a version or a line this code does not know. jjfsd
 * starts a new index without a version line, which `unversioned` accepts.
 */
export function readOverlayIndex(text: string, unversioned = false): Map<string, Entry> {
  const entries = new Map<string, Entry>();
  const removeTree = (top: string) => {
    for (const path of entries.keys()) if (isAtOrBelow(path, top)) entries.delete(path);
  };
  const lines = text.split("\n");
  // A last line without its newline was never finished.
  lines.pop();
  if (lines[0] === `version\t${OVERLAY_INDEX_VERSION}`) lines.shift();
  else if (!unversioned || lines[0]?.startsWith("version\t"))
    throw new Error("the overlay index has a version that T3 Code does not know");
  for (const line of lines) {
    const [verb, ...fields] = line.split("\t");
    const [path = "", second = "", third = "", mode] = fields.map(unescape);
    if ((verb === "set" || verb === "link") && /^[fxdl]$/u.test(second))
      entries.set(path, { kind: second as Entry["kind"], data: third, mode });
    else if (verb === "rm") entries.delete(path);
    else if (verb === "del") removeTree(path);
    else if (verb === "mv") {
      const moved = [...entries].filter(([name]) => isAtOrBelow(name, path));
      if (moved.length === 0) continue;
      for (const [name] of moved) entries.delete(name);
      removeTree(second);
      for (const [name, entry] of moved) entries.set(second + name.slice(path.length), entry);
    } else throw new Error("the overlay index has a line that T3 Code does not know");
  }
  return entries;
}

export function formatOverlayIndex(entries: ReadonlyMap<string, Entry>): string {
  const sets: string[] = [`version\t${OVERLAY_INDEX_VERSION}`];
  const links: string[] = [];
  const named = new Set<string>();
  // A folder comes before what is in it, and the `set` of a file before its further names.
  for (const [path, { kind, data, mode }] of [...entries].toSorted(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const fields = [escape(path), kind, escape(data), ...(mode === undefined ? [] : [mode])];
    const isFile = kind === "f" || kind === "x";
    (isFile && named.has(data) ? links : sets).push(
      [isFile && named.has(data) ? "link" : "set", ...fields].join("\t"),
    );
    if (isFile) named.add(data);
  }
  return `${[...sets, ...links].join("\n")}\n`;
}

const isFile = (entry: Entry) => entry.kind === "f" || entry.kind === "x";

export function writeOverlay(job: OverlayJob): void {
  const dataDir = NodePath.join(job.overlay, "data");
  const indexPath = NodePath.join(job.overlay, "index");
  NodeFS.mkdirSync(job.overlay, { recursive: true, mode: 0o700 });
  NodeFS.mkdirSync(dataDir, { recursive: true });
  const entries = NodeFS.existsSync(indexPath)
    ? readOverlayIndex(NodeFS.readFileSync(indexPath, "utf8"))
    : new Map<string, Entry>();
  // Never a name that jjfsd (`<run>-<n>`) or an earlier job gave out.
  const prefix = `t3${NodeCrypto.randomBytes(6).toString("hex")}`;
  let count = 0;
  const clone = (source: string, stat: NodeFS.Stats, mayCopy: boolean) => {
    const name = `${prefix}.${++count}`;
    const target = NodePath.join(dataDir, name);
    NodeFS.copyFileSync(
      source,
      target,
      NodeFS.constants.COPYFILE_EXCL |
        (mayCopy ? NodeFS.constants.COPYFILE_FICLONE : NodeFS.constants.COPYFILE_FICLONE_FORCE),
    );
    NodeFS.chmodSync(target, (stat.mode & 0o777) | 0o600);
    NodeFS.utimesSync(target, stat.atimeMs / 1000, stat.mtimeMs / 1000);
    return name;
  };
  const drop = (top: string) => {
    for (const path of entries.keys()) if (isAtOrBelow(path, top)) entries.delete(path);
  };
  for (const top of job.drop ?? []) drop(top);

  for (const { folder, paths, mayCopy } of job.add ?? []) {
    // Names of one file stay one file; names outside the folder (a package store) are cut off.
    const inodes = new Map<string, string>();
    const visit = (path: string) => {
      const full = NodePath.join(folder, path);
      const stat = NodeFS.lstatSync(full);
      if (stat.isSymbolicLink()) {
        entries.set(path, { kind: "l", data: NodeFS.readlinkSync(full) });
      } else if (stat.isDirectory()) {
        entries.set(path, { kind: "d", data: "" });
        for (const name of NodeFS.readdirSync(full)) visit(`${path}/${name}`);
      } else if (stat.isFile()) {
        const inode = `${stat.dev}:${stat.ino}`;
        const name = inodes.get(inode) ?? clone(full, stat, mayCopy === true);
        inodes.set(inode, name);
        entries.set(path, {
          kind: stat.mode & 0o100 ? "x" : "f",
          data: name,
          mode: (stat.mode & 0o777).toString(8),
        });
      }
    };
    for (const path of paths) {
      drop(path);
      visit(path);
    }
  }

  const live = new Set([...entries.values()].filter(isFile).map((entry) => entry.data));
  const temporary = `${indexPath}.t3-new`;
  NodeFS.writeFileSync(temporary, formatOverlayIndex(entries), { flush: true });
  NodeFS.renameSync(temporary, indexPath);
  // jjfsd would set a file that no record names aside as lost, and keep it for good.
  if (job.drop?.length || (job.add?.length ?? 0) > 1)
    for (const name of NodeFS.readdirSync(dataDir))
      if (!live.has(name)) NodeFS.rmSync(NodePath.join(dataDir, name));
}
