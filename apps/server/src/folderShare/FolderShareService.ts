import {
  FOLDER_SHARE_LIMIT,
  FOLDER_SHARE_ROUTE_PREFIX,
  FolderListError,
  type FolderListInput,
  type FolderListResult,
  type FolderShare,
  FolderShareError,
  type FolderShareCreateInput,
  type FolderShareCreateResult,
} from "@t3tools/contracts/folderShare";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { base64UrlEncode } from "../auth/utils.ts";
import * as ServerConfig from "../config.ts";
import { isFilesystemRoot } from "../worktreesDirectory.ts";
import { makeFolderLister, type FolderPage } from "./FolderBrowser.ts";
import { isHiddenName, isWithin, parseSharePath } from "./folderPaths.ts";

const STORE_FILE = "folder-shares.json";
const TOKEN_BYTES = 32;
const ID_BYTES = 9;

/** The token is never stored: a read of this file cannot open a link. */
const StoredShare = Schema.Struct({
  id: Schema.String,
  tokenHash: Schema.String,
  path: Schema.String,
  name: Schema.String,
  createdAt: Schema.Number,
  expiresAt: Schema.NullOr(Schema.Number),
});
type StoredShare = typeof StoredShare.Type;

const StoreFile = Schema.Struct({ version: Schema.Literal(1), shares: Schema.Array(StoredShare) });
const decodeStore = Schema.decodeUnknownOption(Schema.fromJsonString(StoreFile));
const encodeStore = Schema.encodeEffect(Schema.fromJsonString(StoreFile));

const publicShare = ({ id, path, name, createdAt, expiresAt }: StoredShare): FolderShare => ({
  id,
  path,
  name,
  createdAt,
  expiresAt,
});

/** What a request for one path under a live share resolved to. Paths are symlink-resolved. */
export interface SharedPath {
  readonly share: StoredShare;
  readonly real: string;
  readonly kind: "file" | "directory";
}

export class FolderShareService extends Context.Service<
  FolderShareService,
  {
    /** Lists any host folder for the owner. Hidden entries only when asked. */
    readonly browse: (input: FolderListInput) => Effect.Effect<FolderListResult, FolderListError>;
    readonly create: (
      input: FolderShareCreateInput,
    ) => Effect.Effect<FolderShareCreateResult, FolderShareError>;
    readonly list: Effect.Effect<ReadonlyArray<FolderShare>>;
    /** The link stops working at once and for good. */
    readonly revoke: (id: string) => Effect.Effect<void, FolderShareError>;
    /**
     * The share a token opens, or none when it is unknown, revoked or expired. Callers answer all
     * three the same way.
     */
    readonly open: (token: string) => Effect.Effect<Option.Option<StoredShare>>;
    /**
     * What `relativePath` names under the token's share. None unless it is a file or folder that
     * resolves, after links, to somewhere inside the shared folder and is not hidden.
     */
    readonly resolve: (
      token: string,
      relativePath: string,
    ) => Effect.Effect<Option.Option<SharedPath>>;
    /** One page of a shared folder, as the guest's page reads it. */
    readonly listShared: (
      shared: SharedPath,
      page: Omit<FolderPage, "showHidden">,
    ) => Effect.Effect<Option.Option<FolderListResultForShare>>;
  }
>()("t3/folderShare/FolderShareService") {}

