/**
 * The `drizzle-orm/pg-core` builders `schema.ts` uses, rebuilt on SQLite so the relay's tables live
 * in its Durable Object. `schema.ts` stays as upstream writes it apart from importing this module,
 * so new columns and indexes carry over and only need a SQLite migration (`drizzle-kit generate`).
 */
import { customType, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export { index, integer, primaryKey, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const pgTable = sqliteTable;

// Lengths only annotate the column type, as in the deployed baseline; SQLite does not enforce them.
export const varchar = (name: string, config?: { readonly length?: number }) =>
  text(name, config?.length === undefined ? {} : { length: config.length });

export const boolean = (name: string) => integer(name, { mode: "boolean" });

export const bigint = (name: string, _config: { readonly mode: "number" }) => integer(name);

const sortKeys = (_key: string, value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : value;

// Postgres compares jsonb by value; sorted keys make SQLite's text comparison agree, which
// `eq(column, object)` relies on.
export const jsonb = customType<{ data: unknown; driverData: string }>({
  dataType: () => "text",
  toDriver: (value) => JSON.stringify(value, sortKeys),
  fromDriver: (value) => JSON.parse(value),
});
