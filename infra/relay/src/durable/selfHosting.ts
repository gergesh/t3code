import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as AccountEmails from "../accounts/AccountEmails.ts";
import { reconcileEnvFile, RelayUrlUnavailableError } from "../clientConfig.ts";
import { relayResourceNameForStage } from "../deploymentConfig.ts";
import * as MobileTelemetry from "../mobileTelemetry/MobileTelemetry.ts";
import { RelayObservability } from "../observability.ts";

/** `RELAY_AXIOM_ENABLED=false` deploys without an Axiom account: no traces, datasets, or monitors. */
export const axiomEnabledConfig = Config.Boolean("RELAY_AXIOM_ENABLED").pipe(
  Config.withDefault(true),
);

/** `RELAY_ACCOUNT_EMAIL_ENABLED=false` skips the sending domain; deletion notices are dropped. */
export const accountEmailEnabledConfig = Config.Boolean("RELAY_ACCOUNT_EMAIL_ENABLED").pipe(
  Config.withDefault(true),
);

/** Upstream's Axiom resources when enabled; the source maps bucket either way. */
export const SelfHostedObservability = Effect.gen(function* () {
  if (yield* axiomEnabledConfig) {
    const observability = yield* RelayObservability;
    return {
      axiom: Option.some(observability),
      mobileSourceMaps: observability.mobileSourceMaps,
    } as const;
  }
  const { stage } = yield* Alchemy.Stack;
  // Same logical id and name as upstream's bucket, so toggling Axiom keeps the bucket.
  const mobileSourceMaps = yield* Cloudflare.R2.Bucket("MobileSourceMapsBucket", {
    name: relayResourceNameForStage("t3-code-mobile-sourcemaps", stage),
    forceDestroy: stage !== "prod",
  });
  return { axiom: Option.none(), mobileSourceMaps } as const;
});

/** Without Axiom, accept and drop mobile telemetry so Observe does not keep retrying it. */
export const layerMobileTelemetryDiscard = Layer.succeed(
  MobileTelemetry.MobileTelemetry,
  MobileTelemetry.MobileTelemetry.of({
    handle: Effect.fn("relay.mobile_telemetry.discard")(() =>
      Effect.succeed(HttpServerResponse.empty({ status: 200 })),
    ),
  }),
);

export const layerAccountEmailsDiscard = Layer.succeed(
  AccountEmails.AccountEmails,
  AccountEmails.AccountEmails.of({
    sendDeletionNotice: Effect.fn("relay.account_emails.discard_deletion_notice")(function* () {
      yield* Effect.logInfo("Account emails are disabled; dropping the deletion notice");
    }),
  }),
);

/** Without Axiom there is no tracing config, so builds only learn the relay URL. */
export const PublishRelayUrl = Alchemy.Action(
  "PublishRelayUrl",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const override = yield* Config.String("T3CODE_RELAY_CLIENT_CONFIG_ENV").pipe(Config.option);
    const target = Option.isSome(override)
      ? override.value
      : yield* path.fromFileUrl(new URL("../../../../.env", import.meta.url));
    return Effect.fn(function* (input: { readonly url: string | undefined }) {
      if (input.url === undefined) return yield* new RelayUrlUnavailableError();
      const existing = (yield* fs.exists(target)) ? yield* fs.readFileString(target) : "";
      yield* fs.writeFileString(
        target,
        reconcileEnvFile(existing, { T3CODE_RELAY_URL: input.url.replace(/[\r\n]/gu, "") }),
      );
      yield* Console.log(`Wrote relay URL to ${target}`);
      return { path: target };
    });
  }),
);
