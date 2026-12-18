// oxlint-disable effecttsgo/node-builtin-import -- recursive directory watches and bounded directory walks need Node's native fs.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  MEDIA_LIBRARY_DEFAULT_FOLDERS,
  MEDIA_LIBRARY_MAX_FILES,
  MEDIA_LIBRARY_MAX_FOLDERS,
  MediaLibraryError,
  type MediaLibraryFile,
  type MediaLibrarySnapshot,
  type MediaProbeInput,
  type MediaProbeResult,
  type MediaThumbnailsInput,
  type MediaThumbnailsResult,
} from "@t3tools/contracts/mediaLibrary";
import { mediaLibraryKindForPath } from "@t3tools/shared/mediaLibrary";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Exit from "effect/Exit";

import { ProcessRunner } from "../processRunner.ts";
import { T3ProjectFileLoader } from "../project/T3ProjectFileLoader.ts";
import { WorkspacePaths } from "../workspace/WorkspacePaths.ts";

// A render folder holds hundreds of files; a source tree mistaken for one holds far more.
const MAX_ENTRIES_VISITED = 20_000;
const MAX_DEPTH = 8;
const STAT_CONCURRENCY = 32;
const CHANGE_DEBOUNCE = Duration.millis(400);
// Backs up the watches, which can miss a folder on a network drive or a platform without
// recursive watching.
const SAFETY_RESCAN = Duration.seconds(20);
const THUMBNAIL_WIDTH = 320;
const THUMBNAIL_CACHE_LIMIT = 400;
const FFMPEG_TIMEOUT = Duration.seconds(20);

export class MediaLibrary extends Context.Service<
  MediaLibrary,
  {
    /** The current library, then a new snapshot whenever it changes. */
    readonly changes: (cwd: string) => Stream.Stream<MediaLibrarySnapshot, MediaLibraryError>;
    readonly thumbnails: (
      input: MediaThumbnailsInput,
    ) => Effect.Effect<MediaThumbnailsResult, MediaLibraryError>;
    readonly probe: (input: MediaProbeInput) => Effect.Effect<MediaProbeResult, MediaLibraryError>;
  }
>()("t3/media/MediaLibrary") {}

interface Candidate {
  readonly relativePath: string;
  readonly absolutePath: string;
}

/** Folders written as `./out/`, `out\\renders` or `out` all mean the same workspace folder. */
export function normalizeMediaFolder(folder: string): string | null {
  const normalized = NodePath.posix.normalize(folder.trim().replaceAll("\\", "/"));
  const trimmed = normalized.replace(/^(\.\/)+/u, "").replace(/\/+$/u, "");
  if (trimmed === "" || trimmed === "." || trimmed.startsWith("../") || trimmed === "..") {
    return null;
  }
  return NodePath.posix.isAbsolute(trimmed) ? null : trimmed;
}

/** Walks one folder breadth first without following links, so nothing outside it is listed. */
async function walkMediaFolder(
  root: string,
  folder: string,
  budget: { visited: number },
): Promise<ReadonlyArray<Candidate>> {
  const found: Candidate[] = [];
  let level: ReadonlyArray<string> = [folder];
  for (let depth = 0; depth <= MAX_DEPTH && level.length > 0; depth += 1) {
    const next: string[] = [];
    for (const relativeDirectory of level) {
      const entries = await NodeFSP.readdir(NodePath.join(root, relativeDirectory), {
        withFileTypes: true,
      }).catch(() => []);
      for (const entry of entries) {
        if (budget.visited >= MAX_ENTRIES_VISITED) return found;
        budget.visited += 1;
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const relativePath = `${relativeDirectory}/${entry.name}`;
        if (entry.isDirectory()) next.push(relativePath);
        else if (entry.isFile() && mediaLibraryKindForPath(entry.name) !== null) {
          found.push({ relativePath, absolutePath: NodePath.join(root, relativePath) });
        }
      }
    }
    level = next;
  }
  return found;
}

