import { describe, expect, it } from "@effect/vitest";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import * as Effect from "effect/Effect";

import * as SqliteRelayDb from "../../testkit/SqliteRelayDb.ts";
import * as RelaySchema from "../persistence/schema.ts";

// Upstream edits schema.ts with a Postgres migration; this fails until `drizzle-kit generate`
// (see the relay README) adds the matching SQLite one.
describe("SQLite migrations", () => {
  it.effect("create every table, column, and index in schema.ts", () =>
    Effect.gen(function* () {
      const { sqlite } = yield* SqliteRelayDb.makeSqliteRelayDb;
      const query = (sql: string) => sqlite.prepare(sql).all() as Array<Record<string, unknown>>;
      const tables = Object.values(RelaySchema).filter((value) => value instanceof SQLiteTable);
      expect(tables.length).toBeGreaterThan(0);

      for (const table of tables) {
        const config = getTableConfig(table);
        const columns = query(`pragma table_info(${config.name})`);
        expect(
          columns.map((column) => ({
            name: column.name,
            notNull: column.notnull === 1 || Number(column.pk) > 0,
          })),
          config.name,
        ).toEqual(
          config.columns.map((column) => ({
            name: column.name,
            notNull: column.notNull || column.primary,
          })),
        );
        const indexes = query(`pragma index_list(${config.name})`).filter(
          (index) => index.origin === "c",
        );
        expect(
          indexes
            .map((index) => ({ name: index.name, unique: index.unique === 1 }))
            .toSorted((a, b) => String(a.name).localeCompare(String(b.name))),
          config.name,
        ).toEqual(
          config.indexes
            .map((index) => ({ name: index.config.name, unique: index.config.unique }))
            .toSorted((a, b) => a.name.localeCompare(b.name)),
        );
      }
    }),
  );
});