type FolderListResultForShare = FolderListResult["listing"];

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const home = yield* HostProcess.HomeDirectory;
  const storePath = path.join(config.stateDir, STORE_FILE);
  const writeLock = yield* Semaphore.make(1);
  const listFolder = yield* makeFolderLister;

  const hashToken = (token: string) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(token));

  const loaded = yield* fs.readFileString(storePath).pipe(
    Effect.map(decodeStore),
    Effect.orElseSucceed(() => Option.none<typeof StoreFile.Type>()),
  );
  let shares = new Map<string, StoredShare>(
    Option.match(loaded, {
      onNone: () => [],
      onSome: (file) => file.shares.map((share) => [share.id, share] as const),
    }),
  );

  const persist = Effect.fn("FolderShareService.persist")(
    function* (next: Map<string, StoredShare>) {
      const temporary = `${storePath}.${yield* random.uuidV4()}.tmp`;
      yield* fs.makeDirectory(config.stateDir, { recursive: true });
      yield* fs.writeFileString(
        temporary,
        yield* encodeStore({ version: 1, shares: [...next.values()] }),
        { mode: 0o600 },
      );
      yield* fs.rename(temporary, storePath);
      shares = next;
    },
    Effect.mapError(
      // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error that carries only a reason code clients match on
      () => new FolderShareError({ reason: "store_failed" }),
    ),
  );

  const now = Clock.currentTimeMillis;
  const isLive = (share: StoredShare, at: number) =>
    share.expiresAt === null || share.expiresAt > at;

  const resolveRealDirectory = Effect.fn("FolderShareService.resolveRealDirectory")(function* (
    requested: string,
  ) {
    const real = yield* fs.realPath(path.resolve(expandHomePath(requested, home)));
    const info = yield* fs.stat(real);
    return { real, isDirectory: info.type === "Directory" };
  });

  const browse: FolderShareService["Service"]["browse"] = Effect.fn("FolderShareService.browse")(
    function* (input) {
      const resolved = yield* resolveRealDirectory(input.path).pipe(
        // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error that carries only a reason code clients match on
        Effect.mapError(() => new FolderListError({ reason: "not_found" })),
      );
      if (!resolved.isDirectory) return yield* new FolderListError({ reason: "not_a_directory" });
      const listing = yield* listFolder(resolved.real, {
        showHidden: input.showHidden ?? false,
        sort: input.sort,
        direction: input.direction,
        cursor: input.cursor,
        limit: input.limit,
      });
      const parent = path.dirname(resolved.real);
      return { path: resolved.real, parentPath: parent === resolved.real ? null : parent, listing };
    },
  );

  const create: FolderShareService["Service"]["create"] = Effect.fn("FolderShareService.create")(
    function* (input) {
      const resolved = yield* resolveRealDirectory(input.path).pipe(
        // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error that carries only a reason code clients match on
        Effect.mapError(() => new FolderShareError({ reason: "not_found" })),
      );
      if (!resolved.isDirectory || isFilesystemRoot(resolved.real, path)) {
        return yield* new FolderShareError({ reason: "not_a_directory" });
      }
      // Readable now, not only listed: a folder the server cannot open would give guests an error page.
      yield* fs.readDirectory(resolved.real).pipe(
        // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error that carries only a reason code clients match on
        Effect.mapError(() => new FolderShareError({ reason: "unreadable" })),
      );
      const token = base64UrlEncode(yield* random.randomBytes(TOKEN_BYTES));
      const id = base64UrlEncode(yield* random.randomBytes(ID_BYTES));
      const createdAt = yield* now;
      const share: StoredShare = {
        id,
        tokenHash: yield* hashToken(token),
        path: resolved.real,
        name: path.basename(resolved.real) || resolved.real,
        createdAt,
        expiresAt: input.expiresInMs === undefined ? null : createdAt + input.expiresInMs,
      };
      yield* writeLock.withPermits(1)(
        Effect.gen(function* () {
          // Expired links are dropped only when the store is full, so Settings still lists them.
          const next =
            shares.size < FOLDER_SHARE_LIMIT
              ? new Map(shares)
              : new Map([...shares].filter(([, existing]) => isLive(existing, createdAt)));
          if (next.size >= FOLDER_SHARE_LIMIT) {
            return yield* new FolderShareError({ reason: "too_many" });
          }
          next.set(id, share);
          yield* persist(next);
        }),
      );
      return { share: publicShare(share), urlPath: `${FOLDER_SHARE_ROUTE_PREFIX}/${token}/` };
    },
  );

  const list = Effect.sync(() =>
    [...shares.values()].toSorted((a, b) => b.createdAt - a.createdAt).map(publicShare),
  );

  const revoke: FolderShareService["Service"]["revoke"] = Effect.fn("FolderShareService.revoke")(
    function* (id) {
      yield* writeLock.withPermits(1)(
        Effect.gen(function* () {
          if (!shares.has(id)) return yield* new FolderShareError({ reason: "unknown_share" });
          const next = new Map(shares);
          next.delete(id);
          yield* persist(next);
        }),
      );
    },
  );

  const open: FolderShareService["Service"]["open"] = Effect.fn("FolderShareService.open")(
    function* (token) {
      if (token.length === 0 || token.length > 128) return Option.none();
      const tokenHash = yield* hashToken(token);
      const at = yield* now;
      for (const share of shares.values()) {
        if (share.tokenHash === tokenHash) {
          return isLive(share, at) ? Option.some(share) : Option.none();
        }
      }
      return Option.none();
    },
  );

  const resolve: FolderShareService["Service"]["resolve"] = Effect.fn("FolderShareService.resolve")(
    function* (token, relativePath) {
      const share = yield* open(token);
      const segments = parseSharePath(relativePath);
      if (Option.isNone(share) || segments === null) return Option.none();
      const root = share.value.path;
      return yield* Effect.gen(function* () {
        // The root is checked each time: a folder swapped for a link elsewhere is no longer shared.
        if ((yield* fs.realPath(root)) !== root) return Option.none();
        const real = yield* fs.realPath(path.join(root, ...segments));
        if (!isWithin(path, real, root)) return Option.none();
        // A link to a hidden file would otherwise serve what its own name hides.
        if (path.relative(root, real).split(path.sep).some(isHiddenName)) return Option.none();
        const info = yield* fs.stat(real);
        if (info.type !== "File" && info.type !== "Directory") return Option.none();
        return Option.some<SharedPath>({
          share: share.value,
          real,
          kind: info.type === "File" ? "file" : "directory",
        });
      }).pipe(Effect.orElseSucceed(() => Option.none<SharedPath>()));
    },
  );

  const listShared: FolderShareService["Service"]["listShared"] = Effect.fn(
    "FolderShareService.listShared",
  )(function* (shared, page) {
    if (shared.kind !== "directory") return Option.none();
    return yield* listFolder(shared.real, { ...page, showHidden: false }, shared.share.path).pipe(
      Effect.asSome,
      Effect.orElseSucceed(() => Option.none()),
    );
  });

  return { browse, create, list, revoke, open, resolve, listShared };
});

export const layer = Layer.effect(FolderShareService, make);
