import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  HttpQuotaResponse,
  UsageLimitSourceError,
  type UsageLimitSourceConsumeResetCreditInput,
  type ProviderConsumeResetCreditResult,
  type UsageLimitSourceSnapshot,
  type UsageLimitSourceAuthInput,
  type UsageLimitSourceAuthState,
  type UsageLimitSourceRoutingInput,
} from "@t3tools/contracts/providerUsageLimits";
import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  UsageLimitSourceConfig,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { settingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import type { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { hubRoutes, planUsageWindows, windowLimitsModel } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClientError from "effect/http/HttpClientError";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { resolveSettingsSecrets } from "../secrets/settingsSecretValue.ts";
import * as Settings from "../serverSettings.ts";
import { type CliproxyHub, makeCliproxyApi } from "./cliproxyApi.ts";
import {
  balancedQuotaRouting,
  type HubRoutingActivity,
  soonestResetPriorities,
} from "./hubRoutingPriorities.ts";

const decodeHttpQuotaJson = Schema.decodeUnknownEffect(Schema.fromJsonString(HttpQuotaResponse));
const decodeHttpQuotaResponse = Effect.fn("UsageLimitSources.decodeHttpQuotaResponse")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  let bytes = 0;
  const text = yield* response.stream.pipe(
    Stream.mapEffect((chunk) => {
      bytes += chunk.byteLength;
      return bytes > 1024 * 1024
        ? Effect.fail(
            new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: "HTTP quota response exceeds 1 MiB.",
            }),
          )
        : Effect.succeed(chunk);
    }),
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => text + chunk,
    ),
  );
  return yield* decodeHttpQuotaJson(text);
});

export class UsageLimitSources extends Context.Service<
  UsageLimitSources,
  {
    readonly current: Effect.Effect<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly streamChanges: Stream.Stream<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly refresh: Effect.Effect<void>;
    readonly setRouting: (
      input: UsageLimitSourceRoutingInput,
    ) => Effect.Effect<void, UsageLimitSourceError>;
    readonly reauthenticate: (
      input: UsageLimitSourceAuthInput,
      owner: AuthSessionId,
    ) => Effect.Effect<UsageLimitSourceAuthState, UsageLimitSourceError>;
    readonly consumeResetCredit: (
      input: UsageLimitSourceConsumeResetCreditInput,
    ) => Effect.Effect<ProviderConsumeResetCreditResult, UsageLimitSourceError>;
  }
>()("t3/usage/UsageLimitSources") {}

function sourceLabel(id: string, config: UsageLimitSourceConfig): string {
  if (config.label) return config.label;
  const fallback = id.trim() || "Usage limit source";
  try {
    return new URL(config.url).host || fallback;
  } catch {
    return fallback;
  }
}

/**
 * A refused read of one account keeps its last good reading, as provider probes keep their bars
 * (see ServerProviderUsageLimits); a reading with none to keep stays listed as unreadable.
 */
function keepLastGoodReadings(
  previous: ReadonlyArray<UsageLimitSourceSnapshot>,
  next: ReadonlyArray<UsageLimitSourceSnapshot>,
): ReadonlyArray<UsageLimitSourceSnapshot> {
  return next.map((source) => {
    // Auth file names can be reused, so only the same hub and login may lend a reading.
    const before = previous.find(
      (candidate) => candidate.id === source.id && candidate.endpoint === source.endpoint,
    );
    if (!before) return source;
    return {
      ...source,
      accounts: source.accounts.map((account) => {
        if (account.auth?.status === "needsSignIn") return account;
        if (account.usageLimits.unavailable?.reason !== "probeFailed") return account;
        // Without a listed login, a reused auth file name cannot be told apart from the old one.
        if (account.email === undefined && account.workspaceId === undefined) return account;
        const last = before.accounts.find(
          (candidate) =>
            candidate.id === account.id &&
            candidate.driver === account.driver &&
            // Fingerprinted Antigravity readings omit the listed identity, so they are never lent.
            candidate.usageLimits.credentialFingerprint === undefined &&
            candidate.email === account.email &&
            candidate.workspaceId === account.workspaceId,
        );
        if (!last || last.usageLimits.unavailable) return account;
        // Only the reading is lent; an unread model list stays unknown.
        return { ...last, ...account, usageLimits: last.usageLimits };
      }),
    };
  });
}

function samePlainValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index += 1) {
      if (!samePlainValue(left[index], right[index])) return false;
    }
    return true;
  }
  const before = left as Record<string, unknown>;
  const after = right as Record<string, unknown>;
  for (const key of Object.keys(before)) {
    if (!samePlainValue(before[key], Object.hasOwn(after, key) ? after[key] : undefined)) {
      return false;
    }
  }
  for (const key of Object.keys(after)) {
    if (!Object.hasOwn(before, key) && after[key] !== undefined) {
      return false;
    }
  }
  return true;
}

function watchedUsageLimitSettings(
  settings: Pick<ServerSettings, "usageLimitSources" | "secretProviders">,
) {
  const hasEnabledSecretSource = Object.values(settings.usageLimitSources).some(
    (config) => config.enabled && typeof config.managementKey !== "string",
  );
  return {
    usageLimitSources: settings.usageLimitSources,
    ...(hasEnabledSecretSource ? { secretProviders: settings.secretProviders } : {}),
  };
}

function missingManagementKey(config: UsageLimitSourceConfig): string {
  return typeof config.managementKey === "string"
    ? "No management key configured."
    : "Could not read the management key from its secret provider.";
}

// Each hub read makes management calls for every account, so minute-long health checks read it less often.
const HUB_AUTOMATIC_READ_INTERVAL_MS = 5 * 60_000;

