import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import { ne } from "drizzle-orm";
import { SQLiteDialect } from "drizzle-orm/sqlite-core";
import { DEFAULT_MANAGED_TUNNEL_LIMIT, type RelayT3ChatPlan } from "@t3tools/contracts/relay";

import * as RelayDb from "../db.ts";
import { relayEnvironmentLinks, relayManagedEndpointAllocations } from "../persistence/schema.ts";
import { makeSqliteRelayDb } from "../persistence/sqliteTestDb.ts";
import * as T3ChatAccounts from "../t3chat/T3ChatAccounts.ts";
import * as ManagedTunnelLimits from "./ManagedTunnelLimits.ts";

interface FakeDbInput {
  readonly otherSlots: () => number;
  readonly ownSlot?: boolean;
  readonly override?: number;
}

// Models the Durable Object's SQLite just enough: a transaction holds its only connection until it ends.
function makeFakeDb(input: FakeDbInput) {
  const connection = Semaphore.makeUnsafe(1);
  const dialect = new SQLiteDialect();
  return {
    $client: {
      withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => connection.withPermit(effect),
    },
    select: () => ({
      from: (table: unknown) => ({
        where: (condition: unknown) => {
          if (table !== relayManagedEndpointAllocations) {
            return {
              limit: () =>
                Effect.succeed(
                  input.override === undefined ? [] : [{ maxTunnels: input.override }],
                ),
            };
          }
          const countsOthers = dialect
            .sqlToQuery(condition as never)
            .sql.includes('"relay_managed_endpoint_allocations"."environment_id" <>');
          return Effect.yieldNow.pipe(
            Effect.andThen(
              Effect.sync(() => [
                { slots: countsOthers ? input.otherSlots() : input.ownSlot ? 1 : 0 },
              ]),
            ),
          );
        },
      }),
    }),
  } as unknown as RelayDb.RelayDb["Service"];
}

const t3ChatLayer = (plan: RelayT3ChatPlan | "lookup-fails", lookups?: Array<string>) =>
  Layer.mock(T3ChatAccounts.T3ChatAccounts, {
    available: true,
    getLink: ({ userId }) => {
      lookups?.push(userId);
      return plan === "lookup-fails"
        ? Effect.fail(
            new T3ChatAccounts.T3ChatRequestFailed({
              operation: "get-link",
              cause: new Error("down"),
            }),
          )
        : Effect.succeed({ email: "theo@example.com", plan });
    },
  });

const reserve = (
  input: Omit<FakeDbInput, "otherSlots"> & {
    readonly activeTunnels: number;
    readonly plan: RelayT3ChatPlan | "lookup-fails";
    readonly lookups?: Array<string>;
  },
) =>
  Effect.gen(function* () {
    const limits = yield* ManagedTunnelLimits.ManagedTunnelLimits;
    return yield* limits.withCapacity({ userId: "user-1", environmentId: "env-new" }, Effect.void);
  }).pipe(
    Effect.provide(
      ManagedTunnelLimits.layer.pipe(
        Layer.provide(
          Layer.succeed(
            RelayDb.RelayDb,
            makeFakeDb({ ...input, otherSlots: () => input.activeTunnels }),
          ),
        ),
        Layer.provide(t3ChatLayer(input.plan, input.lookups)),
      ),
    ),
  );

const getOverride = (override?: number) =>
  Effect.gen(function* () {
    const limits = yield* ManagedTunnelLimits.ManagedTunnelLimits;
    return yield* limits.getOverride({ userId: "user-1" });
  }).pipe(
    Effect.provide(
      ManagedTunnelLimits.layer.pipe(
        Layer.provide(
          Layer.succeed(
            RelayDb.RelayDb,
            makeFakeDb({
              otherSlots: () => 0,
              ...(override === undefined ? {} : { override }),
            }),
          ),
        ),
        Layer.provide(t3ChatLayer("free")),
      ),
    ),
  );

