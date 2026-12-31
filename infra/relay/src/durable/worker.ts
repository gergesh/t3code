import * as Alchemy from "alchemy";
import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as AccountEmails from "../accounts/AccountEmails.ts";
import {
  MANAGED_ENDPOINT_ZONE_OWNER_STAGE,
  RELAY_WORKER_OBSERVABILITY,
} from "../deploymentConfig.ts";
import * as ManagedEndpointReleaseQueue from "../environments/ManagedEndpointReleaseQueue.ts";
import * as ManagedTunnelBinding from "../environments/ManagedTunnelBinding.ts";
import * as HookInboxObject from "../hooks/HookInboxObject.ts";
import {
  RelayApnsDeliveryDeadLetterQueue,
  RelayApnsDeliveryQueue,
  RelayFcmDeliveryDeadLetterQueue,
  RelayFcmDeliveryQueue,
  RelayTunnelReleaseDeadLetterQueue,
  RelayTunnelReleaseQueue,
} from "../queues.ts";
import { RelayApiZone, RelayDeploymentConfig } from "../zone.ts";
import * as RelayObject from "./RelayObject.ts";
import * as SelfHosting from "./selfHosting.ts";

class RelayQueueBatchFailed extends Schema.TaggedError<RelayQueueBatchFailed>()(
  "RelayQueueBatchFailed",
  { queue: Schema.String, failure: Schema.String },
) {}

/**
 * The relay's Worker when its state lives in `RelayObject`'s SQLite instead of Postgres: it owns
 * the domain, queues, and crons, and hands every request, batch, and sweep to that one object.
 * Same logical id as upstream's `Api`, so an existing stage's Worker is updated in place.
 */
export class Api extends Cloudflare.Worker<Api, {}>()("Api") {}

