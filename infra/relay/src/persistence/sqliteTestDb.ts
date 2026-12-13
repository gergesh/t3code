import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { drizzle } from "drizzle-orm/node-sqlite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as RelayDb from "../db.ts";

// Production builders are Effects; node:sqlite's are promises, so each one becomes an Effect when yielded.
const asEffects = (value: object): unknown =>
  new Proxy(value, {
    get(target, key) {
      if (key === Symbol.iterator) {
        return () => Effect.promise(() => target as PromiseLike<unknown>)[Symbol.iterator]();
      }
      const member: unknown = Reflect.get(target, key);
      if (typeof member !== "function") return member;
      return (...args: Array<unknown>) => {
        const result: unknown = member.apply(target, args);
        return typeof result === "object" && result !== null ? asEffects(result) : result;
      };
    },
  });

/** A migrated in-memory SQLite; `db` seeds and reads rows, `layer` provides it as RelayDb. */
export const makeSqliteRelayDb = Effect.gen(function* () {
  const sqlite = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(":memory:")),
    (client) => Effect.sync(() => client.close()),
  );
  yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const migrationsDir = yield* path.fromFileUrl(
      new URL("../../migrations/sqlite/", import.meta.url),
    );
    for (const name of (yield* fs.readDirectory(migrationsDir)).toSorted()) {
      const migration = yield* fs.readFileString(`${migrationsDir}${name}/migration.sql`);
      sqlite.exec(migration.replaceAll("--> statement-breakpoint", ""));
    }
  }).pipe(Effect.provide(NodeServices.layer), Effect.orDie);
  const db = drizzle({ client: sqlite });
  return {
    db,
    layer: Layer.succeed(RelayDb.RelayDb, asEffects(db) as RelayDb.RelayDb["Service"]),
  };
});
