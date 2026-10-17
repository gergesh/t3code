import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import type { VcsDriverKind, VcsError, VcsRepositoryIdentity } from "@t3tools/contracts";
import { VcsUnsupportedOperationError } from "@t3tools/contracts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as JjVcsDriver from "./JjVcsDriver.ts";
import { jjBrokenReason, JJ_LINKED_GIT_WORKTREE_UNSUPPORTED_REASON } from "./JjAvailability.ts";
import { findVcsMarkerRoot, isBareGitRepository, isGitLinkedWorktree } from "./JjRepo.ts";
import * as VcsProjectConfig from "./VcsProjectConfig.ts";
import * as VcsDriver from "./VcsDriver.ts";

const DETECTION_CACHE_CAPACITY = 2_048;
// Cached hits still stat disk, so the TTL bounds only undetectable changes.
const DETECTION_CACHE_TTL = Duration.minutes(5);

export interface VcsDriverResolveInput {
  readonly cwd: string;
  readonly requestedKind?: VcsDriverKind | "auto";
  /** Only detect jj candidates; callers retain their original Git path otherwise. */
  readonly jjOnly?: boolean;
}

export interface VcsDriverHandle {
  readonly kind: VcsDriverKind;
  readonly repository: VcsRepositoryIdentity;
  readonly driver: VcsDriver.VcsDriver["Service"];
  readonly notice?: string;
}

export class VcsDriverRegistry extends Context.Service<
  VcsDriverRegistry,
  {
    readonly get: (kind: VcsDriverKind) => Effect.Effect<VcsDriver.VcsDriver["Service"], VcsError>;
    readonly detect: (
      input: VcsDriverResolveInput,
    ) => Effect.Effect<VcsDriverHandle | null, VcsError>;
    readonly resolve: (input: VcsDriverResolveInput) => Effect.Effect<VcsDriverHandle, VcsError>;
  }
>()("t3/vcs/VcsDriverRegistry") {}

function detectionCacheKey(cwd: string, kind: VcsDriverKind): string {
  return `${kind}\0${cwd}`;
}

