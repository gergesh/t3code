import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { DurableObjectState } from "@alchemy.run/cloudflare/Workers/DurableObjectState";
import { applySqlMigrations } from "@alchemy.run/cloudflare/Workers/SqlMigrationsApply";
import * as Drizzle from "@alchemy.run/drizzle/Cloudflare";
import * as Alchemy from "alchemy";
import type { DurableObjectStorage, DurableObjectTransaction } from "@cloudflare/workers-types";
import { drizzle } from "drizzle-orm/node-sqlite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as RelayDb from "../src/db.ts";
import { withExecute } from "../src/durable/relayDb.ts";

// Durable Object SQLite limits the relay must stay within.
const MAX_BOUND_PARAMETERS = 100;
const TRANSACTION_STATEMENT = /^\s*(?:begin|commit|end|rollback|savepoint|release)\b/iu;

const isBindable = (value: unknown) =>
  value === null ||
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "bigint" ||
  value instanceof ArrayBuffer ||
  ArrayBuffer.isView(value);

/** `ctx.storage` as a SQLite-backed Durable Object exposes it, over an in-memory database. */
const makeStorage = (database: NodeSqlite.DatabaseSync) => {
  let depth = 0;
  const exec = (query: string, ...bindings: Array<unknown>) => {
    if (TRANSACTION_STATEMENT.test(query)) {
      throw new Error("Durable Objects reject transaction statements; use storage.transaction()");
    }
    if (bindings.length > MAX_BOUND_PARAMETERS) {
      throw new Error(`too many SQL variables: ${bindings.length} > ${MAX_BOUND_PARAMETERS}`);
    }
    const unbindable = bindings.findIndex((value) => !isBindable(value));
    if (unbindable !== -1) {
      throw new Error(`Cannot bind ${typeof bindings[unbindable]} to SQL parameter ${unbindable}`);
    }
    const statement = database.prepare(query);
    statement.setReturnArrays(true);
    const columnNames = statement.columns().map((column) => column.name);
    const rows = statement.all(
      ...(bindings as Array<null | string | number | bigint>),
    ) as unknown as Array<Array<unknown>>;
    return {
      columnNames,
      raw: () => rows[Symbol.iterator](),
      toArray: () =>
        rows.map((row) => Object.fromEntries(columnNames.map((name, i) => [name, row[i]]))),
    };
  };

  const transaction = async <T>(closure: (txn: DurableObjectTransaction) => Promise<T>) => {
    const savepoint = `relay_txn_${depth++}`;
    database.exec(`SAVEPOINT ${savepoint}`);
    let rolledBack = false;
    const txn = {
      rollback: () => {
        rolledBack = true;
      },
    } as DurableObjectTransaction;
    try {
      const result = await closure(txn);
      if (rolledBack) database.exec(`ROLLBACK TO ${savepoint}`);
      database.exec(`RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      database.exec(`ROLLBACK TO ${savepoint}`);
      database.exec(`RELEASE ${savepoint}`);
      throw error;
    } finally {
      depth -= 1;
    }
  };

  const transactionSync = <T>(closure: () => T) => {
    const savepoint = `relay_txn_${depth++}`;
    database.exec(`SAVEPOINT ${savepoint}`);
    try {
      const result = closure();
      database.exec(`RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      database.exec(`ROLLBACK TO ${savepoint}`);
      database.exec(`RELEASE ${savepoint}`);
      throw error;
    } finally {
      depth -= 1;
    }
  };

  return { sql: { exec }, transaction, transactionSync } as unknown as DurableObjectStorage;
};

const sha256Hex = (text: string) =>
  Effect.promise(() =>
    globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  ).pipe(Effect.map((digest) => Buffer.from(digest).toString("hex")));

/** The last migration the first self-hosted Durable Object deploy shipped. */
export const DEPLOYED_BASELINE = "20261213020708_baseline";

const provideStorage = (storage: DurableObjectStorage) =>
  Effect.provideService(DurableObjectState, {
    raw: { storage },
  } as unknown as DurableObjectState["Service"]);
// Only Alchemy's deploy-time bindings read the runtime context.
const provideRuntimeContext = Effect.provideService(
  Alchemy.RuntimeContext,
  {} as Alchemy.BaseRuntimeContext,
);

/**
 * Applies `migrations/sqlite` the way a deployed object does: Alchemy's migrator, which records
 * each applied directory by name in `__alchemy_migrations` and skips names already recorded.
 */
export const applyMigrations = (
  sqlite: NodeSqlite.DatabaseSync,
  options?: { readonly through?: string },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const migrationsDir = yield* path.fromFileUrl(
      new URL("../migrations/sqlite/", import.meta.url),
    );
    const names = (yield* fs.readDirectory(migrationsDir))
      .toSorted()
      .filter((name) => options?.through === undefined || name <= options.through);
    const records = [];
    for (const name of names) {
      const sql = yield* fs.readFileString(path.join(migrationsDir, name, "migration.sql"));
      records.push({
        name,
        hash: yield* sha256Hex(sql),
        createdAtMillis: undefined,
        sql,
        statements: sql
          .split("--> statement-breakpoint")
          .map((statement) => statement.trim())
          .filter((statement) => statement.length > 0),
      });
    }
    yield* applySqlMigrations({
      _tag: "Cloudflare.SqlMigrations",
      table: "__alchemy_migrations",
      records,
    }).pipe(provideStorage(makeStorage(sqlite)), provideRuntimeContext);
  }).pipe(Effect.provide(NodeServices.layer), Effect.orDie);

let startAtDeployedBaseline = false;

/**
 * Databases this test file creates stop at {@link DEPLOYED_BASELINE}, like a Durable Object
 * deployed before the later migrations; the test applies the rest with {@link applyMigrations}.
 */
export const useDeployedBaseline = () => {
  startAtDeployedBaseline = true;
};

/**
 * Calls `listener` after each statement the database runs, before its rows reach the caller.
 * A listener that throws fails that statement, which is how stories lose a read or race one.
 */
export const afterStatement = (
  sqlite: NodeSqlite.DatabaseSync,
  listener: (sql: string) => void,
) => {
  const prepare = sqlite.prepare.bind(sqlite);
  sqlite.prepare = (query) => {
    const statement = prepare(query);
    const all = statement.all.bind(statement);
    statement.all = ((...bindings: Array<null | string | number | bigint>) => {
      const rows = all(...bindings);
      listener(query);
      return rows;
    }) as typeof statement.all;
    return statement;
  };
};

/**
 * The relay database as its Durable Object opens it, over migrated in-memory SQLite.
 * `db` seeds and reads rows directly, `sqlite` runs raw SQL, and `layer` provides `RelayDb` and
 * `RelayTransactions` through the same Drizzle and Effect SQL adapters production uses.
 */
export const makeSqliteRelayDb = Effect.gen(function* () {
  const sqlite = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(":memory:")),
    (database) => Effect.sync(() => database.close()),
  );
  yield* applyMigrations(
    sqlite,
    startAtDeployedBaseline ? { through: DEPLOYED_BASELINE } : undefined,
  );
  const storage = makeStorage(sqlite);
  const effectDb = withExecute(
    yield* Drizzle.DurableObject().pipe(provideStorage(storage), provideRuntimeContext),
  );
  const layerDb = Layer.succeed(RelayDb.RelayDb, effectDb);
  return {
    sqlite,
    db: drizzle({ client: sqlite }),
    effectDb,
    layer: Layer.merge(layerDb, RelayDb.RelayTransactions.layer.pipe(Layer.provide(layerDb))),
  };
});
