import type * as NodeSqlite from "node:sqlite";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as SqliteRelayDb from "../testkit/SqliteRelayDb.ts";
import * as Story from "../testkit/story/Story.ts";

// Relays already run on the deployed baseline; every database here starts there.
SqliteRelayDb.useDeployedBaseline();

const appliedMigrations = (ctx: { readonly sqlite: NodeSqlite.DatabaseSync }) =>
  ctx.sqlite.prepare("select name, hash from __alchemy_migrations order by name").all();

describe("Spec: Upgrading a deployed relay Durable Object", () => {
  const story = Story.make({ name: "deployed-upgrade" });

  it.effect(
    "applies only the new migrations and keeps links, tunnels, devices, and pushes from before working",
    () => {
      const owner = Story.User.ref("user_deployed");
      const box = Story.Host.ref("env-deployed");
      const phone = Story.Device.ios("ios-deployed", { pushToken: "apns-deployed" });
      let baselineHash: unknown;

      return story(
        // State the deployed object wrote before the upgrade.
        Story.User.link(owner, box, {
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
        Story.User.registerDevice(owner, phone),
        Story.ok(),
        Story.Host.publishActivity(box, "thread-deployed"),
        Story.ok(),
        Story.drainApns(),
        Story.do("deployed rows keep JSON keys in insertion order", ({ ctx }) => {
          ctx.sqlite.exec(
            `update relay_managed_endpoint_allocations set origin = json_object(
              'localHttpPort', json_extract(origin, '$.localHttpPort'),
              'localHttpHost', json_extract(origin, '$.localHttpHost')
            ) where origin is not null`,
          );
          const applied = appliedMigrations(ctx);
          expect(applied.map((row) => row.name)).toEqual([SqliteRelayDb.DEPLOYED_BASELINE]);
          baselineHash = applied[0]?.hash;
        }),

        Story.do("redeploy applies only the migrations after the baseline, once", ({ ctx }) =>
          Effect.gen(function* () {
            yield* SqliteRelayDb.applyMigrations(ctx.sqlite);
            yield* SqliteRelayDb.applyMigrations(ctx.sqlite);
            const applied = appliedMigrations(ctx);
            expect(applied).toHaveLength(2);
            expect(applied[0]).toEqual({
              name: SqliteRelayDb.DEPLOYED_BASELINE,
              hash: baselineHash,
            });
            expect(String(applied[1]?.name)).toMatch(/_upstream_parity$/u);
          }),
        ),

        // The recovery lookup compares the stored origin with the request's.
        Story.Host.registerRecovery(box),
        Story.ok({ status: "ready" }),
        Story.User.connect(owner, box),
        Story.ok(),
        Story.User.listEnvironments(owner),
        Story.response("the link from before the upgrade is listed", (res) => {
          expect(res.status).toBe(200);
          expect(
            (
              res.body as {
                readonly environments: ReadonlyArray<{ readonly environmentId: string }>;
              }
            ).environments.map((environment) => environment.environmentId),
          ).toEqual([box.id]);
        }),
        Story.User.listDevices(owner),
        Story.response("the device from before the upgrade is listed", (res) => {
          expect(res.status).toBe(200);
          expect(
            (
              res.body as { readonly devices: ReadonlyArray<{ readonly deviceId: string }> }
            ).devices.map((device) => device.deviceId),
          ).toEqual([phone.deviceId]);
        }),
        Story.Host.publishActivity(box, "thread-deployed", { phase: "completed" }),
        Story.ok(),
        Story.expect(
          "the completion is pushed to the device from before the upgrade",
          ({ ctx }) => {
            expect(ctx.queues.apnsJobs.length).toBeGreaterThan(0);
          },
        ),
        Story.drainApns(),
        Story.cron(),
      );
    },
  );
});