function parseDetectionCacheKey(key: string): {
  readonly cwd: string;
  readonly kind: VcsDriverKind;
} {
  const separatorIndex = key.indexOf("\0");
  return {
    kind: key.slice(0, separatorIndex) as VcsDriverKind,
    cwd: key.slice(separatorIndex + 1),
  };
}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectConfig = yield* VcsProjectConfig.VcsProjectConfig;
  const git = yield* GitVcsDriver.makeVcsDriver;
  const jj = yield* JjVcsDriver.JjVcsDriver;
  const drivers: Partial<Record<VcsDriverKind, VcsDriver.VcsDriver["Service"]>> = {
    git,
    jj,
  };

  const get: VcsDriverRegistry["Service"]["get"] = (kind) => {
    const driver = drivers[kind];
    if (!driver) {
      return Effect.fail(
        new VcsUnsupportedOperationError({
          operation: "VcsDriverRegistry.get",
          kind,
          detail: `No ${kind} VCS driver is registered.`,
        }),
      );
    }
    return Effect.succeed(driver);
  };

  const detectWithDriver = Effect.fn("VcsDriverRegistry.detectWithDriver")(function* (
    kind: VcsDriverKind,
    driver: VcsDriver.VcsDriver["Service"],
    cwd: string,
  ) {
    // Status, review and source control show a repository Git cannot read as none at all.
    // Checkpoints need the failure, so CheckpointStore asks the driver directly.
    const repository = yield* driver.detectRepository(cwd).pipe(
      Effect.catchTags({
        VcsProcessExitError: (error) =>
          error.operation === GitVcsDriver.WORK_TREE_PROBE_OPERATION
            ? Effect.succeed(null)
            : Effect.fail(error),
      }),
    );
    if (!repository) {
      return null;
    }
    return {
      kind,
      repository,
      driver,
    } satisfies VcsDriverHandle;
  });

  // jj detection is marker-based and the nearest `.jj` wins over a `.git` beside it, so
  // auto-detection picks the kind up front and shares the cache entry of an explicit probe.
  const detectionKind = (cwd: string, requestedKind: VcsDriverKind | "auto") =>
    requestedKind === "auto" || requestedKind === "unknown"
      ? findVcsMarkerRoot(fileSystem, path, cwd).pipe(
          Effect.map((marker): VcsDriverKind => (marker?.marker === "jj" ? "jj" : "git")),
        )
      : Effect.succeed(requestedKind);

  const selectAvailableDriver = Effect.fn("VcsDriverRegistry.selectAvailableDriver")(function* (
    handle: VcsDriverHandle | null,
    input: VcsDriverResolveInput,
  ) {
    if (
      !handle ||
      handle.kind !== "jj" ||
      (input.requestedKind && input.requestedKind !== "auto" && input.requestedKind !== "unknown")
    ) {
      return handle;
    }
    const paths = yield* jj
      .repoPaths(handle.repository.rootPath)
      .pipe(Effect.orElseSucceed(() => null));
    // Keep the detected jj handle so status can expose its unsupported reason.
    if (paths === null) return handle;
    const linkedGitWorktree =
      !paths.isSecondaryWorkspace &&
      paths.gitDir === null &&
      (yield* isGitLinkedWorktree(fileSystem, path, paths.workspaceRoot));
    let notice: string;
    if (linkedGitWorktree) {
      notice = `${JJ_LINKED_GIT_WORKTREE_UNSUPPORTED_REASON} Using Git for this repository.`;
    } else {
      const installation = yield* jj.availability(handle.repository.rootPath);
      if (installation._tag === "available") return handle;
      notice =
        installation._tag === "missing"
          ? "Jujutsu was not found on the server’s PATH. Using Git for this colocated repository."
          : installation._tag === "broken"
            ? `${jjBrokenReason(installation.detail)} Using Git for this colocated repository.`
            : `Jujutsu ${installation.version} is too old. Using Git for this colocated repository.`;
    }
    if (linkedGitWorktree || paths.gitDir !== null) {
      const fallback = yield* detect({ cwd: paths.workspaceRoot, requestedKind: "git" });
      const gitRoot = fallback
        ? yield* fileSystem
            .realPath(fallback.repository.rootPath)
            .pipe(Effect.orElseSucceed(() => null))
        : null;
      if (fallback && gitRoot === paths.workspaceRoot) {
        return {
          ...fallback,
          notice:
            notice +
            (linkedGitWorktree
              ? ""
              : " Git HEAD may be detached: commits won't be on a branch; push needs a branch."),
        };
      }
    }
    return handle;
  });

  // Symlinks can put cwd outside root; then inspect cwd alone.
  const foldersBelowRoot = (cwd: string, rootPath: string) => {
    const relative = path.relative(path.resolve(rootPath), path.resolve(cwd));
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return [cwd];
    }
    return Array.from(
      { length: relative === "" ? 1 : relative.split(path.sep).length + 1 },
      (_, levelsUp) => path.resolve(cwd, ...Array<string>(levelsUp).fill("..")),
    );
  };

  const readDiskState = (cwd: string, repository: VcsRepositoryIdentity) =>
    Effect.all({
      markerEntries: Effect.forEach(foldersBelowRoot(cwd, repository.rootPath), (folder) =>
        Effect.all([
          fileSystem.exists(path.join(folder, ".git")),
          fileSystem.exists(path.join(folder, ".jj")),
          isBareGitRepository(fileSystem, path, folder),
        ]),
      ).pipe(Effect.map((entries) => entries.flat())),
      repositoryOnDisk: Effect.forEach(
        repository.metadataPath === null
          ? [cwd]
          : [cwd, path.resolve(cwd, repository.metadataPath)],
        (target) => fileSystem.exists(target),
      ).pipe(Effect.map((results) => results.every(Boolean))),
    }).pipe(Effect.orElseSucceed(() => null));

  const detectionCache = yield* Cache.makeWith<
    string,
    { readonly handle: VcsDriverHandle; readonly markerEntries: ReadonlyArray<boolean> } | null,
    VcsError
  >(
    (key) =>
      Effect.gen(function* () {
        const { cwd, kind } = parseDetectionCacheKey(key);
        const handle = yield* detectWithDriver(kind, yield* get(kind), cwd);
        if (handle === null) return null;
        const disk = yield* readDiskState(cwd, handle.repository);
        return { handle, markerEntries: disk?.markerEntries ?? [] };
      }),
    {
      capacity: DETECTION_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (detected) => (detected === null ? Duration.zero : DETECTION_CACHE_TTL),
        onFailure: () => Duration.zero,
      }),
    },
  );

  const detect: VcsDriverRegistry["Service"]["detect"] = Effect.fn("VcsDriverRegistry.detect")(
    function* (input) {
      if (input.jjOnly && (yield* findVcsMarkerRoot(fileSystem, path, input.cwd))?.marker !== "jj")
        return null;
      const requestedKind = yield* projectConfig.resolveKind(input);
      if (input.jjOnly && requestedKind === "git") return null;
      const key = detectionCacheKey(input.cwd, yield* detectionKind(input.cwd, requestedKind));
      const cached = yield* Cache.get(detectionCache, key);
      if (cached === null) return null;
      const disk = yield* readDiskState(input.cwd, cached.handle.repository);
      if (
        disk?.repositoryOnDisk &&
        disk.markerEntries.length === cached.markerEntries.length &&
        disk.markerEntries.every((exists, index) => exists === cached.markerEntries[index])
      ) {
        return yield* selectAvailableDriver(cached.handle, { ...input, requestedKind });
      }
      yield* Cache.invalidate(detectionCache, key);
      return yield* selectAvailableDriver((yield* Cache.get(detectionCache, key))?.handle ?? null, {
        ...input,
        requestedKind,
      });
    },
  );

  // Like an unreadable one, a work tree Git redirects elsewhere reads as none; resolve says why.
  const detectOrNone: VcsDriverRegistry["Service"]["detect"] = (input) =>
    detect(input).pipe(
      Effect.catchTags({ VcsRepositoryDetectionError: () => Effect.succeed(null) }),
    );

  const resolve: VcsDriverRegistry["Service"]["resolve"] = Effect.fn("VcsDriverRegistry.resolve")(
    function* (input) {
      const detected = yield* detect(input);
      if (detected) {
        return detected;
      }

      const requestedKind = input.requestedKind ?? "auto";
      return yield* new VcsUnsupportedOperationError({
        operation: "VcsDriverRegistry.resolve",
        kind: requestedKind === "auto" ? "unknown" : requestedKind,
        detail:
          requestedKind === "auto"
            ? `No supported VCS repository was detected at ${input.cwd}.`
            : `No ${requestedKind} repository was detected at ${input.cwd}.`,
      });
    },
  );

  return VcsDriverRegistry.of({
    get,
    detect: detectOrNone,
    resolve,
  });
});

export const layer = Layer.effect(VcsDriverRegistry, make).pipe(
  Layer.provide(JjVcsDriver.layer),
  Layer.provide(VcsProjectConfig.layer),
);
