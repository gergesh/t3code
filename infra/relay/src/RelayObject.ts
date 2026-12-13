import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Cloudflare";
import * as Config from "effect/Config";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as Unify from "effect/Unify";
import * as Etag from "effect/http/Etag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiScalar from "effect/http-api/HttpApiScalar";

import { RelayApi } from "@t3tools/contracts/relay";

import {
  RELAY_HTTP_ROUTER_CONFIG,
  traceRelayHttpRequestWith,
  withoutCapturedParentSpan,
} from "./http/Api.ts";
import * as CloudMintSigner from "./auth/CloudMintSigner.ts";
import * as RelayHttpApi from "./http/Api.ts";
import { ManagedEndpointZone, RelayDeploymentConfig } from "./zone.ts";
import { RelayObservability } from "./observability.ts";
import * as Observability from "./observability.ts";
import * as DeliveryAttempts from "./agentActivity/DeliveryAttempts.ts";
import * as AgentActivityRows from "./agentActivity/AgentActivityRows.ts";
import * as Devices from "./agentActivity/Devices.ts";
import * as DpopProofs from "./auth/DpopProofs.ts";
import * as RelayTokens from "./auth/RelayTokens.ts";
import * as EnvironmentCredentials from "./environments/EnvironmentCredentials.ts";
import * as EnvironmentLinks from "./environments/EnvironmentLinks.ts";
import * as ManagedEndpointAllocations from "./environments/ManagedEndpointAllocations.ts";
import * as LiveActivities from "./agentActivity/LiveActivities.ts";
import * as RelayDb from "./db.ts";
import { RelayApnsDeliveryQueue, RelayFcmDeliveryQueue } from "./queues.ts";
import * as WebCrypto from "./WebCrypto.ts";
import * as FcmAssertionSigner from "./agentActivity/FcmAssertionSigner.ts";
import * as FcmClient from "./agentActivity/FcmClient.ts";
import * as FcmDeliveryQueueSender from "./agentActivity/FcmDeliveryQueueSender.ts";
import * as FcmDeliveries from "./agentActivity/FcmDeliveries.ts";
import * as RelayConfiguration from "./Config.ts";
import * as AgentActivityPublisher from "./agentActivity/AgentActivityPublisher.ts";
import * as ApnsClient from "./agentActivity/ApnsClient.ts";
import * as ApnsProviderTokens from "./agentActivity/ApnsProviderTokens.ts";
import * as ApnsDeliveryQueue from "./agentActivity/ApnsDeliveryQueue.ts";
import * as ApnsDeliveries from "./agentActivity/ApnsDeliveries.ts";
import * as CloudflareApiPause from "./environments/CloudflareApiPause.ts";
import * as EnvironmentConnector from "./environments/EnvironmentConnector.ts";
import * as EnvironmentLinker from "./environments/EnvironmentLinker.ts";
import * as HostRequests from "./environments/HostRequests.ts";
import * as EnvironmentPublishSignatures from "./environments/EnvironmentPublishSignatures.ts";
import * as ManagedEndpointProvider from "./environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "./environments/ManagedEndpointReaper.ts";
import * as ManagedTunnelLimits from "./environments/ManagedTunnelLimits.ts";
import * as T3ChatAccounts from "./t3chat/T3ChatAccounts.ts";
import * as MobileRegistrations from "./agentActivity/MobileRegistrations.ts";
import * as HookForwarder from "./hooks/HookForwarder.ts";
import * as ManagedTunnelBinding from "./environments/ManagedTunnelBinding.ts";
import * as AccountDeletion from "./accounts/AccountDeletion.ts";
import * as AccountEmails from "./accounts/AccountEmails.ts";
import * as HeldHooks from "./hooks/HeldHooks.ts";
import * as HookInbox from "./hooks/HookInbox.ts";
import * as HookInboxObject from "./hooks/HookInboxObject.ts";
import * as MobileTelemetry from "./mobileTelemetry/MobileTelemetry.ts";

/** The one object every request reaches: its SQLite database is the relay's whole state. */
export const RELAY_OBJECT_NAME = "relay";

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

export class RelayObject extends Cloudflare.DurableObject<
  RelayObject,
  {
    readonly runCron: () => Call<void>;
    /** The tags of failed deliveries; any failure retries the whole batch. */
    readonly processApnsBatch: (bodies: ReadonlyArray<unknown>) => Call<ReadonlyArray<string>>;
    /** The failure's tag, or null once delivered. */
    readonly processFcmDelivery: (body: unknown) => Call<string | null>;
  }
