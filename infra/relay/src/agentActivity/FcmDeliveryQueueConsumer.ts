import type * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";

/** `deliver` resolves to the failure's tag, or null once delivered. */
export const processMessage = Effect.fn("relay.fcm_delivery_queue.process_message")(function* <R>(
  message: Cloudflare.Queues.Message<unknown>,
  deliver: (body: unknown) => Effect.Effect<string | null, never, R>,
) {
  const errorTag = yield* deliver(message.body);
  // Cloudflare keeps the first ack/retry decision; decide before Alchemy acknowledges the batch.
  if (errorTag === null) {
    message.ack();
    return;
  }
  message.retry();
  yield* Effect.logWarning("FCM queue delivery failed; retrying message", {
    messageId: message.id,
    errorTag,
  });
});