/** @public */
export const make = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const http = yield* HttpClient.HttpClient;
  const settingsService = yield* Settings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const readManagementKey = Effect.fn("UsageLimitSources.readManagementKey")(function* (
    config: UsageLimitSourceConfig,
  ) {
    const resolved = yield* resolveSettingsSecrets(secrets, UsageLimitSourceConfig, config);
    return settingsSecretLiteral(resolved.managementKey);
  });
  const stateRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([]);
  const activityRef = yield* Ref.make<
    ReadonlyMap<string, { readonly endpoint: string; readonly activity: HubRoutingActivity }>
  >(new Map());
  const authRequests = new Map<
    string,
    {
      readonly owner: AuthSessionId;
      readonly sourceId: UsageLimitSourceId;
      readonly accountId: string;
      readonly hub: CliproxyHub;
      readonly expiresAt: number;
      readonly login: Effect.Success<ReturnType<typeof api.startReauthentication>>;
      callbackSubmitted: boolean;
    }
  >();
  // Hubs whose priorities this server wrote, kept so turning steering off can reset them.
  const steeredRef = yield* Ref.make<
    ReadonlyMap<
      UsageLimitSourceId,
      {
        readonly hub: CliproxyHub;
        readonly accountIds: ReadonlyArray<string>;
        readonly managesWeights: boolean;
      }
    >
  >(new Map());
  const changes = yield* Effect.acquireRelease(
    PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>(),
    PubSub.shutdown,
  );

  const readSource = Effect.fn("UsageLimitSources.readSource")(function* (
    id: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const url = URL.parse(config.url);
    const base = {
      id,
      kind: config.kind,
      label: sourceLabel(id, config),
      ...(config.kind === "cliproxy" && url && /^https?:$/.test(url.protocol)
        ? {
            origin: url.origin,
            endpoint: `${url.origin}${url.pathname.replace(/(\/management\.html)?\/*$/i, "")}`,
          }
        : {}),
      // A token or query can scope the dataset, and neither may reach clients, so only an
      // anonymous bare URL names a source that environments share. Its path is kept as is.
      ...(config.kind === "http" &&
      url &&
      /^https?:$/.test(url.protocol) &&
      !url.search &&
      config.managementKey === ""
        ? { endpoint: `${url.origin}${url.pathname}` }
        : {}),
      checkedAt,
    } as const;
    const managementKey = yield* readManagementKey(config);
    if (config.kind === "http") {
      if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
        return { ...base, accounts: [], error: "Invalid HTTP quota source URL." };
      }
      if (typeof config.managementKey !== "string" && !managementKey) {
        return { ...base, accounts: [], error: "Could not resolve the quota source token." };
      }
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("Accept", "application/json"),
      );
      const result = yield* http
        .execute(
          managementKey
            ? request.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${managementKey}`))
            : request,
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(decodeHttpQuotaResponse),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.timeout("10 seconds"),
          Effect.result,
        );
      return result._tag === "Success"
        ? { ...base, accounts: [], quotaAccounts: result.success.accounts }
        : { ...base, accounts: [], error: "Could not read the HTTP quota source." };
    }
    if (managementKey.length === 0) {
      return { ...base, accounts: [], error: missingManagementKey(config) };
    }
    const hub = { url: config.url, managementKey };
    const accounts = yield* api.readAccounts(hub).pipe(Effect.result);
    if (accounts._tag === "Failure") {
      yield* Effect.logDebug("usage limit source read failed", { id, cause: accounts.failure });
      return { ...base, accounts: [], error: accounts.failure.detail };
    }
    const { unreadProviders } = accounts.success;
    let shown = accounts.success.accounts;
    if (
      config.routeBySoonestReset ||
      config.balancedQuotaRouting ||
      Object.keys(config.accountRoutingOverrides ?? {}).length
    ) {
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const before = (yield* Ref.get(steeredRef)).get(id);
      const managesWeights =
        !!config.balancedQuotaRouting ||
        !!before?.managesWeights ||
        !!Object.keys(config.accountRoutingOverrides ?? {}).length;
      let routing: ReadonlyMap<string, { priority: number; weight?: number }>;
      if (config.balancedQuotaRouting && !config.routeBySoonestReset) {
        const previous = (yield* Ref.get(activityRef)).get(id);
        const result = balancedQuotaRouting(
          accounts.success.accounts,
          now,
          previous && previous.endpoint === base.endpoint ? previous.activity : undefined,
          config.quotaCapacityWeights,
        );
        routing = result.routing;
        yield* Ref.update(activityRef, (current) =>
          new Map(current).set(id, {
            endpoint: base.endpoint ?? config.url,
            activity: result.activity,
          }),
        );
      } else {
        const priorities = config.routeBySoonestReset
          ? soonestResetPriorities(accounts.success.accounts, now)
          : new Map<string, number>();
        routing = new Map(
          [...priorities].map(([accountId, priority]) => [
            accountId,
            { priority, ...(managesWeights ? { weight: 1 } : {}) },
          ]),
        );
      }
      const desired = new Map(routing);
      for (const account of accounts.success.accounts) {
        const override = config.accountRoutingOverrides?.[account.id];
        if (override) desired.set(account.id, override);
      }
      yield* Ref.update(steeredRef, (steered) =>
        new Map(steered).set(id, {
          hub,
          accountIds: [
            ...new Set([
              ...desired.keys(),
              ...(before?.hub.url === hub.url ? before.accountIds : []),
            ]),
          ],
          managesWeights,
        }),
      );
      const updated = yield* api.setRouting(hub, desired).pipe(Effect.result);
      if (updated._tag === "Failure") {
        yield* Effect.logWarning("usage limit source priorities failed", {
          id,
          detail: updated.failure.detail,
        });
      } else {
        shown = accounts.success.accounts.map((account) => ({
          ...account,
          routing: {
            weight: desired.get(account.id)?.weight ?? account.routing?.weight ?? 1,
            priority: desired.get(account.id)?.priority ?? account.routing?.priority ?? 0,
            manual: config.accountRoutingOverrides?.[account.id] !== undefined,
          },
        }));
      }
    }
    return {
      ...base,
      accounts: shown,
      ...(unreadProviders.length > 0 ? { unreadProviders } : {}),
    };
  });

  const publish = Effect.fn("UsageLimitSources.publish")(function* (
    next: ReadonlyArray<UsageLimitSourceSnapshot>,
  ) {
    const changed = yield* Ref.modify(stateRef, (previous) =>
      samePlainValue(previous, next) ? [false, previous] : [true, next],
    );
    if (changed) yield* PubSub.publish(changes, next);
  });

  // A hub that is off, removed or no longer steered gets default priorities back; a failed reset retries next refresh.
  const releaseUnsteered = Effect.fn("UsageLimitSources.releaseUnsteered")(function* (
    steering: ReadonlySet<string>,
  ) {
    const steered = yield* Ref.get(steeredRef);
    yield* Effect.forEach(
      [...steered].filter(([id]) => !steering.has(id)),
      ([id, { hub, accountIds, managesWeights }]) =>
        api
          .setRouting(
            hub,
            new Map(
              accountIds.map((accountId) => [
                accountId,
                { priority: 0, ...(managesWeights ? { weight: 1 } : {}) },
              ]),
            ),
          )
          .pipe(
            Effect.andThen(
              Ref.update(steeredRef, (current) => {
                const next = new Map(current);
                next.delete(id);
                return next;
              }),
            ),
            Effect.andThen(
              Ref.update(activityRef, (current) => {
                const next = new Map(current);
                next.delete(id);
                return next;
              }),
            ),
            Effect.catch((error) =>
              Effect.logWarning("usage limit source priority reset failed", {
                id,
                detail: error.detail,
              }),
            ),
          ),
      { concurrency: 4, discard: true },
    );
  });

  // Serialize refreshes so slow old-settings reads cannot resurrect removed sources after newer refreshes.
  const refreshLock = yield* Semaphore.make(1);
  const refreshSources = Effect.fn("UsageLimitSources.refresh")(
    function* (automatic: boolean) {
      const settings = yield* settingsService.getSettings.pipe(
        Effect.orElseSucceed((): ServerSettings | null => null),
      );
      const entries = Object.entries(settings?.usageLimitSources ?? {}).filter(
        ([, config]) => config.enabled,
      );
      const previous = yield* Ref.get(stateRef);
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const snapshots = yield* Effect.forEach(
        entries,
        ([id, config]) => {
          const last =
            automatic && config.kind === "cliproxy"
              ? previous.find((source) => source.id === id)
              : undefined;
          return last && now - Date.parse(last.checkedAt) < HUB_AUTOMATIC_READ_INTERVAL_MS
            ? Effect.succeed(last)
            : readSource(id as UsageLimitSourceId, config);
        },
        { concurrency: "unbounded" },
      );
      yield* publish(keepLastGoodReadings(yield* Ref.get(stateRef), snapshots));
      yield* releaseUnsteered(
        new Set(
          entries.flatMap(([id, config]) =>
            config.kind === "cliproxy" &&
            (config.routeBySoonestReset ||
              config.balancedQuotaRouting ||
              Object.keys(config.accountRoutingOverrides ?? {}).length)
              ? [id]
              : [],
          ),
        ),
      );
    },
    refreshLock.withPermits(1),
    Effect.ignoreCause({ log: true }),
  );
  const refresh = refreshSources(false);
  const automaticRefresh = refreshSources(true);

  const readHubSettings = settingsService.getSettings.pipe(
    // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this detail
    Effect.mapError(() => new UsageLimitSourceError({ detail: "Could not read hub settings." })),
  );

  const setRouting = Effect.fn("UsageLimitSources.setRouting")(function* (
    input: UsageLimitSourceRoutingInput,
  ) {
    const settings = yield* readHubSettings;
    const config = settings.usageLimitSources[input.sourceId];
    if (!config?.enabled || config.kind !== "cliproxy")
      return yield* new UsageLimitSourceError({
        detail: "The usage limit source is missing or disabled.",
      });
    const managementKey = yield* readManagementKey(config);
    if (!managementKey)
      return yield* new UsageLimitSourceError({ detail: missingManagementKey(config) });
    const hub = { url: config.url, managementKey };
    const accounts = yield* api.readAccounts(hub);
    if (!accounts.accounts.some((a) => a.id === input.accountId))
      return yield* new UsageLimitSourceError({
        detail: "The hub account is missing or disabled.",
      });
    yield* api.setRouting(
      hub,
      new Map([[input.accountId, input.routing ?? { weight: 1, priority: 0 }]]),
    );
    const currentSettings = yield* readHubSettings;
    const currentConfig = currentSettings.usageLimitSources[input.sourceId];
    if (
      !currentConfig?.enabled ||
      currentConfig.url !== config.url ||
      (yield* readManagementKey(currentConfig)) !== managementKey
    )
      return yield* new UsageLimitSourceError({
        detail: "The hub settings changed. Refresh and try again.",
      });
    const overrides = { ...currentConfig.accountRoutingOverrides };
    if (input.routing) overrides[input.accountId] = input.routing;
    else delete overrides[input.accountId];
    const next = { ...currentConfig, accountRoutingOverrides: overrides };
    yield* settingsService
      .updateSettings({
        usageLimitSources: { ...currentSettings.usageLimitSources, [input.sourceId]: next },
      })
      .pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this detail
            new UsageLimitSourceError({ detail: "Could not save the account routing override." }),
        ),
      );
    const snapshot = yield* readSource(input.sourceId, next);
    yield* publish(
      (yield* Ref.get(stateRef)).map((source) =>
        source.id === input.sourceId ? snapshot : source,
      ),
    );
  }, refreshLock.withPermits(1));

  const reauthenticate = Effect.fn("UsageLimitSources.reauthenticate")(function* (
    input: UsageLimitSourceAuthInput,
    owner: AuthSessionId,
  ): Effect.fn.Return<UsageLimitSourceAuthState, UsageLimitSourceError> {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    for (const [id, request] of authRequests) if (request.expiresAt <= now) authRequests.delete(id);
    const settings = yield* readHubSettings;
    const config = settings.usageLimitSources[input.sourceId];
    if (!config?.enabled || config.kind !== "cliproxy")
      return yield* new UsageLimitSourceError({
        detail: "The usage limit source is missing or disabled.",
      });
    const managementKey = yield* readManagementKey(config);
    if (!managementKey)
      return yield* new UsageLimitSourceError({ detail: missingManagementKey(config) });
    const hub = { url: config.url, managementKey };
    if (input.action === "start") {
      for (const [id, request] of authRequests) {
        if (
          request.owner === owner &&
          request.sourceId === input.sourceId &&
          request.accountId === input.accountId
        ) {
          yield* api.cancelReauthentication(request.hub, id);
          authRequests.delete(id);
        }
      }
      if (authRequests.size >= 32)
        return yield* new UsageLimitSourceError({
          detail: "Too many pending sign-ins. Finish or cancel one first.",
        });
      const login = yield* api.startReauthentication(hub, input.accountId);
      authRequests.set(login.requestId, {
        owner,
        sourceId: input.sourceId,
        accountId: input.accountId,
        hub,
        expiresAt: now + 10 * 60_000,
        login,
        callbackSubmitted: false,
      });
      const { provider: _provider, ...state } = login;
      return { ...state, status: "waiting" };
    }
    const request = authRequests.get(input.requestId);
    if (
      !request ||
      request.owner !== owner ||
      request.sourceId !== input.sourceId ||
      request.accountId !== input.accountId ||
      request.hub.url !== hub.url ||
      request.hub.managementKey !== hub.managementKey
    ) {
      return yield* new UsageLimitSourceError({
        detail: "This sign-in is no longer available. Start again.",
      });
    }
    if (input.action === "cancel") {
      yield* api.cancelReauthentication(hub, input.requestId);
      authRequests.delete(input.requestId);
      return { requestId: input.requestId, status: "cancelled" };
    }
    if (input.action === "complete" && !request.callbackSubmitted) {
      const callback = URL.parse(input.callbackUrl.trim());
      const expected = URL.parse(
        new URL(request.login.authorizationUrl).searchParams.get("redirect_uri") ?? "",
      );
      if (
        !callback ||
        !expected ||
        callback.origin !== expected.origin ||
        callback.pathname !== expected.pathname ||
        callback.username ||
        callback.password ||
        callback.hash ||
        callback.searchParams.get("state") !== input.requestId ||
        !callback.searchParams.get("code")
      ) {
        return yield* new UsageLimitSourceError({
          detail: "Paste the callback URL from this sign-in, including its code and state.",
        });
      }
      // An ambiguous network failure must not replay an already consumed authorization code.
      request.callbackSubmitted = true;
      yield* api.completeReauthentication(hub, request.login.provider, callback.toString());
    }
    const status = yield* api.checkReauthentication(hub, input.requestId, input.accountId);
    if (status === "success") {
      authRequests.delete(input.requestId);
      const snapshot = yield* readSource(input.sourceId, config);
      yield* publish(
        (yield* Ref.get(stateRef)).map((source) =>
          source.id === input.sourceId ? snapshot : source,
        ),
      );
    }
    const { provider: _provider, ...state } = request.login;
    return { ...state, status };
  }, refreshLock.withPermits(1));

  // Shares the refresh lock so a stale in-flight read cannot overwrite a redemption.
  const consumeResetCredit = Effect.fn("UsageLimitSources.consumeResetCredit")(function* (
    input: UsageLimitSourceConsumeResetCreditInput,
  ) {
    const settings = yield* readHubSettings;
    const config = settings.usageLimitSources[input.sourceId];
    if (!config?.enabled || config.kind !== "cliproxy") {
      return yield* new UsageLimitSourceError({
        detail: "The usage limit source is missing or disabled.",
      });
    }
    const managementKey = yield* readManagementKey(config);
    if (managementKey.length === 0) {
      return yield* new UsageLimitSourceError({ detail: missingManagementKey(config) });
    }
    const result = yield* api.consume(
      { url: config.url, managementKey },
      input.accountId,
      input.creditId,
    );
    // A redemption changes the reading, so a refused re-read must not bring back the one before it.
    const snapshot = yield* readSource(input.sourceId, config);
    const previous = yield* Ref.get(stateRef);
    yield* publish(previous.map((source) => (source.id === input.sourceId ? snapshot : source)));
    return result;
  }, refreshLock.withPermits(1));

  const emptyWatchedSettings = {
    usageLimitSources: {} as ServerSettings["usageLimitSources"],
  };
  const intervalOf = (settings: ServerSettings) =>
    Duration.toMillis(
      resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
    );
  const intervalChanges = yield* Queue.sliding<void>(1);
  const lastInterval = yield* Ref.make<number | undefined>(undefined);
  const settingsChanges = (yield* settingsService.subscribeChanges).pipe(
    Stream.tap((settings) =>
      Ref.getAndSet(lastInterval, intervalOf(settings)).pipe(
        Effect.flatMap((previous) =>
          previous === intervalOf(settings)
            ? Effect.void
            : Queue.offer(intervalChanges, undefined).pipe(Effect.asVoid),
        ),
      ),
    ),
  );
  yield* Stream.concat(
    Stream.fromEffect(
      settingsService.getSettings.pipe(
        Effect.map(watchedUsageLimitSettings),
        Effect.orElseSucceed(() => emptyWatchedSettings),
      ),
    ),
    settingsChanges.pipe(Stream.map(watchedUsageLimitSettings)),
  ).pipe(
    Stream.changesWith((previous, next) => samePlainValue(previous, next)),
    Stream.drop(1),
    Stream.runForEach(() => refresh),
    Effect.forkScoped,
  );

  const interval = settingsService.getSettings.pipe(
    Effect.map(
      (settings) => resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
    ),
    Effect.orElseSucceed(() => DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL),
  );
  yield* Effect.forever(
    interval.pipe(
      Effect.tap((wait) => Ref.set(lastInterval, Duration.toMillis(wait))),
      Effect.flatMap((wait) =>
        // oxlint-disable-next-line effecttsgo/race-first-with-sleep-to-timeout -- races the interval against a settings-change signal, not a timeout
        Effect.raceFirst(
          Effect.sleep(Duration.isPositive(wait) ? wait : "60 seconds").pipe(Effect.as(true)),
          Queue.take(intervalChanges).pipe(Effect.as(false)),
        ),
      ),
      Effect.flatMap((elapsed) => (elapsed ? interval : Effect.succeed(Duration.zero))),
      Effect.flatMap((current) =>
        Duration.isPositive(current)
          ? backgroundPolicy.shouldRunScopeWork({ type: "provider-status" })
          : Effect.succeed(false),
      ),
      Effect.flatMap((shouldRun) => (shouldRun ? automaticRefresh : Effect.void)),
      Effect.ignoreCause({ log: true }),
    ),
  ).pipe(Effect.forkScoped);

  yield* refresh.pipe(Effect.forkScoped);

  return {
    current: Ref.get(stateRef),
    consumeResetCredit,
    setRouting,
    reauthenticate,
    refresh,
    get streamChanges() {
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const snapshot = yield* Ref.get(stateRef);
          return Stream.concat(Stream.make(snapshot), Stream.fromSubscription(subscription)).pipe(
            Stream.changesWith((previous, next) => samePlainValue(previous, next)),
          );
        }),
      );
    },
  } satisfies UsageLimitSources["Service"];
});

export const layer = Layer.effect(UsageLimitSources, make).pipe(
  Layer.provide(SecretResolverLayer.layer),
);

/** A hub returns a usage limit only when every account it routes the model to is spent. */
export function hubPoolResetAt(
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  driver: ProviderDriverKind,
  model: string | null,
  now: number,
): string | null {
  let earliest: number | null = null;
  const routes = hubRoutes(sources, driver, model);
  for (const account of sources.flatMap((source) => source.accounts).filter(routes)) {
    // An unread account may be the one still blocked, so its refill is unknown.
    if (account.usageLimits.unavailable) return null;
    const spent = account.usageLimits.windows.filter(
      (window) => window.usedPercent >= 100 && windowLimitsModel(window, model),
    );
    if (spent.length === 0) return null;
    const resets = spent.map((window) => Date.parse(window.resetsAt ?? ""));
    if (resets.some((reset) => !Number.isFinite(reset))) return null;
    const recoversAt = Math.max(...resets);
    if (recoversAt <= now) return null;
    earliest = earliest === null ? recoversAt : Math.min(earliest, recoversAt);
  }
  return earliest === null ? null : DateTime.formatIso(DateTime.makeUnsafe(earliest));
}

/** Whether a read newer than `since` shows an account the hub routes the model to with room. */
export function hubRouteOpen(
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  driver: ProviderDriverKind,
  model: string,
  since: number,
  now: number,
): boolean {
  const routes = hubRoutes(sources, driver, model, { requireListedModel: true });
  return sources
    .flatMap((source) => source.accounts)
    .filter(routes)
    .some(({ driver: accountDriver, usageLimits }) => {
      if (usageLimits.unavailable || !(Date.parse(usageLimits.checkedAt) > since)) return false;
      const windows = planUsageWindows(accountDriver, usageLimits.windows);
      const hasPlan =
        accountDriver === "claudeAgent" &&
        windows.some((w) => w.id === "five_hour" || w.id === "seven_day");
      const applicable = windows.filter(
        (w) =>
          !(hasPlan && w.id === "monthly_spend") &&
          windowLimitsModel(w, model) &&
          (!w.modelIds || w.modelIds.includes(model)) &&
          (!w.providerIds || w.providerIds.includes(model.split("/")[0] ?? "")),
      );
      return (
        applicable.length > 0 &&
        applicable.every(
          (w) => w.overageAllowed || w.usedPercent < 100 || Date.parse(w.resetsAt ?? "") <= now,
        )
      );
    });
}

export class UsageLimitResetFallback extends Context.Reference<{
  readonly resetAt: (
    driver: ProviderDriverKind,
    endpoint: string,
    model: string | null,
  ) => Effect.Effect<string | null>;
}>("t3/usage/UsageLimitResetFallback", {
  defaultValue: () => ({ resetAt: () => Effect.succeed(null) }),
}) {}

export const layerResetFallback = Layer.effect(
  UsageLimitResetFallback,
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources;
    return {
      resetAt: Effect.fn("UsageLimitResetFallback.resetAt")(function* (driver, endpoint, model) {
        // Only the hub at the instance's endpoint serves its turns.
        const atEndpoint = Effect.map(sources.current, (current) =>
          current.filter((source) => source.origin === endpoint),
        );
        if ((yield* atEndpoint).length === 0) return null;
        // The pool usually ran out after the last poll, so the cached accounts still show room.
        yield* sources.refresh.pipe(Effect.timeout("5 seconds"), Effect.ignore);
        return hubPoolResetAt(
          yield* atEndpoint,
          driver,
          model,
          DateTime.toEpochMillis(yield* DateTime.now),
        );
      }),
    };
  }),
);
