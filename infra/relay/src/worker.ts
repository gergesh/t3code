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

import { RelayApiZone, RelayDeploymentConfig } from "./zone.ts";
import {
  MANAGED_ENDPOINT_ZONE_OWNER_STAGE,
  RELAY_WORKER_OBSERVABILITY,
} from "./deploymentConfig.ts";
import { RelayObservability } from "./observability.ts";
import {
  RelayApnsDeliveryDeadLetterQueue,
  RelayApnsDeliveryQueue,
  RelayFcmDeliveryQueue,
  RelayFcmDeliveryDeadLetterQueue,
} from "./queues.ts";
import * as FcmDeliveryQueueConsumer from "./agentActivity/FcmDeliveryQueueConsumer.ts";
import * as ManagedTunnelBinding from "./environments/ManagedTunnelBinding.ts";
import * as AccountEmails from "./accounts/AccountEmails.ts";
import * as HookInboxObject from "./hooks/HookInboxObject.ts";
import * as RelayObject from "./RelayObject.ts";

class ApnsDeliveryBatchFailed extends Schema.TaggedError<ApnsDeliveryBatchFailed>()(
  "ApnsDeliveryBatchFailed",
  { failures: Schema.Array(Schema.String) },
) {}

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
    const relayApiZone = yield* RelayApiZone;
    // Keep Worker custom-domain reconciliation ordered after API zone provisioning.
    yield* yield* relayApiZone.zoneId;

    // Every stage sends from the production subdomain; only production owns it.
    if (
      (yield* AccountEmails.accountEmailEnabledConfig) &&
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

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      apnsDeliveryQueue,
      {
        batchSize: 10,
        maxRetries: 5,
        maxWaitTime: "5 seconds",
        retryDelay: "30 seconds",
        deadLetterQueue: apnsDeliveryDeadLetterQueue.queueName as unknown as string,
      },
      (stream) =>
        Stream.runCollect(stream).pipe(
          Effect.flatMap((messages) =>
            relay().processApnsBatch(Array.from(messages, (message) => message.body)),
          ),
          Effect.flatMap((failures) =>
            failures.length > 0
              ? Effect.fail(new ApnsDeliveryBatchFailed({ failures }))
              : Effect.void,
          ),
        ),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      fcmDeliveryQueue,
      {
        batchSize: 10,
        maxRetries: 5,
        maxWaitTime: "1 second",
        retryDelay: "30 seconds",
        deadLetterQueue: fcmDeliveryDeadLetterQueue.queueName as unknown as string,
      },
      (stream) =>
        stream.pipe(
          Stream.withSpan("relay.fcm_delivery_queue.process_batch"),
          Stream.runForEach((message) =>
            FcmDeliveryQueueConsumer.processMessage(message, (body) =>
              relay().processFcmDelivery(body),
            ),
          ),
        ),
    );

    yield* Cloudflare.Workers.cron("*/5 * * * *", () => relay().runCron());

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
            Effect.map(RelayObservability, ({ axiom }) =>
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
