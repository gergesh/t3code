import { describe, expect, it } from "@effect/vitest";
import { ne } from "drizzle-orm";
import * as Effect from "effect/Effect";

import * as SqliteRelayDb from "../../testkit/SqliteRelayDb.ts";
import { relayManagedEndpointAllocations } from "../persistence/schema.ts";
import * as ManagedTunnelLimits from "./ManagedTunnelLimits.ts";

describe("ManagedTunnelLimits counting predicate", () => {
  it.effect(
    "counts each allocation by its tunnel and link state in the relay's migrated SQLite database",
    () =>
      Effect.gen(function* () {
        const { db, sqlite } = yield* SqliteRelayDb.makeSqliteRelayDb;

        const at = (minutes: number) => `2026-10-27T12:${String(minutes).padStart(2, "0")}:00.000Z`;
        const cases: ReadonlyArray<{
          readonly environmentId: string;
          readonly counted: boolean;
          readonly allocation: {
            readonly tunnelId?: string;
            readonly releasedAt?: number;
            readonly updatedAt: number;
          };
          readonly link?: {
            readonly revoked?: boolean;
            readonly publishOnly?: boolean;
            readonly updatedAt: number;
          };
        }> = [
          { environmentId: "pending", counted: true, allocation: { updatedAt: 50 } },
          { environmentId: "abandoned-reservation", counted: false, allocation: { updatedAt: 10 } },
          {
            environmentId: "live",
            counted: true,
            allocation: { tunnelId: "t", updatedAt: 10 },
            link: { updatedAt: 12 },
          },
          {
            environmentId: "released",
            counted: false,
            allocation: { tunnelId: "t", releasedAt: 20, updatedAt: 20 },
          },
          {
            environmentId: "re-reserved-after-release",
            counted: true,
            allocation: { tunnelId: "t", releasedAt: 20, updatedAt: 50 },
          },
          {
            environmentId: "revoked",
            counted: false,
            allocation: { tunnelId: "t", updatedAt: 10 },
            link: { revoked: true, updatedAt: 20 },
          },
          {
            environmentId: "revoked-pending",
            counted: false,
            allocation: { updatedAt: 50 },
            link: { revoked: true, updatedAt: 55 },
          },
          {
            environmentId: "publish-only",
            counted: false,
            allocation: { tunnelId: "t", updatedAt: 10 },
            link: { publishOnly: true, updatedAt: 20 },
          },
          // Reprovisioned after a revoke, but the Worker died before rewriting the link.
          {
            environmentId: "reprovision-before-link",
            counted: true,
            allocation: { tunnelId: "t", updatedAt: 20 },
            link: { revoked: true, updatedAt: 10 },
          },
          {
            environmentId: "reserved-before-link-rewrite",
            counted: true,
            allocation: { updatedAt: 50 },
            link: { revoked: true, updatedAt: 48 },
          },
          // Tunnel deleted but the row survived; deprovision marked it released, then a relink stalled.
          {
            environmentId: "released-after-failed-removal-then-reserved",
            counted: false,
            allocation: { tunnelId: "t", releasedAt: 20, updatedAt: 30 },
            link: { revoked: true, updatedAt: 15 },
          },
          {
            environmentId: "withdrawn-at-provisioning-write",
            counted: false,
            allocation: { tunnelId: "t", updatedAt: 20 },
            link: { revoked: true, updatedAt: 20 },
          },
          { environmentId: "self", counted: false, allocation: { tunnelId: "t", updatedAt: 10 } },
        ];
        const insert = (entries: typeof cases) =>
          Effect.forEach(entries, (entry) =>
            Effect.sync(() => {
              sqlite
                .prepare(
                  `insert into relay_managed_endpoint_allocations
                (user_id, environment_id, hostname, tunnel_id, tunnel_name, tunnel_released_at, created_at, updated_at)
                values ('user-1', ?1, ?1, ?2, ?1, ?3, ?4, ?4)`,
                )
                .run(
                  entry.environmentId,
                  entry.allocation.tunnelId ?? null,
                  entry.allocation.releasedAt === undefined
                    ? null
                    : at(entry.allocation.releasedAt),
                  at(entry.allocation.updatedAt),
                );
              const link = entry.link;
              if (link !== undefined) {
                sqlite
                  .prepare(
                    `insert into relay_environment_links
                  (user_id, environment_id, environment_public_key, endpoint_http_base_url,
                   endpoint_ws_base_url, endpoint_provider_kind, revoked_at, managed_tunnels_enabled,
                   created_at, updated_at)
                  values ('user-1', ?1, 'key', 'https://e', 'wss://e', 'cloudflare_tunnel', ?2, ?3, ?4, ?4)`,
                  )
                  .run(
                    entry.environmentId,
                    link.revoked === true ? at(link.updatedAt) : null,
                    link.publishOnly === true ? 0 : 1,
                    at(link.updatedAt),
                  );
              }
            }),
          );
        yield* insert(cases);
        yield* Effect.sync(() =>
          sqlite
            .prepare(
              `insert into relay_managed_endpoint_allocations
            (user_id, environment_id, hostname, tunnel_id, tunnel_name, created_at, updated_at)
            values ('user-2', 'other-user', 'other-user', 't', 'other-user', ?1, ?1)`,
            )
            .run(at(10)),
        );

        const counted = yield* Effect.promise(() =>
          db
            .select({ environmentId: relayManagedEndpointAllocations.environmentId })
            .from(relayManagedEndpointAllocations)
            .where(
              ManagedTunnelLimits.countedAllocations({
                userId: "user-1",
                environmentId: "self",
                pendingCutoff: at(45),
                environment: ne,
              }),
            ),
        );

        expect(counted.map((row) => row.environmentId).toSorted()).toEqual(
          cases
            .filter((entry) => entry.counted)
            .map((entry) => entry.environmentId)
            .toSorted(),
        );
      }).pipe(Effect.scoped),
  );
});
