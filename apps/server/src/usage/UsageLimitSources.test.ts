import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  SecretProviderId,
  ServerConfigStreamEvent,
  UsageLimitSourceId,
  AuthSessionId,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const encodeConfigEvent = Schema.encodeSync(ServerConfigStreamEvent);

it.effect(
  "reauthenticates only the selected account for its initiating session and never replays a callback",
  () => {
    const sourceId = UsageLimitSourceId.make("hub-auth");
    const accountId = "expired.json";
    const owner = AuthSessionId.make("owner");
    const other = AuthSessionId.make("other");
    const now = Date.parse("2026-11-26T12:00:00Z");
    let authorized = false;
    let confirmedAccountId = accountId;
    let callbackCount = 0;
    let requestCount = 0;
    let cancelCount = 0;
    const config = {
      kind: "cliproxy" as const,
      url: "http://hub.test",
      managementKey: "key",
      enabled: true,
    };
    return Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const sources = yield* UsageLimitSources.make;
      yield* sources.refresh;
      expect((yield* sources.current)[0]?.accounts[0]?.auth?.status).toBe("needsSignIn");
      const started = yield* sources.reauthenticate(
        { sourceId, accountId, action: "start" },
        owner,
      );
      expect(started.status).toBe("waiting");
      const check = { sourceId, accountId, requestId: started.requestId, action: "check" as const };
      expect((yield* sources.reauthenticate(check, other).pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      const callbackUrl = `http://localhost:54545/callback?code=synthetic-code&state=${started.requestId}`;
      for (const wrongUrl of [
        callbackUrl.replace("localhost", "example.com"),
        callbackUrl.replace(started.requestId, "wrong-state"),
      ]) {
        expect(
          (yield* sources
            .reauthenticate({ ...check, action: "complete", callbackUrl: wrongUrl }, owner)
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
      }
      expect(callbackCount).toBe(0);
      const complete = { ...check, action: "complete" as const, callbackUrl };
      expect((yield* sources.reauthenticate(complete, owner)).status).toBe("waiting");
      expect((yield* sources.reauthenticate(complete, owner)).status).toBe("waiting");
      expect(callbackCount).toBe(1);
      authorized = true;
      confirmedAccountId = "different.json";
      expect((yield* sources.reauthenticate(check, owner).pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      confirmedAccountId = accountId;
      expect((yield* sources.reauthenticate(check, owner)).status).toBe("success");
      const after = (yield* sources.current)[0]?.accounts[0];
      expect(after?.auth).toBeUndefined();
      expect(after?.usageLimits.windows[0]?.usedPercent).toBe(100);
      expect((yield* sources.reauthenticate(check, owner).pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      const next = yield* sources.reauthenticate({ sourceId, accountId, action: "start" }, owner);
      expect(
        (yield* sources.reauthenticate(
          { ...check, requestId: next.requestId, action: "cancel" },
          owner,
        )).status,
      ).toBe("cancelled");
      expect(cancelCount).toBe(1);
      const expiring = yield* sources.reauthenticate(
        { sourceId, accountId, action: "start" },
        owner,
      );
      yield* TestClock.setTime(now + 10 * 60_000 + 1);
      expect(
        (yield* sources
          .reauthenticate({ ...check, requestId: expiring.requestId }, owner)
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
    }).pipe(
      Effect.provide([
        ServerSettings.layerTest({ usageLimitSources: { [sourceId]: config } }),
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunScopeWork: () => Effect.succeed(false),
        }),
        Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
        }),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              const url = new URL(request.url);
              const body =
                request.body._tag === "Uint8Array"
                  ? JSON.parse(new TextDecoder().decode(request.body.body))
                  : undefined;
              const reply = (value: unknown) =>
                HttpClientResponse.fromWeb(request, Response.json(value));
              if (url.pathname.endsWith("/credentials"))
                return reply({
                  files: [
                    {
                      id: accountId,
                      auth_index: "index",
                      provider: "claude",
                      email: "sample@example.com",
                      requires_sign_in: !authorized,
                    },
                  ],
                });
              if (url.pathname.endsWith("/models"))
                return HttpClientResponse.fromWeb(request, Response.json({}, { status: 404 }));
              if (url.pathname.endsWith("/oauth/auth-url")) {
                expect(body).toEqual({ name: accountId, is_webui: false });
                const state = `request-${++requestCount}`;
                return reply({
                  state,
                  url: `https://claude.ai/oauth/authorize?state=${state}&redirect_uri=${encodeURIComponent("http://localhost:54545/callback")}`,
                  target_auth_id: accountId,
                });
              }
              if (url.pathname.endsWith("/oauth/callback")) {
                expect(body.provider).toBe("claude");
                expect(new URL(body.redirect_url).searchParams.get("code")).toBe("synthetic-code");
                callbackCount++;
                return reply({ status: "ok" });
              }
              if (url.pathname.endsWith("/oauth/status"))
                return reply(
                  authorized ? { status: "ok", auth_id: confirmedAccountId } : { status: "wait" },
                );
              if (url.pathname.endsWith("/oauth/session")) {
                expect(request.method).toBe("DELETE");
                cancelCount++;
                return reply({ status: "ok" });
              }
              expect(url.pathname).toBe("/v0/management/api-call");
              return reply({
                status_code: 200,
                body: JSON.stringify({
                  five_hour: null,
                  seven_day: { utilization: 100, resets_at: "2026-11-27T12:00:00Z" },
                }),
              });
            }),
          ),
        ),
        NodeCrypto.layer,
      ]),
    );
  },
);