async function statCandidates(
  candidates: ReadonlyArray<Candidate>,
): Promise<ReadonlyArray<MediaLibraryFile>> {
  const files: MediaLibraryFile[] = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < candidates.length) {
      const candidate = candidates[cursor++]!;
      const info = await NodeFSP.stat(candidate.absolutePath).catch(() => null);
      const kind = mediaLibraryKindForPath(candidate.relativePath);
      if (info === null || !info.isFile() || kind === null) continue;
      files.push({
        path: candidate.relativePath,
        kind,
        sizeBytes: info.size,
        modifiedAtMs: Math.round(info.mtimeMs),
        fingerprint: `${info.size.toString(36)}-${Math.round(info.mtimeMs).toString(36)}`,
      });
    }
  };
  await Promise.all(Array.from({ length: STAT_CONCURRENCY }, worker));
  return files;
}

interface FfprobeOutput {
  readonly streams?: ReadonlyArray<{
    readonly width?: number;
    readonly height?: number;
    readonly avg_frame_rate?: string;
    readonly r_frame_rate?: string;
  }>;
  readonly format?: { readonly duration?: string };
}

const frameRate = (value: string | undefined) => {
  const [numerator, denominator] = (value ?? "").split("/").map(Number);
  return numerator && denominator ? numerator / denominator : null;
};

/** Null when ffprobe printed something other than its JSON. */
export function parseProbeOutput(stdout: string): MediaProbeResult | null {
  let parsed: FfprobeOutput;
  try {
    parsed = JSON.parse(stdout) as FfprobeOutput;
  } catch {
    return null;
  }
  const stream = parsed.streams?.[0];
  const duration = Number(parsed.format?.duration);
  const fps = frameRate(stream?.avg_frame_rate) ?? frameRate(stream?.r_frame_rate);
  return {
    durationSeconds: Number.isFinite(duration) ? duration : null,
    framesPerSecond: fps !== null && fps > 0 && fps < 1000 ? fps : null,
    width: stream?.width ?? null,
    height: stream?.height ?? null,
  };
}

const snapshotKey = (snapshot: MediaLibrarySnapshot) => JSON.stringify(snapshot);
const watchKey = (existing: ReadonlyArray<string>, folders: ReadonlyArray<string>) =>
  JSON.stringify([existing, folders]);

