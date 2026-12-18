import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import { CloudflareApiPause } from "../environments/CloudflareApiPause.ts";

/**
 * Every Cloudflare call runs in the one relay Durable Object, so the shared 429 pause lives in its
 * memory. A row would not work: Cloudflare calls run inside transactions that hold the object's
 * only SQLite connection, and the rate-limited call's rollback would discard the pause with it.
 * An evicted object forgets the pause, failing open like an unreadable row does upstream.
 */
export const layer = Layer.effect(
  CloudflareApiPause,
  Effect.gen(function* () {
    const pausedUntil = yield* Ref.make(0);
    return CloudflareApiPause.of({
      pausedUntilMillis: Ref.get(pausedUntil),
      pauseUntil: Effect.fn("CloudflareApiPause.pauseUntil")(function* (untilMillis: number) {
        yield* Ref.update(pausedUntil, (current) => Math.max(current, untilMillis));
      }),
    });
  }),
);