it.effect("keeps malformed source URLs encodable for config subscribers", () =>
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const snapshots = yield* sources.current;
    expect(snapshots.map((source) => source.label)).toEqual([
      "local-hub",
      "opaque-hub",
      "Named hub",
      "hub.test:8317",
      "Usage limit source",
    ]);
    // Only an http(s) hub URL names an endpoint an agent can be sent to.
    expect(snapshots.map((source) => source.origin)).toEqual([
      undefined,
      undefined,
      undefined,
      "https://hub.test:8317",
      undefined,
    ]);
    expect(snapshots[3]?.endpoint).toBe("https://hub.test:8317/team-a");
    expect(() =>
      encodeConfigEvent({
        version: 1,
        type: "usageLimitSourcesUpdated",
        payload: { sources: snapshots },
      }),
    ).not.toThrow();
    expect(snapshots.every((source) => source.error === "No management key configured.")).toBe(
      true,
    );
  }).pipe(
    Effect.provide([
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("local-hub")]: {
            kind: "cliproxy",
            url: "localhost:8317",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make("opaque-hub")]: {
            kind: "cliproxy",
            url: "file:///tmp/hub",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make("named-hub")]: {
            kind: "cliproxy",
            url: "localhost:8317",
            label: "Named hub",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make("valid-hub")]: {
            kind: "cliproxy",
            url: "https://hub.test:8317/team-a/management.html",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make(" ")]: {
            kind: "cliproxy",
            url: "localhost:8317",
            managementKey: "",
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected network request")),
      ),
      NodeCrypto.layer,
    ]),
  ),
);

it.effect("publishes validated HTTP quotas as display-only accounts", () => {
  const window = { id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35 };
  const accounts = [
    { id: "account", label: "External plan", providerInstanceId: "work-codex", windows: [window] },
  ];
  let usedPercent = 35;
  let oversized = false;
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      expect(url.href).toBe("https://quota.test/v1");
      expect(request.headers.authorization).toBe("Bearer test-token");
      return HttpClientResponse.fromWeb(
        request,
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({
                    version: 1,
                    accounts: [{ ...accounts[0], windows: [{ ...window, usedPercent }] }],
                  }),
                ),
              );
              if (oversized) controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
              controller.close();
            },
          }),
        ),
      );
    }),
  );
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const [snapshot] = yield* sources.current;
    expect(snapshot).toMatchObject({ kind: "http", accounts: [], quotaAccounts: accounts });
    expect(snapshot?.origin).toBeUndefined();
    usedPercent = 101;
    yield* sources.refresh;
    const [failed] = yield* sources.current;
    expect(failed).toMatchObject({ accounts: [], error: "Could not read the HTTP quota source." });
    expect(failed?.quotaAccounts).toBeUndefined();
    usedPercent = 35;
    oversized = true;
    yield* sources.refresh;
    expect((yield* sources.current)[0]).toMatchObject({
      accounts: [],
      error: "Could not read the HTTP quota source.",
    });
  }).pipe(
    Effect.provide([
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("quota")]: {
            kind: "http",
            url: "https://quota.test/v1",
            managementKey: "test-token",
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(HttpClient.HttpClient, client),
      NodeCrypto.layer,
    ]),
  );
});