export const layer = Api.make(
  RelayDeploymentConfig.pipe(
    Effect.map(({ relayPublicDomain }) => ({
      main: import.meta.filename,
      compatibility: {
        date: "2026-05-22",
        flags: ["nodejs_compat"],
      },
      domain: relayPublicDomain,
      observability: RELAY_WORKER_OBSERVABILITY,
    })),
    Effect.orDie,
  ),
  Effect.gen(function* () {
    const { stage, relayApiZoneName } = yield* RelayDeploymentConfig;
    const apnsDeliveryQueue = yield* RelayApnsDeliveryQueue;
    const apnsDeliveryDeadLetterQueue = yield* RelayApnsDeliveryDeadLetterQueue;
    const fcmDeliveryQueue = yield* RelayFcmDeliveryQueue;
    const fcmDeliveryDeadLetterQueue = yield* RelayFcmDeliveryDeadLetterQueue;
    const tunnelReleaseQueue = yield* RelayTunnelReleaseQueue;
    const tunnelReleaseDeadLetterQueue = yield* RelayTunnelReleaseDeadLetterQueue;
    const relayApiZone = yield* RelayApiZone;
    // Keep Worker custom-domain reconciliation ordered after API zone provisioning.
    yield* yield* relayApiZone.zoneId;

    // Every stage sends from the production subdomain; only production owns it.
    if (
      (yield* SelfHosting.accountEmailEnabledConfig) &&
      stage === MANAGED_ENDPOINT_ZONE_OWNER_STAGE
    ) {
      yield* Cloudflare.Email.SendingSubdomain("AccountEmailDomain", {
        zoneId: relayApiZone.zoneId,
        name: AccountEmails.accountEmailSender(relayApiZoneName).domain,
        previewEnabled: false,
      });
    }

    const relayObjects = yield* RelayObject.RelayObject;
    const relay = () => relayObjects.getByName(RelayObject.RELAY_OBJECT_NAME);

    // Replays the object's ack and retry calls on the real messages; a failure retries the batch.
    const forward =
      (queue: RelayObject.RelayQueue) => (stream: Stream.Stream<Cloudflare.Queues.Message>) =>
        Effect.gen(function* () {
          const messages = Array.from(yield* Stream.runCollect(stream));
          const byId = new Map(messages.map((message) => [message.id, message]));
          const result = yield* relay().processQueue(
            queue,
            messages.map((message) => ({
              id: message.id,
              timestamp: message.timestamp.getTime(),
              body: message.body,
              attempts: message.attempts,
            })),
          );
          for (const entry of result.calls) {
            const message = byId.get(entry.id);
            if (entry.call === "ack") message?.ack();
            else
              message?.retry(
                entry.delaySeconds === undefined ? undefined : { delaySeconds: entry.delaySeconds },
              );
          }
          if (result.failure !== null) {
            return yield* new RelayQueueBatchFailed({ queue, failure: result.failure });
          }
        });

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      apnsDeliveryQueue,
      {
        batchSize: 10,
        maxRetries: 5,
        maxWaitTime: "5 seconds",
        retryDelay: "30 seconds",
        deadLetterQueue: apnsDeliveryDeadLetterQueue.queueName as unknown as string,
      },
      forward("apns"),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      fcmDeliveryQueue,
      {
        // Larger batches put a device's bursts of jobs together so stale ones can be skipped.
        batchSize: 100,
        maxRetries: 5,
        maxWaitTime: "1 second",
        retryDelay: "30 seconds",
        deadLetterQueue: fcmDeliveryDeadLetterQueue.queueName as unknown as string,
      },
      forward("fcm"),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      tunnelReleaseQueue,
      {
        batchSize: 20,
        // Each consumer deletes ~3 tunnels a second; three keep Cloudflare calls well under the
        // account limit while one sweep's 500 jobs drain in about a minute.
        maxConcurrency: 3,
        maxRetries: ManagedEndpointReleaseQueue.RELEASE_MAX_RETRIES,
        maxWaitTime: "5 seconds",
        retryDelay: "60 seconds",
        deadLetterQueue: tunnelReleaseDeadLetterQueue,
      },
      forward("tunnel-release"),
    );

    yield* Cloudflare.Workers.cron("* * * * *", () => relay().runCron("tunnel-reaper"));
    yield* Cloudflare.Workers.cron("*/5 * * * *", () => relay().runCron("maintenance"));

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        return yield* relay().fetch(request);
      }),
    };
  }).pipe(
    Effect.provide(
      Layer.empty.pipe(
        Layer.provideMerge(RelayObject.layer),
        Layer.provideMerge(Cloudflare.Workers.CronEventSourceLive),
        Layer.provideMerge(Cloudflare.Queues.WriteQueueBinding),
        Layer.provideMerge(Cloudflare.Queues.EventSourceLive),
        Layer.provideMerge(ManagedTunnelBinding.ManagedTunnelBinding),
        Layer.provideMerge(Cloudflare.DNS.ReadWriteDnsHttp),
        Layer.provideMerge(Cloudflare.Workers.RateLimitBinding),
        Layer.provideMerge(Cloudflare.R2.ReadBucketBinding),
        Layer.provideMerge(Cloudflare.Email.SendBinding),
        Layer.provideMerge(HookInboxObject.layer),
        // Disable the duplicate runtime span; ours applies route/header/token redaction and rejects sender traceparent.
        Layer.provideMerge(
          Alchemy.Telemetry.layer(Layer.succeed(HttpMiddleware.TracerDisabledWhen)(() => true)),
        ),
        Layer.provideMerge(
          Layer.unwrap(
            Effect.map(SelfHosting.SelfHostedObservability, ({ axiom }) =>
              Option.match(axiom, {
                onNone: () => Layer.empty,
                onSome: ({ workerIngestToken, traces }) =>
                  Axiom.Telemetry({
                    serviceName: "t3code-relay",
                    token: workerIngestToken,
                    traces,
                  }),
              }),
            ),
          ),
        ),
      ),
    ),
  ),
);

export default layer;
