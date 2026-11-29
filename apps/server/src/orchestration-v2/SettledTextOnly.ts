import type { OrchestrationV2ThreadStreamItem } from "@t3tools/contracts";

/**
 * A `settledTextOnly` subscriber (the phone, replies in one go) never shows reply text
 * while it streams, so those updates stay out of its replay and live tail. The finished
 * message always goes out, and every run end settles streaming messages. Reasoning streams.
 */
export function isStreamingReplyText(item: OrchestrationV2ThreadStreamItem): boolean {
  if (item.kind !== "event") return false;
  const { event } = item;
  if (event.type === "message.updated") {
    return event.payload.role === "assistant" && event.payload.streaming;
  }
  if (event.type === "turn-item.updated") {
    return event.payload.type === "assistant_message" && event.payload.streaming;
  }
  return false;
}

export function keepSettledText<A extends OrchestrationV2ThreadStreamItem>(
  items: ReadonlyArray<A>,
): ReadonlyArray<A> {
  return items.some(isStreamingReplyText)
    ? items.filter((item) => !isStreamingReplyText(item))
    : items;
}
