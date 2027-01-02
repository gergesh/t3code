/**
 * Which ignored files of a checkout can be rebuilt. A `# jw:trash` line in a `.gitignore` starts a
 * section, ended by the next blank line, whose rules match rebuildable files ("trash"). Every other
 * ignored file is precious. Git decides which rule wins. See docs/internals/jujutsu.md.
 */
// oxlint-disable effecttsgo/node-builtin-import -- byte comparison of two files needs positional reads on two handles.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as JjProcess from "../vcs/JjProcess.ts";
import { resolveJjRepoPaths } from "../vcs/JjRepo.ts";
import * as JjVcsDriver from "../vcs/JjVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

const OPERATION = "IgnoredFiles";
const LIST_MAX_BYTES = 64 * 1024 * 1024;
const COMPARE_CHUNK_BYTES = 1024 * 1024;
const COMPARE_ENTRY_LIMIT = 200_000;

// Its own driver, so the upstream services that call in need no jj services of their own.
// Built on use: the driver's module reaches this one through the jj workspace code.
export const layerCheckoutInspection = Layer.suspend(() =>
  JjVcsDriver.layer.pipe(
    Layer.provideMerge(VcsProcess.layer),
    Layer.provide(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
  ),
);

class IgnoredFilesError extends Schema.TaggedError<IgnoredFilesError>()("IgnoredFilesError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

/** How to ask Git about a checkout, whether or not Git made it. */
interface CheckoutGit {
  readonly gitDir: string;
  readonly workTree: string;
  /** A private index for a jj workspace, which Git's own index does not describe. */
  readonly env?: NodeJS.ProcessEnv;
  /** Files of this commit count as tracked too: one just untracked may exist only on disk. */
  readonly alsoTracked: string | null;
}

export interface IgnoredPath {
  /** Relative to the checkout, without a trailing slash. A folder stands for all that is in it. */
  readonly path: string;
  /** The deciding rule as `<file>:<line>: <pattern>`. */
  readonly rule: string;
}

interface IgnoredFiles {
  /** False for a repository without `# jw:trash` markers, whose files are then not listed. */
  readonly marked: boolean;
  readonly trash: ReadonlyArray<IgnoredPath>;
  readonly precious: ReadonlyArray<IgnoredPath>;
}

/** Secrets, and the deploy config a Cloudflare build writes with its checkout's absolute paths. */
const BOUND_FILE = /^(?:\.dev\.vars|\.env)(?:\..+)?$|^wrangler\.json$/u;

/**
 * False for what must never go from one checkout to another. `.alchemy` records which cloud
 * resources a checkout deployed: with the main checkout's, `alchemy dev` in a thread would change or
 * delete those. Trash that holds a {@link BOUND_FILE} stays whole: half a build helps nobody.
 * `node_modules` is not searched, as packages ship such files as examples. Doubt is false.
 */
export const mayLeaveCheckout = Effect.fn("IgnoredFiles.mayLeaveCheckout")(function* (
  root: string,
  path: string,
  kind: "trash" | "precious",
) {
  if (path.split("/").includes(".alchemy")) return false;
  if (kind === "precious") return true;
  const isFree = async (target: string): Promise<boolean> => {
    const name = target.slice(target.lastIndexOf("/") + 1);
    if (name === "node_modules") return true;
    if (BOUND_FILE.test(name)) return false;
    if (!(await NodeFSP.lstat(target)).isDirectory()) return true;
    const pending = [target];
    for (let folder = pending.pop(); folder !== undefined; folder = pending.pop())
      for (const entry of await NodeFSP.readdir(folder, { withFileTypes: true })) {
        if (entry.name === "node_modules") continue;
        if (BOUND_FILE.test(entry.name)) return false;
        if (entry.isDirectory()) pending.push(`${folder}/${entry.name}`);
      }
    return true;
  };
  return yield* Effect.promise(() => isFree(`${root}/${path}`).catch(() => false));
});

/** PURE. The 1-based lines of a `.gitignore` inside trash sections, and the files it calls trash. */
export function parseTrashRules(text: string): {
  readonly lines: ReadonlySet<number>;
  readonly adopted: ReadonlyArray<string>;
  readonly marked: boolean;
} {
  const lines = new Set<number>();
  const adopted: string[] = [];
  let marked = false;
  let inTrash = false;
  for (const [index, raw] of text
    .replace(/^\uFEFF/u, "")
    .split("\n")
    .entries()) {
    const line = raw.trim();
    const directive = /^#\s*jw:(\S+)\s*(.*)$/u.exec(line);
    if (line === "") inTrash = false;
    else if (directive) {
      // Any directive but the marker itself ends the section, so doubt keeps a file.
      inTrash = directive[1] === "trash" && directive[2] === "";
      if (inTrash) marked = true;
      if (directive[1] === "trash-rules" && directive[2]) {
        adopted.push(directive[2]);
        marked = true;
      }
    } else if (inTrash) lines.add(index + 1);
  }
  return { lines, adopted, marked };
}

const git = Effect.fn("IgnoredFiles.git")(function* (
  checkout: CheckoutGit,
  args: ReadonlyArray<string>,
  options: { readonly stdin?: string; readonly okExitCodes?: ReadonlyArray<number> } = {},
) {
  const process = yield* VcsProcess.VcsProcess;
  const result = yield* JjProcess.colocatedGitCommand(
    process,
    OPERATION,
    { gitDir: checkout.gitDir, workTree: checkout.workTree, cwd: checkout.workTree },
    args,
    {
      env: { GIT_OPTIONAL_LOCKS: "0", ...checkout.env },
      allowNonZeroExit: true,
      maxOutputBytes: LIST_MAX_BYTES,
      timeoutMs: 120_000,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    },
  ).pipe(
    Effect.mapError(
      (cause) => new IgnoredFilesError({ detail: "Git could not list ignored files.", cause }),
    ),
  );
  if (!(options.okExitCodes ?? [0]).includes(result.exitCode) || result.stdoutTruncated)
    return yield* new IgnoredFilesError({
      detail:
        `Git could not list ignored files. ${result.stderr.trim().split("\n")[0] ?? ""}`.trim(),
    });
  return result.stdout.split("\0");
});

/** Sorts a checkout's ignored files into trash and precious. Changes nothing. */
export const listIgnoredFiles = Effect.fn("IgnoredFiles.list")(function* (checkout: CheckoutGit) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = checkout.workTree;

  const parsed = new Map<string, ReturnType<typeof parseTrashRules>>();
  const rulesOf = Effect.fnUntraced(function* (file: string) {
    const known = parsed.get(file);
    if (known !== undefined) return known;
    const rules = yield* fileSystem.readFileString(path.join(root, file)).pipe(
      Effect.orElseSucceed(() => ""),
      Effect.map(parseTrashRules),
    );
    parsed.set(file, rules);
    return rules;
  });
  const ignoreFiles = new Set([
    ".gitignore",
    ...(yield* git(checkout, ["ls-files", "-z", "--", ":(glob)**/.gitignore"])).filter(Boolean),
  ]);
  const adopted = new Set<string>();
  let marked = false;
  for (const file of ignoreFiles) {
    const rules = yield* rulesOf(file);
    marked ||= rules.marked;
    for (const target of rules.adopted)
      adopted.add(path.normalize(path.join(path.dirname(file), target)));
  }

  if (!marked) return { marked, trash: [], precious: [] } satisfies IgnoredFiles;

  const listed = (yield* git(checkout, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
    ...(checkout.alsoTracked === null ? [] : [`--with-tree=${checkout.alsoTracked}`]),
    "-z",
  ]))
    .map((entry) => entry.replace(/\/$/u, ""))
    .filter((entry) => !/^(?:\.git|\.jj)?(?:\/|$)/u.test(entry));

  const trash: IgnoredPath[] = [];
  const precious: IgnoredPath[] = [];
  const seen = new Set<string>();
  let pending = listed;
  while (pending.length > 0) {
    // Git can list a folder and also what is in it.
    pending = pending.filter((entry) => !seen.has(entry) && seen.add(entry));
    const askable = pending.filter((entry) => !entry.includes("\uFFFD"));
    // A name that is not UTF-8 decodes to text that is not the path on disk.
    for (const entry of pending)
      if (entry.includes("\uFFFD")) precious.push({ path: entry, rule: "its name is not UTF-8" });
    pending = [];
    if (askable.length === 0) break;
    const fields = yield* git(
      checkout,
      ["check-ignore", "--verbose", "--non-matching", "--no-index", "-z", "--stdin"],
      { stdin: askable.map((entry) => `${entry}\0`).join(""), okExitCodes: [0, 1] },
    );
    if (fields.length !== askable.length * 4 + 1)
      return yield* new IgnoredFilesError({ detail: "Git gave an incomplete list of rules." });
    for (let index = 0; index + 3 < fields.length; index += 4) {
      const [file, line, pattern, entry] = fields.slice(index, index + 4) as [
        string,
        string,
        string,
        string,
      ];
      if (file === "" || pattern.startsWith("!")) {
        // Git lists a folder that no rule names when all in it is ignored: its files have the rules.
        const names = yield* fileSystem
          .readDirectory(path.join(root, entry))
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
        if (!names.includes(".git")) pending.push(...names.map((name) => `${entry}/${name}`));
        continue;
      }
      const found = { path: entry, rule: `${file}:${line}: ${pattern}` };
      const inCheckout =
        !path.isAbsolute(file) && !file.startsWith("..") && path.basename(file) === ".gitignore";
      const isTrash =
        inCheckout &&
        (adopted.has(path.normalize(file)) || (yield* rulesOf(file)).lines.has(Number(line)));
      (isTrash ? trash : precious).push(found);
    }
  }
  return { marked, trash, precious } satisfies IgnoredFiles;
});

