import type { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import type { SQLWrapper } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import type { EffectSQLiteDoDatabase } from "drizzle-orm/effect-sqlite-do";
import { SQLiteDialect } from "drizzle-orm/sqlite-core";
import * as Effect from "effect/Effect";

/** The relay database: Drizzle over the relay Durable Object's SQLite storage. */
export type RelayDatabase = EffectSQLiteDoDatabase & {
  readonly $client: SqliteClient;
  /** Postgres-style raw statement, as the relay's domain modules call it. */
  readonly execute: (
    query: SQLWrapper,
  ) => Effect.Effect<ReadonlyArray<unknown>, EffectDrizzleQueryError>;
};

const dialect = new SQLiteDialect();
const ADVISORY_LOCK = /^\s*select\s+pg_advisory_xact_lock\s*\(/iu;

/**
 * Adds `execute` to a Durable Object Drizzle database. Every transaction holds the object's only
 * SQLite connection until it ends, so transactions already run one at a time and the domain
 * modules' Postgres advisory locks, which serialize only some of them, have nothing left to do.
 */
export const withExecute = (
  db: EffectSQLiteDoDatabase & { readonly $client: SqliteClient },
): RelayDatabase =>
  Object.assign(db, {
    execute: (query: SQLWrapper) =>
      ADVISORY_LOCK.test(dialect.sqlToQuery(query.getSQL()).sql)
        ? Effect.succeed([])
        : Effect.map(db.all(query), (rows): ReadonlyArray<unknown> => rows),
  });