it.effect("reads a management key from its secret provider", () => {
  const authorizations: Array<string | undefined> = [];
  const keySource = (reference: string) => ({
    provider: SecretProviderId.make("homelab"),
    reference,
  });
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    const snapshots = yield* sources.streamChanges.pipe(
      Stream.filter((next) => next.length > 0),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    expect(snapshots.map(({ id, error }) => ({ id, error }))).toEqual([
      { id: "resolved-hub", error: undefined },
      {
        id: "unresolved-hub",
        error: "Could not read the management key from its secret provider.",
      },
    ]);
    expect(authorizations).toEqual(["Bearer resolved-key"]);
  }).pipe(
    Effect.provide([
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("resolved-hub")]: {
            kind: "cliproxy",
            url: "https://resolved.test",
            managementKey: keySource("cliproxy#key"),
            enabled: true,
          },
          [UsageLimitSourceId.make("unresolved-hub")]: {
            kind: "cliproxy",
            url: "https://unresolved.test",
            managementKey: keySource("missing#key"),
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) =>
          Effect.succeed(
            references.map((reference) =>
              reference.reference === "cliproxy#key" ? "resolved-key" : undefined,
            ),
          ),
        invalidate: () => Effect.void,
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            authorizations.push(request.headers.authorization);
            return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
          }),
        ),
      ),
      NodeCrypto.layer,
    ]),
  );
});

it.effect("keeps an account's last good reading when the hub's next read of it is refused", () => {
  let refused = true;
  let workspace = "account-a";
  let listsIdentity = true;
  const readAccount = Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    return Effect.gen(function* () {
      yield* sources.refresh;
      const [source] = yield* sources.current;
      return source?.accounts[0]?.usageLimits;
    });
  });
  return Effect.gen(function* () {
    const read = yield* readAccount;
    // Nothing to keep yet: the account stays listed as unreadable.
    expect(yield* read).toMatchObject({ windows: [], unavailable: { reason: "probeFailed" } });
    refused = false;
    const good = yield* read;
    expect(good?.windows.map((window) => window.usedPercent)).toEqual([78]);
    expect(good?.unavailable).toBeUndefined();
    refused = true;
    expect(yield* read).toEqual(good);
    // The same auth file now holds another login, whose reading is unknown.
    workspace = "account-b";
    expect(yield* read).toMatchObject({ windows: [], unavailable: { reason: "probeFailed" } });
    // A file that lists no login cannot show whether the next one is the same.
    listsIdentity = false;
    refused = false;
    yield* read;
    refused = true;
    expect(yield* read).toMatchObject({ windows: [], unavailable: { reason: "probeFailed" } });
  }).pipe(
    Effect.provide([
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("hub")]: {
            kind: "cliproxy",
            url: "http://hub.test:8317",
            managementKey: "management-secret",
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            if (
              ["/auth-files", "/credentials"].some((suffix) =>
                new URL(request.url).pathname.endsWith(suffix),
              )
            ) {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  files: [
                    {
                      id: "first.json",
                      auth_index: "a",
                      provider: "codex",
                      ...(listsIdentity
                        ? {
                            email: "first@example.com",
                            id_token: { chatgpt_account_id: workspace },
                          }
                        : {}),
                    },
                  ],
                }),
              );
            }
            const usage = {
              plan_type: "pro",
              rate_limit: {
                secondary_window: {
                  used_percent: 78,
                  reset_at: 4070908800,
                  limit_window_seconds: 604800,
                },
              },
            };
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                refused
                  ? { status_code: 429, body: "{}" }
                  : { status_code: 200, body: JSON.stringify(usage) },
              ),
            );
          }),
        ),
      ),
      NodeCrypto.layer,
    ]),
  );
});