>()("RelayObject") {}

const layerWebcrypto = Layer.mergeAll(
  Digest.layerWebCrypto,
  Mac.layerWebCrypto,
  Signature.layerWebCrypto,
).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));

const layerHttpPlatformNotSupported = Layer.succeed(HttpPlatform.HttpPlatform, {
  platform: "web",
  compression: {
    algorithms: new Set<HttpPlatform.CompressionAlgorithm>(),
    compressResponse: (response) => Effect.succeed(response),
  },
  fileResponse: Effect.fn("HttpPlatform.fileResponse")(function () {
    return Effect.die("Relay API does not serve filesystem responses");
  }),
  fileWebResponse: Effect.fn("HttpPlatform.fileWebResponse")(function () {
    return Effect.die("Relay API does not serve file responses");
  }),
});

const layerRelayApi = Layer.mergeAll(
  RelayHttpApi.layerHealthApi,
  RelayHttpApi.layerMetadataApi,
  RelayHttpApi.layerMobileApi,
  RelayHttpApi.layerClientApi,
  RelayHttpApi.layerTokenApi,
  RelayHttpApi.layerDpopClientApi,
  RelayHttpApi.layerServerApi,
  RelayHttpApi.layerHostEnrollmentApi,
);

const CloudMintKeyPair = Alchemy.KeyPair("CloudMintKeyPair");
const ApnsDeliveryJobSigningSecret = Alchemy.makeRandom("ApnsDeliveryJobSigningSecret", {
  bytes: 32,
});

