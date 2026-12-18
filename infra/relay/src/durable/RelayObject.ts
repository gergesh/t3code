import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Cloudflare";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

import * as AccountEmails from "../accounts/AccountEmails.ts";
import * as AgentActivityPublisher from "../agentActivity/AgentActivityPublisher.ts";
import * as ApnsDeliveries from "../agentActivity/ApnsDeliveries.ts";
import * as ApnsDeliveryQueue from "../agentActivity/ApnsDeliveryQueue.ts";
import * as FcmDeliveryQueueConsumer from "../agentActivity/FcmDeliveryQueueConsumer.ts";
import * as FcmDeliveryQueueSender from "../agentActivity/FcmDeliveryQueueSender.ts";
import * as ClerkHttpClient from "../auth/ClerkHttpClient.ts";
import * as IdentityProvider from "../auth/IdentityProvider.ts";
import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentConnector from "../environments/EnvironmentConnector.ts";
import * as HostRequests from "../environments/HostRequests.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReleaseQueue from "../environments/ManagedEndpointReleaseQueue.ts";
import * as ManagedTunnelBinding from "../environments/ManagedTunnelBinding.ts";
import * as HookForwarder from "../hooks/HookForwarder.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as HookInboxObject from "../hooks/HookInboxObject.ts";
import * as MobileTelemetry from "../mobileTelemetry/MobileTelemetry.ts";
import * as Observability from "../observability.ts";
import {
  RelayApnsDeliveryQueue,
  RelayFcmDeliveryQueue,
  RelayTunnelReleaseQueue,
} from "../queues.ts";
import * as RelayRuntime from "../runtime.ts";
import * as SharedCache from "../SharedCache.ts";
import { ManagedEndpointZone, RelayDeploymentConfig } from "../zone.ts";
import * as ApiPause from "./apiPause.ts";
import { withExecute } from "./relayDb.ts";
import * as SelfHosting from "./selfHosting.ts";

/** The one object every request reaches; its SQLite database holds all relay state. */
export const RELAY_OBJECT_NAME = "relay";

/** Drizzle-kit migrations, relative to the directory Alchemy runs in. */
const RELAY_MIGRATIONS_DIR = "./migrations/sqlite";

export type RelayQueue = "apns" | "fcm" | "tunnel-release";
export type RelayCron = "tunnel-reaper" | "maintenance";

export interface RelayQueueMessage {
  readonly id: string;
  readonly timestamp: number;
  readonly body: unknown;
  readonly attempts: number;
}

/** What the consumer did to each message, replayed on the real batch in the same order. */
export interface RelayQueueResult {
  readonly calls: ReadonlyArray<
    | { readonly id: string; readonly call: "ack" }
    | { readonly id: string; readonly call: "retry"; readonly delaySeconds?: number }
  >;
  /** Set when the consumer failed; the Worker then retries the batch as upstream's does. */
  readonly failure: string | null;
}

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

export class RelayObject extends Cloudflare.DurableObject<
  RelayObject,
  {
    readonly runCron: (cron: RelayCron) => Call<void>;
    readonly processQueue: (
      queue: RelayQueue,
      messages: ReadonlyArray<RelayQueueMessage>,
    ) => Call<RelayQueueResult>;
  }
>()("RelayObject") {}

// Same logical ids as upstream's Worker, so an existing stage keeps its keys.
const CloudMintKeyPair = Alchemy.KeyPair("CloudMintKeyPair").pipe(
  RemovalPolicy.protect(Effect.map(Alchemy.Stack, ({ stage }) => stage === "prod")),
);
const ApnsDeliveryJobSigningSecret = Alchemy.makeRandom("ApnsDeliveryJobSigningSecret", {
  bytes: 32,
});
// The same resource as the Worker's, so both sign and check connector tokens with one key.
const ManagedEndpointConnectorTokenKey = Alchemy.makeRandom("ManagedEndpointConnectorTokenKey", {
  bytes: 32,
});