describe("ManagedTunnelLimits", () => {
  it.effect("rejects concurrent reservations past the limit", () => {
    const reserved: Array<string> = [];
    const attempts = DEFAULT_MANAGED_TUNNEL_LIMIT + 2;

    return Effect.gen(function* () {
      const limits = yield* ManagedTunnelLimits.ManagedTunnelLimits;
      const results = yield* Effect.forEach(
        Array.from({ length: attempts }, (_, index) => `environment-${index}`),
        (environmentId) =>
          limits
            .withCapacity(
              { userId: "user-1", environmentId },
              Effect.yieldNow.pipe(Effect.andThen(Effect.sync(() => reserved.push(environmentId)))),
            )
            .pipe(Effect.result),
        { concurrency: "unbounded" },
      );

      expect(reserved).toHaveLength(DEFAULT_MANAGED_TUNNEL_LIMIT);
      expect(
        results.filter(
          (result) =>
            result._tag === "Failure" && result.failure._tag === "ManagedTunnelLimitExceeded",
        ),
      ).toHaveLength(2);
    }).pipe(
      Effect.provide(
        ManagedTunnelLimits.layer.pipe(
          Layer.provide(
            Layer.succeed(RelayDb.RelayDb, makeFakeDb({ otherSlots: () => reserved.length })),
          ),
          Layer.provide(t3ChatLayer("free")),
        ),
      ),
    );
  });

  it.effect("counts each allocation by its tunnel and link state", () =>
    Effect.gen(function* () {
      const { db } = yield* makeSqliteRelayDb;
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
      for (const entry of cases) {
        yield* Effect.promise(() =>
          db.insert(relayManagedEndpointAllocations).values({
            userId: "user-1",
            environmentId: entry.environmentId,
            hostname: entry.environmentId,
            tunnelId: entry.allocation.tunnelId ?? null,
            tunnelName: entry.environmentId,
            tunnelReleasedAt:
              entry.allocation.releasedAt === undefined ? null : at(entry.allocation.releasedAt),
            createdAt: at(entry.allocation.updatedAt),
            updatedAt: at(entry.allocation.updatedAt),
          }),
        );
        const link = entry.link;
        if (link !== undefined) {
          yield* Effect.promise(() =>
            db.insert(relayEnvironmentLinks).values({
              userId: "user-1",
              environmentId: entry.environmentId,
              environmentPublicKey: "key",
              endpointHttpBaseUrl: "https://e",
              endpointWsBaseUrl: "wss://e",
              endpointProviderKind: "cloudflare_tunnel",
              revokedAt: link.revoked === true ? at(link.updatedAt) : null,
              managedTunnelsEnabled: link.publishOnly !== true,
              createdAt: at(link.updatedAt),
              updatedAt: at(link.updatedAt),
            }),
          );
        }
      }
      yield* Effect.promise(() =>
        db.insert(relayManagedEndpointAllocations).values({
          userId: "user-2",
          environmentId: "other-user",
          hostname: "other-user",
          tunnelId: "t",
          tunnelName: "other-user",
          createdAt: at(10),
          updatedAt: at(10),
        }),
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
    }),
  );

  it.effect("raises the cap to the linked T3 Chat plan's limit", () =>
    Effect.gen(function* () {
      for (const [plan, limit] of [
        ["pro", 10],
        ["premier", 100],
      ] as const) {
        yield* reserve({ activeTunnels: limit - 1, plan });
        const error = yield* Effect.flip(reserve({ activeTunnels: limit, plan }));
        expect(error).toMatchObject({ _tag: "ManagedTunnelLimitExceeded", maxTunnels: limit });
      }
    }),
  );

  it.effect("treats a manual override as the exact cap", () =>
    Effect.gen(function* () {
      const lookups: Array<string> = [];
      for (const override of [1, 200]) {
        const error = yield* Effect.flip(
          reserve({ override, activeTunnels: override, plan: "premier", lookups }),
        );
        expect(error).toMatchObject({ _tag: "ManagedTunnelLimitExceeded", maxTunnels: override });
        expect(yield* getOverride(override)).toBe(override);
      }
      expect(yield* getOverride()).toBeNull();
      expect(lookups).toEqual([]);
    }),
  );
});