export const layer = RelayObject.make(
  Effect.gen(function* () {
    const { relayPublicOrigin, stage, relayApiZoneName } = yield* RelayDeploymentConfig;
    const apnsDeliveryQueue = yield* RelayApnsDeliveryQueue;
    const fcmDeliveryQueue = yield* RelayFcmDeliveryQueue;
    const cloudMintKeyPair = yield* CloudMintKeyPair;
    const managedEndpointZone = yield* ManagedEndpointZone;
    const randomApnsDeliveryJobSigningSecret = yield* ApnsDeliveryJobSigningSecret;
    const observability = yield* RelayObservability;
    const migrations = yield* Cloudflare.SqlMigrations(RelayDb.RELAY_MIGRATIONS_DIR);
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
    const apnsDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(apnsDeliveryQueue);
    const fcmDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(fcmDeliveryQueue);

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
    const accountEmail = (yield* AccountEmails.accountEmailEnabledConfig)
      ? yield* Cloudflare.Email.Send(
          yield* Cloudflare.Email.SendEmail("ACCOUNT_EMAIL", {
            allowedSenderAddresses: [accountEmailSender.address],
          }),
        )
      : undefined;

    return Effect.gen(function* () {
      const alchemyRuntimeContext = yield* Alchemy.RuntimeContext;
      const db = yield* Drizzle.DurableObject({ migrations });
      // Built per instance: request handlers rebuild their layers, and the pause must outlive one.
      const cloudflareApiPause = yield* CloudflareApiPause.make;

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

      const layerRuntime = Layer.empty.pipe(
        Layer.provideMerge(MobileRegistrations.layer),
        Layer.provideMerge(AgentActivityPublisher.layer),
        Layer.provideMerge(EnvironmentConnector.layer),
        Layer.provideMerge(
          HostRequests.layer.pipe(
            Layer.provideMerge(EnvironmentLinker.layer),
            Layer.provideMerge(
              Layer.mergeAll(HostRequests.layerStore, HostRequests.layerClerkAccountAddresses),
            ),
          ),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            EnvironmentPublishSignatures.layer,
            ManagedEndpointReaper.layer,
            HeldHooks.layer,
            AccountDeletion.layer.pipe(
              Layer.provide(
                accountEmail === undefined
                  ? AccountEmails.layerDiscard
                  : AccountEmails.layer({
                      from: accountEmailSender.address,
                      send: (message) =>
                        accountEmail
                          .send(message)
                          .pipe(
                            Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
                          ),
                    }),
              ),
            ),
          ),
        ),
        Layer.provideMerge(
          ManagedEndpointProvider.layerCloudflareBindings(
            managedEndpointTunnelBinding,
            managedEndpointDnsBinding,
            alchemyRuntimeContext,
          ),
        ),
        Layer.provideMerge(DpopProofs.layer),
        Layer.provideMerge(ApnsDeliveries.layer),
        Layer.provideMerge(
          FcmDeliveries.layer.pipe(
            Layer.provide(
              Layer.succeed(FcmDeliveryQueueSender.FcmDeliveryQueueSender, {
                send: Effect.fn("FcmDeliveryQueueSender.send")(
                  function* (body) {
                    return yield* fcmDeliveryQueueSender.send(body);
                  },
                  Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
                ),
              }),
            ),
            Layer.provideMerge(
              FcmClient.layer.pipe(
                Layer.provide(FcmAssertionSigner.layer),
                Layer.provide(
                  Layer.succeed(WebCrypto.WebCrypto, { subtle: globalThis.crypto.subtle }),
                ),
              ),
            ),
          ),
        ),
        Layer.provideMerge(ApnsClient.layer.pipe(Layer.provideMerge(ApnsProviderTokens.layer))),
        Layer.provideMerge(
          ApnsDeliveryQueue.layerCloudflareQueues(apnsDeliveryQueueSender, alchemyRuntimeContext),
        ),
        Layer.provideMerge(Layer.mergeAll(AgentActivityRows.layer, Devices.layer, layerHookInbox)),
        Layer.provideMerge(EnvironmentCredentials.layer),
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(CloudflareApiPause.CloudflareApiPause, cloudflareApiPause),
            EnvironmentLinks.layer,
            ManagedEndpointAllocations.layer,
            ManagedTunnelLimits.layer,
          ),
        ),
        Layer.provideMerge(Layer.mergeAll(LiveActivities.layer, T3ChatAccounts.layer)),
        Layer.provideMerge(DeliveryAttempts.layer),
        Layer.provideMerge(RelayTokens.layer.pipe(Layer.provideMerge(CloudMintSigner.layer))),
        Layer.provideMerge(
          RelayDb.RelayTransactions.layer.pipe(
            Layer.provideMerge(Layer.succeed(RelayDb.RelayDb, db)),
          ),
        ),
        Layer.provideMerge(Layer.effect(RelayConfiguration.RelayConfiguration, loadSettings)),
        Layer.provideMerge(Layer.mergeAll(layerWebcrypto, FetchHttpClient.layer)),
      );
      // Built once per instance; the Worker this replaced rebuilt these services on every request.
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

      // `fetch` rebuilds its layers per request; the source map cache must outlive one.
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
      const layerMobileTelemetryForward = (
        axiom: Option.Option.Value<typeof mobileTelemetryAxiom>,
      ) =>
        MobileTelemetry.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.effect(
                MobileTelemetry.MobileTelemetrySettings,
                Effect.gen(function* () {
                  return MobileTelemetry.MobileTelemetrySettings.of({
                    axiomToken: yield* axiom.token,
                    destinations: {
                      traces: { url: yield* axiom.tracesUrl, dataset: yield* axiom.tracesDataset },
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
        );
      const layerMobileTelemetry = Option.match(mobileTelemetryAxiom, {
        onNone: () => MobileTelemetry.layerDiscard,
        onSome: layerMobileTelemetryForward,
      });

      const layerApp = Layer.mergeAll(
        layerRelayApi.pipe(
          Layer.provide(layerHostRequestRateLimiter),
          Layer.provide(layerAgentActivityPublishRateLimiter),
        ),
        HookForwarder.layerApi.pipe(
          Layer.provide(HookForwarder.layer),
          Layer.provide(layerHookRateLimiter),
        ),
        MobileTelemetry.layerApi.pipe(Layer.provide(layerMobileTelemetry)),
        AccountDeletion.layerApi,
      ).pipe(
        Layer.provideMerge(RelayHttpApi.layerClientAuth),
        Layer.provideMerge(RelayHttpApi.layerDpopClientAuth),
        Layer.provideMerge(RelayHttpApi.layerEnvironmentAuth),
        Layer.provide(Layer.succeedContext(runtime)),
      );

      const runCron = Effect.all(
        [
          Effect.partition(
            [
              DpopProofs.DpopProofReplay.use((proofs) => proofs.pruneExpired),
              AgentActivityRows.AgentActivityRows.use((rows) => rows.prune),
              DeliveryAttempts.DeliveryAttempts.use((attempts) => attempts.pruneExpired),
              HostRequests.HostRequests.use((requests) => requests.pruneExpired),
              LiveActivities.LiveActivities.use((activities) => activities.clearExpiredAggregates),
              Devices.Devices.use((devices) => devices.pruneTokenless),
              EnvironmentLinks.EnvironmentLinks.use((links) => links.pruneRevoked),
              EnvironmentCredentials.EnvironmentCredentials.use(
                (credentials) => credentials.pruneRevoked,
              ),
            ],
            (cleanup) => Unify.unify(cleanup),
            { concurrency: "unbounded" },
          ).pipe(
            Effect.flatMap(([, failures]) =>
              failures.length > 0
                ? Effect.logWarning("Failed to prune expired relay state", {
                    failures: failures.map((failure) => failure._tag),
                  })
                : Effect.void,
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to prune expired relay state", { cause }),
            ),
          ),
          AccountDeletion.AccountDeletion.pipe(
            Effect.flatMap((accounts) => accounts.processPending.pipe(Effect.timeout("2 minutes"))),
            Effect.tap((result) =>
              result.failed > 0
                ? Effect.logError("Account deletions failed; retrying next sweep", result)
                : Effect.void,
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logError("Failed to process account deletions", { cause }),
            ),
          ),
          ManagedEndpointReaper.ManagedEndpointReaper.pipe(
            Effect.flatMap((reaper) => reaper.sweep.pipe(Effect.timeout("2 minutes"))),
            Effect.tap((result) =>
              result.scanned > 0
                ? Effect.logInfo("Finished managed tunnel cleanup", result)
                : Effect.void,
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to clean up inactive managed tunnels", { cause }),
            ),
          ),
          AgentActivityPublisher.AgentActivityPublisher.pipe(
            Effect.flatMap((publisher) => publisher.endIdleLiveActivities),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to end idle Live Activities", { cause }),
            ),
          ),
        ],
        { concurrency: 5, discard: true },
      ).pipe(
        Effect.withSpan("relay.cron.prune_expired_state"),
        Observability.withSchemaErrorSpanAttributes,
        Effect.provide(runtime),
        Effect.catchCause((cause) => Effect.logError("Relay cron failed", { cause })),
      );

      const fetch = yield* Layer.merge(
        Layer.mergeAll(
          HttpApiBuilder.layer(RelayApi, { openapiPath: "/openapi.json" }).pipe(
            Layer.provide(layerApp),
          ),
          HttpApiScalar.layer(RelayApi, { path: "/docs" }),
          RelayHttpApi.layerDocsRedirectRoute,
        ).pipe(
          Layer.provide([Etag.layerWeak, layerHttpPlatformNotSupported, RelayHttpApi.layerCors]),
        ),
        RelayHttpApi.layerNotFoundRoute,
      ).pipe(
        HttpRouter.toHttpEffect,
        Effect.provideService(HttpRouter.RouterConfig, RELAY_HTTP_ROUTER_CONFIG),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        withoutCapturedParentSpan,
        Effect.map((httpEffect) =>
          traceRelayHttpRequestWith(httpEffect, Layer.empty).pipe(
            Observability.withSchemaErrorSpanAttributes,
            // Route handlers already hold their build context; this satisfies their declared needs.
            Effect.provide(runtime),
          ),
        ),
      );

      return {
        fetch,
        runCron: () => runCron,
        processApnsBatch: (bodies: ReadonlyArray<unknown>) =>
          ApnsDeliveries.ApnsDeliveries.use((deliveries) =>
            deliveries.processBatch(Stream.fromIterable(bodies.map((body) => ({ body })))),
          ).pipe(
            Effect.provide(runtime),
            Effect.match({
              onSuccess: (): ReadonlyArray<string> => [],
              onFailure: (errors) => errors.map((error) => error._tag),
            }),
            Effect.catchCause((cause) =>
              Effect.logError("APNs delivery batch failed", { cause }).pipe(Effect.as(["Defect"])),
            ),
          ),
        processFcmDelivery: (body: unknown) =>
          FcmDeliveries.FcmDeliveries.use((deliveries) => deliveries.process(body)).pipe(
            Effect.provide(runtime),
            Effect.match({ onSuccess: () => null, onFailure: (error) => error._tag }),
            Effect.catchCause((cause) =>
              Effect.logError("FCM delivery failed", { cause }).pipe(Effect.as("Defect")),
            ),
          ),
      };
    });
  }).pipe(Effect.orDie),
);
