import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

/**
 * Cloudflare's account-wide 429 pause, shared by every request the relay object serves.
 * Kept in memory rather than SQLite: provisioning holds the database's only connection in a
 * transaction while it calls Cloudflare, and a rollback must not lose a recorded pause.
 * An evicted object forgets the pause, which fails open like a failed read used to.
 */
export class CloudflareApiPause extends Context.Service<
  CloudflareApiPause,
  {
    /** Epoch milliseconds until which calls are paused, or 0. */
    readonly pausedUntilMillis: Effect.Effect<number>;
    readonly pauseUntil: (untilMillis: number) => Effect.Effect<void>;
  }
>()("t3code-relay/environments/CloudflareApiPause") {}

/** Build once per relay object instance; per-request layer builds would each start unpaused. */
export const make = Effect.gen(function* () {
  const pausedUntil = yield* Ref.make(0);
  return CloudflareApiPause.of({
    pausedUntilMillis: Ref.get(pausedUntil),
    pauseUntil: Effect.fn("CloudflareApiPause.pauseUntil")(function (untilMillis: number) {
      return Ref.update(pausedUntil, (current) => Math.max(current, untilMillis));
    }),
  });
});

export const layer = Layer.effect(CloudflareApiPause, make);