const make = Effect.gen(function* () {
  const workspacePaths = yield* WorkspacePaths;
  const projectFiles = yield* T3ProjectFileLoader;
  const processRunner = yield* ProcessRunner;

  const toError = (message: string) => (cause: unknown) =>
    new MediaLibraryError({ message, cause });

  const normalizeRoot = (cwd: string) =>
    workspacePaths
      .normalizeWorkspaceRoot(cwd)
      .pipe(Effect.mapError(toError("The project folder is not available.")));

  const configuredFolders = Effect.fn("MediaLibrary.configuredFolders")(function* (root: string) {
    const file = yield* projectFiles.load(root);
    const configured = Option.getOrUndefined(Option.map(file, (value) => value.mediaFolders));
    const raw = configured && configured.length > 0 ? configured : MEDIA_LIBRARY_DEFAULT_FOLDERS;
    const folders = new Set<string>();
    for (const folder of raw) {
      const normalized = normalizeMediaFolder(folder);
      if (normalized !== null) folders.add(normalized);
    }
    return [...folders].slice(0, MEDIA_LIBRARY_MAX_FOLDERS);
  });

  /** Existing folders only, and only those that really live under the root once links resolve. */
  const existingFolders = (root: string, folders: ReadonlyArray<string>) =>
    Effect.promise(async () => {
      const realRoot = await NodeFSP.realpath(root).catch(() => null);
      if (realRoot === null) return [];
      const existing: string[] = [];
      for (const folder of folders) {
        const real = await NodeFSP.realpath(NodePath.join(root, folder)).catch(() => null);
        if (real === null || !real.startsWith(realRoot + NodePath.sep)) continue;
        const info = await NodeFSP.stat(real).catch(() => null);
        if (info?.isDirectory()) existing.push(folder);
      }
      return existing;
    });

  const scan = Effect.fn("MediaLibrary.scan")(function* (root: string) {
    const folders = yield* configuredFolders(root);
    const existing = yield* existingFolders(root, folders);
    const files = yield* Effect.promise(async () => {
      const budget = { visited: 0 };
      const candidates = new Map<string, Candidate>();
      for (const folder of existing) {
        for (const candidate of await walkMediaFolder(root, folder, budget)) {
          candidates.set(candidate.relativePath, candidate);
        }
      }
      return statCandidates([...candidates.values()]);
    });
    const newestFirst = files.toSorted(
      (a, b) => b.modifiedAtMs - a.modifiedAtMs || a.path.localeCompare(b.path),
    );
    const snapshot: MediaLibrarySnapshot = {
      folders,
      files: newestFirst.slice(0, MEDIA_LIBRARY_MAX_FILES),
      truncated: newestFirst.length > MEDIA_LIBRARY_MAX_FILES,
    };
    return { snapshot, existing };
  });

  const changes: MediaLibrary["Service"]["changes"] = (cwd) =>
    Stream.callback<MediaLibrarySnapshot, MediaLibraryError>((queue) =>
      Effect.gen(function* () {
        const root = yield* normalizeRoot(cwd);
        const kicks = yield* Queue.sliding<void>(1);
        const kick = () => Queue.offerUnsafe(kicks, undefined);

        // A closed scope cannot take new watches, so each set of watches gets a scope of its own.
        let watchScope = yield* Scope.make("sequential");
        yield* Effect.addFinalizer(() => Scope.close(watchScope, Exit.void));
        let watched = "";
        const installWatches = Effect.fn("MediaLibrary.installWatches")(function* (
          existing: ReadonlyArray<string>,
          folders: ReadonlyArray<string>,
        ) {
          const key = watchKey(existing, folders);
          if (key === watched) return;
          watched = key;
          yield* Scope.close(watchScope, Exit.void);
          watchScope = yield* Scope.make("sequential");
          const topLevel = new Set(
            folders.map((folder) => folder.split("/", 1)[0]!).concat("t3.json"),
          );
          const open = (directory: string, recursive: boolean, onlyTopLevel: boolean) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                try {
                  const watcher = NodeFS.watch(directory, { recursive }, (_event, filename) => {
                    if (
                      onlyTopLevel &&
                      filename !== null &&
                      !topLevel.has(String(filename).split(/[\\/]/u, 1)[0]!)
                    ) {
                      return;
                    }
                    kick();
                  });
                  // A watch that errors is not worth a failed stream: the safety rescan covers it.
                  watcher.on("error", () => watcher.close());
                  return watcher;
                } catch {
                  return null;
                }
              }),
              (watcher) => Effect.sync(() => watcher?.close()),
            );
          // Watches a folder that may appear later, and a t3.json that names other folders.
          yield* Scope.provide(open(root, false, true), watchScope);
          for (const folder of existing) {
            yield* Scope.provide(open(NodePath.join(root, folder), true, false), watchScope);
          }
        });

        let last = "";
        const emit = Effect.gen(function* () {
          const { snapshot, existing } = yield* scan(root);
          yield* installWatches(existing, snapshot.folders);
          const serialized = snapshotKey(snapshot);
          if (serialized === last) return;
          last = serialized;
          yield* Queue.offer(queue, snapshot);
        });

        yield* emit;
        yield* Effect.forkScoped(
          Effect.forever(
            Queue.take(kicks).pipe(
              Effect.andThen(Effect.sleep(CHANGE_DEBOUNCE)),
              Effect.andThen(Queue.clear(kicks)),
              Effect.andThen(emit),
            ),
          ),
        );
        yield* Effect.forkScoped(
          Effect.forever(Effect.sleep(SAFETY_RESCAN).pipe(Effect.andThen(Effect.sync(kick)))),
        );
      }).pipe(
        Effect.catchCause((cause) => Queue.failCause(queue, cause as never).pipe(Effect.asVoid)),
      ),
    );

  const resolveFile = Effect.fn("MediaLibrary.resolveFile")(function* (
    cwd: string,
    relativePath: string,
  ) {
    const root = yield* normalizeRoot(cwd);
    const resolved = yield* workspacePaths
      .resolveRelativePathWithinRoot({ workspaceRoot: root, relativePath })
      .pipe(Effect.mapError(toError("The file is outside the project folder.")));
    const realRoot = yield* Effect.promise(() => NodeFSP.realpath(root).catch(() => root));
    const real = yield* Effect.promise(() =>
      NodeFSP.realpath(resolved.absolutePath).catch(() => null),
    );
    if (real === null || !real.startsWith(realRoot + NodePath.sep)) {
      return yield* new MediaLibraryError({ message: "The file is not available." });
    }
    return real;
  });

  const run = (command: string, args: ReadonlyArray<string>) =>
    processRunner.run({ command, args, timeout: FFMPEG_TIMEOUT, maxOutputBytes: 1024 * 1024 }).pipe(
      Effect.map((output) => (output.code === 0 ? output : null)),
      Effect.orElseSucceed(() => null),
    );

  const thumbnailCache = new Map<string, string | null>();
  const cacheThumbnail = (key: string, value: string | null) => {
    if (thumbnailCache.size >= THUMBNAIL_CACHE_LIMIT) {
      const oldest = thumbnailCache.keys().next().value;
      if (oldest !== undefined) thumbnailCache.delete(oldest);
    }
    thumbnailCache.set(key, value);
  };

  const readPoster = (path: string) =>
    Effect.promise(async () => {
      const bytes = await NodeFSP.readFile(path).catch(() => null);
      return bytes === null || bytes.length === 0
        ? null
        : `data:image/jpeg;base64,${bytes.toString("base64")}`;
    });

  const makePoster = Effect.fn("MediaLibrary.makePoster")(function* (
    absolutePath: string,
    info: NodeFS.Stats,
  ) {
    const key = `${absolutePath}|${info.size}|${Math.round(info.mtimeMs)}`;
    const cached = thumbnailCache.get(key);
    if (cached !== undefined) return cached;
    const directory = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-media-")),
    );
    const output = NodePath.join(directory, "poster.jpg");
    const frameAt = (seek: ReadonlyArray<string>) =>
      run("ffmpeg", [
        "-nostdin",
        "-v",
        "error",
        ...seek,
        "-i",
        absolutePath,
        "-frames:v",
        "1",
        "-vf",
        `scale=${THUMBNAIL_WIDTH}:-2`,
        "-q:v",
        "5",
        "-y",
        output,
      ]).pipe(Effect.andThen(readPoster(output)));
    // Past a black first frame, but a clip shorter than the seek still gets its first frame.
    const dataUrl = (yield* frameAt(["-ss", "0.5"])) ?? (yield* frameAt([]));
    yield* Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true }));
    cacheThumbnail(key, dataUrl);
    return dataUrl;
  });

  const thumbnails: MediaLibrary["Service"]["thumbnails"] = Effect.fn("MediaLibrary.thumbnails")(
    function* (input) {
      const results = yield* Effect.forEach(
        input.paths,
        (relativePath) =>
          Effect.gen(function* () {
            if (mediaLibraryKindForPath(relativePath) === null) {
              return { path: relativePath, dataUrl: null };
            }
            const absolutePath = yield* resolveFile(input.cwd, relativePath);
            const info = yield* Effect.promise(() => NodeFSP.stat(absolutePath).catch(() => null));
            if (info === null) return { path: relativePath, dataUrl: null };
            return { path: relativePath, dataUrl: yield* makePoster(absolutePath, info) };
          }).pipe(Effect.orElseSucceed(() => ({ path: relativePath, dataUrl: null }))),
        { concurrency: 2 },
      );
      return { thumbnails: results };
    },
  );

  const probe: MediaLibrary["Service"]["probe"] = Effect.fn("MediaLibrary.probe")(
    function* (input) {
      const absolutePath = yield* resolveFile(input.cwd, input.path);
      const output = yield* run("ffprobe", [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,avg_frame_rate,r_frame_rate:format=duration",
        "-of",
        "json",
        absolutePath,
      ]);
      const empty: MediaProbeResult = {
        durationSeconds: null,
        framesPerSecond: null,
        width: null,
        height: null,
      };
      if (output === null) return empty;
      return parseProbeOutput(output.stdout) ?? empty;
    },
  );

  return MediaLibrary.of({ changes, thumbnails, probe });
});

export const layer = Layer.effect(MediaLibrary, make);