export const layer = RelayObject.make(
  Effect.gen(function* () {
    const { relayPublicOrigin, stage, relayApiZoneName } = yield* RelayDeploymentConfig;
    const apnsDeliveryQueue = yield* RelayApnsDeliveryQueue;
    const fcmDeliveryQueue = yield* RelayFcmDeliveryQueue;
    const tunnelReleaseQueue = yield* RelayTunnelReleaseQueue;
    const cloudMintKeyPair = yield* CloudMintKeyPair;
    const managedEndpointZone = yield* ManagedEndpointZone;
    const randomApnsDeliveryJobSigningSecret = yield* ApnsDeliveryJobSigningSecret;
    const randomConnectorTokenKey = yield* ManagedEndpointConnectorTokenKey;
    const observability = yield* SelfHosting.SelfHostedObservability;
    const migrations = yield* Cloudflare.SqlMigrations(RELAY_MIGRATIONS_DIR);
    // HttpApiBuilder declares these for multipart uploads; Alchemy's platform services supply them.
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const apnsEnabled = yield* Config.Boolean("APNS_ENABLED").pipe(Config.withDefault(true));
    const apnsCredentials = apnsEnabled
      ? {
          environment: yield* Config.schema(RelayConfiguration.ApnsEnvironment, "APNS_ENVIRONMENT"),
          teamId: yield* Config.String("APNS_TEAM_ID"),
          keyId: yield* Config.String("APNS_KEY_ID"),
          bundleId: yield* Config.String("APNS_BUNDLE_ID"),
          privateKey: yield* Config.Redacted("APNS_PRIVATE_KEY"),
        }
      : null;
    const fcmServiceAccount = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.Redacted("FCM_SERVICE_ACCOUNT")),
        (value) => Redacted.value(value).trim().length > 0,
      ),
    );
    const apnsDeliveryJobSigningSecret = yield* randomApnsDeliveryJobSigningSecret;
    const connectorTokenKey = yield* randomConnectorTokenKey;
    const apnsDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(apnsDeliveryQueue);
    const fcmDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(fcmDeliveryQueue);
    const tunnelReleaseQueueSender = yield* Cloudflare.Queues.WriteQueue(tunnelReleaseQueue);

    const clerkSecretKey = yield* Config.Redacted("CLERK_SECRET_KEY");
    const clerkPublishableKey = yield* Config.String("CLERK_PUBLISHABLE_KEY");
    const clerkJwtAudience = yield* Config.String("CLERK_JWT_AUDIENCE");
    const clerkWebhookSigningSecret = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.Redacted("CLERK_WEBHOOK_SIGNING_SECRET")),
        (value) => Redacted.value(value).trim().length > 0,
      ),
    );
    const t3ChatLinkSecret = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.Redacted("T3CHAT_LINK_SECRET")),
        (value) => Redacted.value(value).trim().length > 0,
      ),
    );
    const t3ChatBaseUrl = yield* Config.String("T3CHAT_URL").pipe(
      Config.withDefault("https://t3.chat"),
    );

    const cloudMintPrivateKey = yield* cloudMintKeyPair.privateKey;
    const cloudMintPublicKey = yield* cloudMintKeyPair.publicKey;

    const managedEndpointTunnelBinding = yield* ManagedTunnelBinding.ManagedTunnel();
    const managedEndpointDnsBinding = yield* Cloudflare.DNS.ReadWriteDns(managedEndpointZone);
    const managedEndpointZoneName = yield* managedEndpointZone.name;
    const managedEndpointCleanupMode = yield* RelayConfiguration.managedEndpointCleanupModeConfig;
    const legacyManagedEndpointCleanupMode =
      yield* RelayConfiguration.legacyManagedEndpointCleanupModeConfig;
    const legacyTunnelGraceMinutes = Option.getOrUndefined(
      yield* RelayConfiguration.legacyTunnelGraceMinutesConfig,
    );
    // Endpoint keys and their hashes differ by stage, including in shared accounts.
    const hookRateLimit = yield* Cloudflare.RateLimit("HOOK_RATE_LIMIT", {
      namespaceId: 1001,
      simple: {
        limit: HookForwarder.RELAY_HOOK_RATE_LIMIT.limit,
        period: HookForwarder.RELAY_HOOK_RATE_LIMIT.periodSeconds,
      },
    });
    const hookEndpointRateLimit = yield* Cloudflare.RateLimit("HOOK_ENDPOINT_RATE_LIMIT", {
      namespaceId: 1002,
      simple: {
        limit: HookForwarder.RELAY_HOOK_ENDPOINT_RATE_LIMIT.limit,
        period: HookForwarder.RELAY_HOOK_ENDPOINT_RATE_LIMIT.periodSeconds,
      },
    });
    const hookInboxes = yield* HookInboxObject.HookInboxObject;
    const mobileTelemetryRateLimit = yield* Cloudflare.RateLimit("MOBILE_TELEMETRY_RATE_LIMIT", {
      namespaceId: 1003,
      simple: {
        limit: MobileTelemetry.MOBILE_TELEMETRY_RATE_LIMIT.limit,
        period: MobileTelemetry.MOBILE_TELEMETRY_RATE_LIMIT.periodSeconds,
      },
    });
    const hostRequestCreateRateLimit = yield* Cloudflare.RateLimit(
      "HOST_REQUEST_CREATE_RATE_LIMIT",
      {
        namespaceId: 1004,
        simple: {
          limit: HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.limit,
          period: HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.periodSeconds,
        },
      },
    );
    const agentActivityPublishRateLimit = yield* Cloudflare.RateLimit(
      "AGENT_ACTIVITY_PUBLISH_RATE_LIMIT",
      {
        namespaceId: 1005,
        simple: {
          limit: AgentActivityPublisher.AGENT_ACTIVITY_PUBLISH_RATE_LIMIT.limit,
          period: AgentActivityPublisher.AGENT_ACTIVITY_PUBLISH_RATE_LIMIT.periodSeconds,
        },
      },
    );
    const connectProofRateLimit = yield* Cloudflare.RateLimit("CONNECT_PROOF_RATE_LIMIT", {
      namespaceId: 1006,
      simple: {
        limit: EnvironmentConnector.CONNECT_PROOF_RATE_LIMIT.limit,
        period: EnvironmentConnector.CONNECT_PROOF_RATE_LIMIT.periodSeconds,
      },
    });
    const mobileSourceMaps = yield* Cloudflare.R2.ReadBucket(observability.mobileSourceMaps);
    const mobileTelemetryAxiom = Option.isNone(observability.axiom)
      ? Option.none()
      : Option.some({
          token: yield* observability.axiom.value.mobileTelemetryIngestToken.token,
          tracesUrl: yield* observability.axiom.value.traces.otelTracesEndpoint,
          tracesDataset: yield* observability.axiom.value.traces.name,
          logsUrl: yield* observability.axiom.value.mobileLogs.otelLogsEndpoint,
          logsDataset: yield* observability.axiom.value.mobileLogs.name,
          metricsUrl: yield* observability.axiom.value.mobileMetrics.otelMetricsEndpoint,
          metricsDataset: yield* observability.axiom.value.mobileMetrics.name,
        });

    // The Worker provisions the sending subdomain; this object only sends from it.
    const accountEmailSender = AccountEmails.accountEmailSender(relayApiZoneName);
    const accountEmail = (yield* SelfHosting.accountEmailEnabledConfig)
      ? yield* Cloudflare.Email.Send(
          yield* Cloudflare.Email.SendEmail("ACCOUNT_EMAIL", {
            allowedSenderAddresses: [accountEmailSender.address],
          }),
        )
      : undefined;

    return Effect.gen(function* () {
      const alchemyRuntimeContext = yield* Alchemy.RuntimeContext;
      // Opened once per instance: the relay's transactions serialize on this one client.
      const db = withExecute(yield* Drizzle.DurableObject({ migrations }));

      const loadSettings = Effect.gen(function* () {
        return RelayConfiguration.RelayConfiguration.of({
          relayIssuer: relayPublicOrigin,
          ...(fcmServiceAccount ? { fcmServiceAccount } : {}),
          apns: apnsCredentials,
          apnsDeliveryJobSigningSecret: yield* apnsDeliveryJobSigningSecret,
          clerkSecretKey,
          clerkPublishableKey,
          clerkJwtAudience,
          ...(clerkWebhookSigningSecret ? { clerkWebhookSigningSecret } : {}),
          cloudMintPrivateKey: yield* cloudMintPrivateKey,
          cloudMintPublicKey: yield* cloudMintPublicKey,
          managedEndpointBaseDomain: yield* managedEndpointZoneName,
          managedEndpointNamespace: stage,
          managedEndpointCleanupMode,
          legacyManagedEndpointCleanupMode,
          ...(legacyTunnelGraceMinutes === undefined ? {} : { legacyTunnelGraceMinutes }),
          managedEndpointConnectorTokenKey: yield* connectorTokenKey,
          ...(t3ChatLinkSecret
            ? { t3Chat: { baseUrl: t3ChatBaseUrl, linkSecret: t3ChatLinkSecret } }
            : {}),
        });
      });

      const inboxCall =
        <A>(operation: HookInbox.HookInboxError["operation"], endpointKey: string) =>
        (effect: Effect.Effect<A, never, Alchemy.RuntimeContext>) =>
          effect.pipe(
            Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
            Effect.catchCause((cause) =>
              Effect.fail(
                new HookInbox.HookInboxError({
                  operation,
                  endpointKey,
                  cause: Cause.squash(cause),
                }),
              ),
            ),
          );
      const layerHookInbox = Layer.succeed(HookInbox.HookInbox, {
        hold: Effect.fn("HookInbox.hold")(function ({ endpointKey, baseUrl, hook }) {
          return hookInboxes
            .getByName(endpointKey)
            .hold(hook, baseUrl)
            .pipe(inboxCall("hold", endpointKey));
        }),
        wake: Effect.fn("HookInbox.wake")(function ({ endpointKey, baseUrl }) {
          return hookInboxes
            .getByName(endpointKey)
            .wake(baseUrl)
            .pipe(inboxCall("wake", endpointKey));
        }),
        clear: Effect.fn("HookInbox.clear")(function ({ endpointKey }) {
          return hookInboxes.getByName(endpointKey).clear().pipe(inboxCall("clear", endpointKey));
        }),
      });

      const layerApnsQueueSender = Layer.succeed(
        ApnsDeliveryQueue.ApnsDeliveryQueueSender,
        ApnsDeliveryQueue.ApnsDeliveryQueueSender.of({
          send: Effect.fn("ApnsDeliveryQueueSender.send")(
            function* (body) {
              return yield* apnsDeliveryQueueSender.send(body);
            },
            Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
          ),
        }),
      );
      const layerFcmQueueSender = Layer.succeed(
        FcmDeliveryQueueSender.FcmDeliveryQueueSender,
        FcmDeliveryQueueSender.FcmDeliveryQueueSender.of({
          send: Effect.fn("FcmDeliveryQueueSender.send")(
            function* (body) {
              return yield* fcmDeliveryQueueSender.send(body);
            },
            Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
          ),
        }),
      );
      const layerTunnelReleaseQueueSender = Layer.succeed(
        ManagedEndpointReleaseQueue.ManagedEndpointReleaseQueueSender,
        ManagedEndpointReleaseQueue.ManagedEndpointReleaseQueueSender.of({
          sendBatch: Effect.fn("ManagedEndpointReleaseQueueSender.sendBatch")(
            function* (jobs) {
              // Cloudflare accepts at most 100 messages per sendBatch call.
              yield* Effect.forEach(
                Arr.chunksOf(jobs, 100),
                (chunk) => tunnelReleaseQueueSender.sendBatch(chunk.map((body) => ({ body }))),
                { discard: true },
              );
            },
            Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
          ),
        }),
      );
      const layerAccountEmails =
        accountEmail === undefined
          ? SelfHosting.layerAccountEmailsDiscard
          : AccountEmails.layer({
              from: accountEmailSender.address,
              send: (message) =>
                accountEmail
                  .send(message)
                  .pipe(Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext)),
            });

      const layerRuntime = RelayRuntime.layerRelayRuntime.pipe(
        Layer.provideMerge(
          ManagedEndpointProvider.layerCloudflareClients(
            managedEndpointTunnelBinding,
            managedEndpointDnsBinding,
            alchemyRuntimeContext,
          ).pipe(Layer.provideMerge(ApiPause.layer), Layer.provide(RelayRuntime.layerWebcrypto)),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            layerHookInbox,
            layerAccountEmails,
            layerApnsQueueSender,
            layerFcmQueueSender,
            layerTunnelReleaseQueueSender,
            SharedCache.layerCloudflare(relayPublicOrigin),
          ),
        ),
        Layer.provideMerge(
          IdentityProvider.layerClerk.pipe(
            Layer.provide(ClerkHttpClient.layer),
            Layer.provide(RelayRuntime.layerWebcrypto),
          ),
        ),
        Layer.provideMerge(Layer.succeed(RelayDb.RelayDb, db)),
        Layer.provideMerge(Layer.effect(RelayConfiguration.RelayConfiguration, loadSettings)),
        Layer.provideMerge(FetchHttpClient.layer),
      );
      // Built once per instance, so the database client, API pause, and caches are shared.
      const runtime = yield* Layer.build(layerRuntime).pipe(Effect.orDie);

      // Fails open: a limiter outage must not drop webhooks or app telemetry.
      const allowWith =
        (
          limiter: typeof hookRateLimit,
          failedOpenAttribute = "relay.hook.rate_limiter_failed_open",
        ) =>
        (key: string): Effect.Effect<boolean> =>
          limiter.limit({ key }).pipe(
            Effect.map((result) => result.success),
            Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
            Effect.catch((error) =>
              Effect.logWarning("Rate limiter unavailable", { error: error.message }).pipe(
                Effect.andThen(Effect.annotateCurrentSpan({ [failedOpenAttribute]: true })),
                Effect.as(true),
              ),
            ),
          );
      const layerHookRateLimiter = Layer.succeed(HookForwarder.HookRateLimiter, {
        allowHook: allowWith(hookRateLimit),
        allowEndpoint: allowWith(hookEndpointRateLimit),
      });
      const layerHostRequestRateLimiter = Layer.succeed(HostRequests.HostRequestRateLimiter, {
        allowCreate: allowWith(
          hostRequestCreateRateLimit,
          "relay.host_requests.rate_limiter_failed_open",
        ),
      });
      const layerAgentActivityPublishRateLimiter = Layer.succeed(
        AgentActivityPublisher.AgentActivityPublishRateLimiter,
        {
          allow: allowWith(
            agentActivityPublishRateLimit,
            "relay.agent_activity.rate_limiter_failed_open",
          ),
        },
      );

      const layerConnectProofRateLimiter = Layer.succeed(
        EnvironmentConnector.ConnectProofRateLimiter,
        { allow: allowWith(connectProofRateLimit, "relay.connect.rate_limiter_failed_open") },
      );

      const mobileSourceMapLookups = yield* MobileTelemetry.SourceMaps.pipe(
        Effect.provide(MobileTelemetry.layerSourceMaps),
        Effect.provideService(MobileTelemetry.SourceMapObjects, {
          get: (key) =>
            mobileSourceMaps.get(key).pipe(
              Effect.map((object) =>
                object === null
                  ? undefined
                  : {
                      size: object.size,
                      text: object.text().pipe(
                        Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
                        Effect.mapError(
                          (cause) => new MobileTelemetry.SourceMapObjectError({ key, cause }),
                        ),
                      ),
                    },
              ),
              Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
              Effect.mapError((cause) => new MobileTelemetry.SourceMapObjectError({ key, cause })),
            ),
        }),
      );
      const layerMobileTelemetry = Option.match(mobileTelemetryAxiom, {
        onNone: () => SelfHosting.layerMobileTelemetryDiscard,
        onSome: (axiom) =>
          MobileTelemetry.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.effect(
                  MobileTelemetry.MobileTelemetrySettings,
                  Effect.gen(function* () {
                    return MobileTelemetry.MobileTelemetrySettings.of({
                      axiomToken: yield* axiom.token,
                      destinations: {
                        traces: {
                          url: yield* axiom.tracesUrl,
                          dataset: yield* axiom.tracesDataset,
                        },
                        logs: { url: yield* axiom.logsUrl, dataset: yield* axiom.logsDataset },
                        metrics: {
                          url: yield* axiom.metricsUrl,
                          dataset: yield* axiom.metricsDataset,
                        },
                      },
                    });
                  }),
                ),
                Layer.succeed(MobileTelemetry.MobileTelemetryRateLimiter, {
                  allow: allowWith(
                    mobileTelemetryRateLimit,
                    "relay.mobile_telemetry.rate_limiter_failed_open",
                  ),
                }),
                Layer.succeed(MobileTelemetry.SourceMaps, mobileSourceMapLookups),
              ),
            ),
          ),
      });

      const layerApp = RelayRuntime.layerRelayHttpApp.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerHostRequestRateLimiter,
            layerAgentActivityPublishRateLimiter,
            layerConnectProofRateLimiter,
            layerHookRateLimiter,
            layerMobileTelemetry,
          ),
        ),
        Layer.provide(Layer.succeedContext(runtime)),
      );

      const fetch = yield* RelayRuntime.makeRelayHttpEffect(layerApp).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );

      const crons = {
        "tunnel-reaper": RelayRuntime.runRelayCronTunnelReaper.pipe(
          Effect.withSpan("relay.cron.tunnel_reaper"),
          Effect.provide(runtime),
        ),
        maintenance: Effect.all(
          [
            RelayRuntime.runRelayCronPrune,
            RelayRuntime.runRelayCronAccountDeletions,
            RelayRuntime.runRelayCronIdleLiveActivities,
          ],
          { concurrency: 5, discard: true },
        ).pipe(Effect.withSpan("relay.cron.prune_expired_state"), Effect.provide(runtime)),
      };

      const consumers = {
        apns: (stream: Stream.Stream<Cloudflare.Queues.Message>) =>
          Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (deliveries) =>
            deliveries.processBatch(stream),
          ).pipe(Effect.provide(runtime)),
        fcm: (stream: Stream.Stream<Cloudflare.Queues.Message>) =>
          FcmDeliveryQueueConsumer.processBatch(stream).pipe(Effect.provide(runtime)),
        "tunnel-release": (stream: Stream.Stream<Cloudflare.Queues.Message>) =>
          ManagedEndpointReleaseQueue.processBatch(stream).pipe(Effect.provide(runtime)),
      };

      return {
        fetch,
        runCron: Effect.fn("RelayObject.runCron")(function* (cron: RelayCron) {
          yield* Effect.asVoid(crons[cron]).pipe(
            Observability.withSchemaErrorSpanAttributes,
            Effect.catchCause((cause) => Effect.logError("Relay cron failed", { cron, cause })),
          );
        }),
        processQueue: Effect.fn("RelayObject.processQueue")(function* (
          queue: RelayQueue,
          messages: ReadonlyArray<RelayQueueMessage>,
        ) {
          // Queue messages cannot cross RPC, so the consumer gets stand-ins that record its calls.
          const calls: Array<RelayQueueResult["calls"][number]> = [];
          const stream = Stream.fromIterable(
            messages.map((message): Cloudflare.Queues.Message<unknown> => ({
              id: message.id,
              timestamp: DateTime.toDateUtc(DateTime.makeUnsafe(message.timestamp)),
              body: message.body,
              attempts: message.attempts,
              ack: () => {
                calls.push({ id: message.id, call: "ack" });
              },
              retry: (options) => {
                calls.push({
                  id: message.id,
                  call: "retry",
                  ...(options?.delaySeconds === undefined
                    ? {}
                    : { delaySeconds: options.delaySeconds }),
                });
              },
            })),
          );
          const exit = yield* Effect.exit(consumers[queue](stream));
          return {
            calls,
            failure: Exit.isSuccess(exit) ? null : Cause.pretty(exit.cause),
          } satisfies RelayQueueResult;
        }),
      };
    });
  }).pipe(Effect.orDie),
);