/**
 * Which of `paths`, ignored in `root`, a checkout of `commitId` would ignore too, without tracking
 * anything there and with a folder to hold them. Reads only that commit, never a checkout of it.
 */
export const ignoredAtCommit = Effect.fn("IgnoredFiles.ignoredAtCommit")(function* (
  gitDir: string,
  commitId: string,
  root: string,
  paths: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const failed = (cause: unknown) =>
    new IgnoredFilesError({ detail: `Could not read the ignore rules of ${commitId}.`, cause });
  // Git reads rules from files, so this commit's `.gitignore` files go into an empty folder.
  const workTree = yield* fileSystem
    .makeTempDirectoryScoped({ prefix: "t3-ignore-rules-" })
    .pipe(Effect.mapError(failed));
  const index = yield* fileSystem
    .makeTempDirectoryScoped({ prefix: "t3-ignore-index-" })
    .pipe(Effect.mapError(failed));
  const checkout: CheckoutGit = {
    gitDir,
    workTree,
    env: { GIT_INDEX_FILE: path.join(index, "index") },
    alsoTracked: null,
  };
  yield* git(checkout, ["read-tree", commitId]);
  const tracked = (yield* git(checkout, ["ls-files", "-z"])).filter(Boolean);
  const files = new Set(tracked);
  const folders = new Set(["."]);
  for (const file of tracked)
    for (let at = path.dirname(file); !folders.has(at); at = path.dirname(at)) folders.add(at);
  yield* git(checkout, ["checkout-index", "--quiet", "-z", "--stdin"], {
    stdin: tracked
      .filter((file) => path.basename(file) === ".gitignore")
      .map((file) => `${file}\0`)
      .join(""),
  });
  const candidates: string[] = [];
  for (const entry of paths) {
    if (files.has(entry) || folders.has(entry) || !folders.has(path.dirname(entry))) continue;
    candidates.push(entry);
    // A rule that ends in a slash only matches a folder.
    const isFolder = yield* fileSystem.stat(path.join(root, entry)).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );
    const isLink = yield* fileSystem.readLink(path.join(root, entry)).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    yield* fileSystem
      .makeDirectory(path.join(workTree, isFolder && !isLink ? entry : path.dirname(entry)), {
        recursive: true,
      })
      .pipe(Effect.mapError(failed));
  }
  if (candidates.length === 0) return new Set<string>();
  const ignored = yield* git(checkout, ["check-ignore", "--no-index", "-z", "--stdin"], {
    stdin: candidates.map((entry) => `${entry}\0`).join(""),
    okExitCodes: [0, 1],
  });
  return new Set(ignored.filter(Boolean));
});

