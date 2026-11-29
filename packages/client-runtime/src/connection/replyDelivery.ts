import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";

/**
 * How a client shows a bot's reply. A phone with "Show replies as they're written" off shows
 * it once written, so its thread subscriptions ask the server for settled text only
 * (`settledTextOnly`) and no streaming copies cross the network. Clients without this
 * service (the web) subscribe as before.
 */
export class ReplyDelivery extends Context.Service<
  ReplyDelivery,
  {
    /** True while replies show once written. Read at each (re)subscribe. */
    readonly settledTextOnly: Effect.Effect<boolean>;
    /** Each change of the setting: an open chat resubscribes so it takes effect at once. */
    readonly changes: Stream.Stream<boolean>;
  }
>()("@t3tools/client-runtime/connection/replyDelivery") {}

export const layer = (service: ReplyDelivery["Service"]) =>
  Layer.succeed(ReplyDelivery, ReplyDelivery.of(service));
