import { describe, expect, it } from "@effect/vitest";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import * as Effect from "effect/Effect";

import * as SqliteRelayDb from "../../testkit/SqliteRelayDb.ts";
import * as RelaySchema from "../persistence/schema.ts";

// Replays the full history from the deployed baseline. Upstream edits schema.ts with a Postgres
// migration; this fails until `drizzle-kit generate` (see SELF_HOSTED.md) adds the SQLite one.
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
        // `add column` appends, so a column upstream adds mid-table lands last; order is unused.
        const byName = (a: { name: unknown }, b: { name: unknown }) =>
          String(a.name).localeCompare(String(b.name));
        expect(
          columns
            .map((column) => ({
              name: column.name,
              type: String(column.type).toLowerCase(),
              notNull: column.notnull === 1 || Number(column.pk) > 0,
            }))
            .toSorted(byName),
          config.name,
        ).toEqual(
          config.columns
            .map((column) => ({
              name: column.name,
              type: column.getSQLType().toLowerCase(),
              notNull: column.notNull || column.primary,
            }))
            .toSorted(byName),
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