const sameBytes = async (left: string, right: string, size: number) => {
  const [a, b] = await Promise.all([NodeFSP.open(left, "r"), NodeFSP.open(right, "r")]).catch(
    () => [null, null] as const,
  );
  if (a === null || b === null) return false;
  try {
    // One byte more than the file, so that one read also shows its end.
    const length = Math.min(size + 1, COMPARE_CHUNK_BYTES);
    const buffers = [Buffer.allocUnsafe(length), Buffer.allocUnsafe(length)] as const;
    for (let position = 0; ;) {
      const [x, y] = await Promise.all([
        a.read(buffers[0], 0, length, position),
        b.read(buffers[1], 0, length, position),
      ]);
      if (x.bytesRead !== y.bytesRead) return false;
      if (x.bytesRead === 0) return true;
      if (buffers[0].compare(buffers[1], 0, y.bytesRead, 0, x.bytesRead) !== 0) return false;
      if (x.bytesRead < length) return true;
      position += x.bytesRead;
    }
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
};

export const identicalCopy = async (
  left: string,
  right: string,
  budget = { left: COMPARE_ENTRY_LIMIT },
) => {
  if (budget.left-- <= 0) return false;
  const [a, b] = await Promise.all([NodeFSP.lstat(left), NodeFSP.lstat(right)]);
  if (a.isSymbolicLink())
    return b.isSymbolicLink() && (await NodeFSP.readlink(left)) === (await NodeFSP.readlink(right));
  if (a.isFile())
    return (
      b.isFile() &&
      a.size === b.size &&
      ((a.ino === b.ino && a.dev === b.dev) || (await sameBytes(left, right, a.size)))
    );
  if (!a.isDirectory() || !b.isDirectory()) return false;
  const names = (await NodeFSP.readdir(left)).values();
  let same = true;
  // A few at a time: a folder can hold thousands of small files, and a mount answers each slowly.
  const worker = async () => {
    for (const name of names)
      if (!same || !(await identicalCopy(`${left}/${name}`, `${right}/${name}`, budget))) {
        same = false;
        return;
      }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return same;
};

/** The first of `precious` that `mainRoot` holds no identical copy of, or null. Doubt names one. */
export const firstWithoutCopy = Effect.fn("IgnoredFiles.firstWithoutCopy")(function* (
  root: string,
  mainRoot: string | null,
  precious: ReadonlyArray<IgnoredPath>,
) {
  const budget = { left: COMPARE_ENTRY_LIMIT };
  for (const entry of precious) {
    const same =
      mainRoot !== null &&
      (yield* Effect.promise(() =>
        identicalCopy(`${root}/${entry.path}`, `${mainRoot}/${entry.path}`, budget).catch(
          () => false,
        ),
      ));
    if (!same) return entry;
  }
  return null;
});

/**
 * Why a whole checkout must stay for its precious files, as `jw merge` decides it. Null where
 * nothing is marked as trash. `keepAny` also keeps one the main checkout has a copy of.
 */
export const preciousKeepReason = Effect.fn("IgnoredFiles.preciousKeepReason")(function* (
  root: string,
  mainRoot: string | null,
  files: IgnoredFiles,
  keepAny = false,
) {
  if (keepAny && files.precious[0] !== undefined)
    return `has ignored files (${files.precious[0].path})`;
  const entry = yield* firstWithoutCopy(root, mainRoot, files.precious);
  return entry === null
    ? null
    : `has an ignored file that the main checkout has no identical copy of (${entry.path}, ignored by ${entry.rule})`;
});

/**
 * A checkout for {@link listIgnoredFiles}, and the main checkout of its repository. Null for a
 * folder that is not the root of a checkout. Scoped: a jj workspace gets a temporary index.
 */
export const openCheckout = Effect.fn("IgnoredFiles.openCheckout")(function* (cwd: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const failed = (cause: unknown) =>
    new IgnoredFilesError({ detail: `Could not inspect the checkout at ${cwd}.`, cause });
  const root = yield* fileSystem.realPath(cwd).pipe(Effect.mapError(failed));
  const has = (name: string) =>
    fileSystem.exists(path.join(root, name)).pipe(Effect.orElseSucceed(() => false));

  if (yield* has(".jj")) {
    const driver = yield* JjVcsDriver.JjVcsDriver;
    const paths = yield* resolveJjRepoPaths(fileSystem, path, root).pipe(Effect.mapError(failed));
    const change = yield* driver.changeAt(root, "@").pipe(Effect.mapError(failed));
    if (paths.gitDir === null || change === null) return null;
    const temporary = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: "t3-ignored-files-" })
      .pipe(Effect.mapError(failed));
    const checkout: CheckoutGit = {
      gitDir: paths.gitDir,
      workTree: root,
      env: { GIT_INDEX_FILE: path.join(temporary, "index") },
      alsoTracked: change.parentCommitIds[0] ?? null,
    };
    yield* git(checkout, ["read-tree", change.commitId]);
    return {
      git: checkout,
      root,
      mainRoot: paths.mainWorkspaceRoot,
      isMain: !paths.isSecondaryWorkspace || root === paths.mainWorkspaceRoot,
      kind: "jj" as const,
    };
  }

  if (!(yield* has(".git"))) return null;
  const process = yield* VcsProcess.VcsProcess;
  const answer = yield* process
    .run({
      operation: OPERATION,
      command: "git",
      args: ["rev-parse", "--absolute-git-dir", "--git-common-dir", "--verify", "--quiet", "HEAD"],
      cwd: root,
      allowNonZeroExit: true,
    })
    .pipe(Effect.mapError(failed));
  const [gitDir, common, head] = answer.stdout.split("\n");
  if (!gitDir || !common) return null;
  const commonDir = path.resolve(root, common);
  const mainRoot = path.basename(commonDir) === ".git" ? path.dirname(commonDir) : null;
  return {
    git: { gitDir, workTree: root, alsoTracked: head || null } satisfies CheckoutGit,
    root,
    mainRoot,
    isMain: path.resolve(gitDir) === commonDir,
    kind: "git" as const,
  };
});