const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const at = (hours: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + hours * 3_600_000));
const spent = (id: string, hours: number): ServerProviderUsageWindow => ({
  id,
  kind: "weekly",
  label: id,
  usedPercent: 100,
  resetsAt: at(hours),
});
const hub = (
  accounts: ReadonlyArray<{
    driver?: string;
    models?: ReadonlyArray<string>;
    windows?: ReadonlyArray<ServerProviderUsageWindow>;
    unavailable?: true;
  }>,
): UsageLimitSourceSnapshot => ({
  id: UsageLimitSourceId.make("hub"),
  kind: "cliproxy",
  label: "hub",
  checkedAt: at(0),
  accounts: accounts.map((account, index) => ({
    id: `account-${index}`,
    driver: ProviderDriverKind.make(account.driver ?? "claudeAgent"),
    ...(account.models ? { models: account.models } : {}),
    usageLimits: {
      checkedAt: at(0),
      windows: account.windows ?? [],
      ...(account.unavailable ? { unavailable: { reason: "probeFailed" as const } } : {}),
    },
  })),
});

it.each([
  {
    name: "earliest refill when every account is spent, each at its latest spent window",
    accounts: [
      { windows: [spent("five_hour", 1), spent("seven_day", 3)] },
      { windows: [spent("five_hour", 2)] },
      { driver: "codex", windows: [] },
    ],
    model: "claude-haiku-5-5",
    expected: at(2),
  },
  {
    name: "unknown while an account still has room",
    accounts: [{ windows: [spent("five_hour", 1)] }, { windows: [] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown while an account could not be read",
    accounts: [{ windows: [spent("five_hour", 1)] }, { unavailable: true as const }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown when a spent window has no reset or already reset",
    accounts: [{ windows: [{ ...spent("five_hour", 1), resetsAt: undefined }] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window blocks only its own model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window blocks its own model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-fable-5-2",
    expected: at(5),
  },
  {
    name: "no account of the driver",
    accounts: [{ driver: "codex", windows: [spent("five_hour", 1)] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  // regression: #30778 only the accounts the hub routes the model to can refill it
  {
    name: "an account of another driver the hub routes the model to counts",
    accounts: [
      { driver: "codex", models: ["gpt-5.6-sol"], windows: [spent("five_hour", 3)] },
      { models: ["claude-sonnet-4-6"], windows: [] },
    ],
    model: "gpt-5.6-sol",
    expected: at(3),
  },
  {
    name: "an account that lists no models is left out of an alias",
    accounts: [{ windows: [spent("five_hour", 1)] }, { models: [], windows: [] }],
    model: "opus",
    expected: at(1),
  },
  {
    name: "a hub thinking suffix routes by its base model",
    accounts: [
      { driver: "codex", models: ["gpt-5.2"], windows: [spent("five_hour", 3)] },
      { models: ["claude-sonnet-4-6"], windows: [] },
    ],
    model: "gpt-5.2(high)",
    expected: at(3),
  },
  {
    name: "an own-driver account whose model list was unread still counts",
    accounts: [
      { windows: [spent("five_hour", 1)] },
      {
        driver: "antigravity",
        models: ["claude-sonnet-4-6"],
        windows: [spent("3p-5h", 8)],
      },
    ],
    model: "claude-sonnet-4-6",
    expected: at(1),
  },
])("hub pool reset: $name", ({ accounts, model, expected }) => {
  expect(
    UsageLimitSources.hubPoolResetAt(
      [hub(accounts)],
      ProviderDriverKind.make("claudeAgent"),
      model,
      NOW,
    ),
  ).toBe(expected);
});

it.effect("the reset fallback refreshes its hub, and a stalled hub cannot hold the failure", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const roomLeft = { ...hub([{ windows: [spent("five_hour", 2)] }]), origin: "http://hub.test" };
    const cached = {
      ...roomLeft,
      accounts: roomLeft.accounts.map((account) => ({
        ...account,
        usageLimits: {
          ...account.usageLimits,
          windows: account.usageLimits.windows.map((window) => ({ ...window, usedPercent: 99 })),
        },
      })),
    };
    let current: ReadonlyArray<UsageLimitSourceSnapshot> = [cached];
    let refresh: Effect.Effect<void> = Effect.sync(() => {
      current = [roomLeft];
    });
    const lookup = UsageLimitSources.UsageLimitResetFallback.pipe(
      Effect.flatMap((fallback) =>
        fallback.resetAt(ProviderDriverKind.make("claudeAgent"), "http://hub.test", null),
      ),
      Effect.provide(
        UsageLimitSources.layerResetFallback.pipe(
          Layer.provide(
            Layer.mock(UsageLimitSources.UsageLimitSources)({
              current: Effect.sync(() => current),
              refresh: Effect.suspend(() => refresh),
            }),
          ),
        ),
      ),
    );
    // The last poll saw room; the account was spent after it.
    expect(yield* lookup).toBe(at(2));
    current = [cached];
    refresh = Effect.never;
    const stalled = yield* Effect.forkChild(lookup);
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(stalled)).toBeNull();
  }),
);

it.effect.each(["balanced", "soonest", "manual"])(
  "steers routing, preserves manual overrides, and restores automatic routing (mode=%s)",
  (mode) => {
    const balanced = mode === "balanced";
    const automatic = mode !== "manual";
    const weights = new Map<string, number>([["later.json", 55]]);
    const priorities = new Map<string, number>([["later.json", 7]]);
    const resets: Record<string, string> = { "soon.json": at(10), "later.json": at(100) };
    const hubId = UsageLimitSourceId.make("steered-hub");
    const steeredHub = {
      kind: "cliproxy" as const,
      url: "https://steered.test",
      managementKey: "key",
      enabled: true,
      routeBySoonestReset: mode === "soonest",
      balancedQuotaRouting: balanced,
    };
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const settings = yield* ServerSettings.ServerSettingsService;
      const sources = yield* UsageLimitSources.make;
      yield* sources.refresh;
      expect(Object.fromEntries(priorities)).toEqual(
        automatic
          ? {
              "soon.json": balanced ? 1 : 2,
              "later.json": 1,
            }
          : { "later.json": 7 },
      );
      yield* sources.setRouting({
        sourceId: hubId,
        accountId: "soon.json",
        routing: { weight: 0, priority: 0 },
      });
      yield* sources.refresh;
      expect(weights.get("soon.json")).toBe(0);
      if (!automatic) expect(weights.get("later.json")).toBe(55);
      expect(
        (yield* sources.current)[0]?.accounts.find((a) => a.id === "soon.json")?.routing,
      ).toEqual({ weight: 0, priority: 0, manual: true });
      yield* sources.setRouting({ sourceId: hubId, accountId: "soon.json", routing: null });
      yield* sources.refresh;
      expect(priorities.get("soon.json")).toBe(automatic ? (balanced ? 1 : 2) : undefined);
      expect(weights.get("soon.json") ?? 1).toBe(balanced ? 1000 : 1);
      expect(
        (yield* sources
          .setRouting({
            sourceId: hubId,
            accountId: "missing.json",
            routing: { weight: 4, priority: 1 },
          })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");

      yield* settings.updateSettings({
        usageLimitSources: {
          [hubId]: { ...steeredHub, routeBySoonestReset: false, balancedQuotaRouting: false },
        },
      });
      yield* sources.refresh;
      expect(Object.fromEntries(priorities)).toEqual(automatic ? {} : { "later.json": 7 });
    }).pipe(
      Effect.provide([
        ServerSettings.layerTest({ usageLimitSources: { [hubId]: steeredHub } }),
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunScopeWork: () => Effect.succeed(false),
        }),
        Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
        }),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              const path = new URL(request.url).pathname;
              const body =
                request.body._tag === "Uint8Array"
                  ? JSON.parse(new TextDecoder().decode(request.body.body))
                  : undefined;
              if (path.endsWith("/auth-files") || path.endsWith("/credentials")) {
                const files = Object.keys(resets).map((id) => ({
                  id,
                  auth_index: id,
                  provider: "claude",
                  ...(priorities.has(id) ? { priority: priorities.get(id) } : {}),
                  ...(weights.has(id) ? { weight: weights.get(id) } : {}),
                }));
                return HttpClientResponse.fromWeb(request, Response.json({ files }));
              }
              if (path.endsWith("/auth-files/fields")) {
                if (body.priority === null) priorities.delete(body.name);
                else if (body.priority !== undefined) priorities.set(body.name, body.priority);
                if (body.weight === null) weights.delete(body.name);
                else if (body.weight !== undefined) weights.set(body.name, body.weight);
                return HttpClientResponse.fromWeb(request, Response.json({ status: "ok" }));
              }
              if (path.endsWith("/auth-files/models"))
                return HttpClientResponse.fromWeb(request, Response.json({}, { status: 404 }));
              const usage = {
                five_hour: null,
                seven_day: { utilization: 40, resets_at: resets[body.auth_index] },
              };
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ status_code: 200, body: JSON.stringify(usage) }),
              );
            }),
          ),
        ),
        NodeCrypto.layer,
      ]),
    );
  },
);