export type Checkout = NonNullable<Effect.Success<ReturnType<typeof openCheckout>>>;

/** Processes that run in `root` or name it, so its files may be in use. Null if that is unknown. */
export const processUsing = Effect.fn("IgnoredFiles.processUsing")(function* (root: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pids = yield* fileSystem.readDirectory("/proc").pipe(
    Effect.map((names) => names.filter((name) => /^\d+$/u.test(name))),
    Effect.option,
  );
  if (Option.isNone(pids) || pids.value.length === 0) return null;
  const isInside = (target: string) => target === root || target.startsWith(`${root}/`);
  const own = String(globalThis.process.pid);
  const users = yield* Effect.promise(async () => {
    for (const pid of pids.value) {
      if (pid === own) continue;
      const link = (name: string) => NodeFSP.readlink(`/proc/${pid}/${name}`).catch(() => "");
      const args = (await NodeFSP.readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).split(
        "\0",
      );
      // The process that serves a virtual workspace names its mount and never uses it.
      if (args[0]?.split("/").at(-1) === "jjfsd") continue;
      const named = args.some((arg) => {
        const at = arg.indexOf(root);
        return at >= 0 && !/^[\w.-]/u.test(arg.slice(at + root.length));
      });
      if (named || isInside(await link("cwd")) || isInside(await link("exe"))) return [pid];
      for (const fd of await NodeFSP.readdir(`/proc/${pid}/fd`).catch(() => [] as string[]))
        if (isInside(await link(`fd/${fd}`))) return [pid];
    }
    return [];
  });
  return users;
});
