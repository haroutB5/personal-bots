import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SecureStore from "expo-secure-store";
import { useSyncExternalStore } from "react";

/**
 * Settings > Chat > "Show replies as they're written". Off (the default): a bot's reply
 * arrives in one go when its turn ends, its in-between lines show as the live line, and the
 * server sends no streaming text to this phone (less data on 3G). On: replies stream in,
 * paragraph by paragraph, as before 1.67.73. Kept on this phone only.
 */
const STORAGE_ID = "hbots.replies.streamed.v1";

let streamed = false;
const listeners = new Set<() => void>();

function publish(next: boolean): void {
  if (next === streamed) return;
  streamed = next;
  for (const listener of listeners) listener();
}

/** True when replies stream in as they are written. */
export function repliesStreamed(): boolean {
  return streamed;
}

export function subscribeReplySetting(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** For tests: back to the state before the first read. */
export function resetReplySettingForTests(): void {
  streamed = false;
  listeners.clear();
}

/** Reads the saved choice. A read that fails keeps the default (replies in one go). */
export async function loadReplySetting(): Promise<boolean> {
  try {
    publish((await SecureStore.getItemAsync(STORAGE_ID)) === "streamed");
  } catch {
    // The default: replies in one go.
  }
  return streamed;
}

export async function saveReplySetting(next: boolean): Promise<void> {
  publish(next);
  try {
    if (next) await SecureStore.setItemAsync(STORAGE_ID, "streamed");
    else await SecureStore.deleteItemAsync(STORAGE_ID);
  } catch {
    // The choice holds for this run; the next launch reads what was saved before.
  }
}

/** The setting as the chat screens read it. */
export function useRepliesStreamed(): boolean {
  return useSyncExternalStore(subscribeReplySetting, repliesStreamed, repliesStreamed);
}

/**
 * The thread subscriptions' view of the setting: settled text only while replies arrive in
 * one go, and a resubscribe each time it changes so an open chat follows at once.
 */
export const replyDeliveryService = {
  settledTextOnly: Effect.sync(() => !streamed),
  changes: Stream.callback<boolean>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() =>
        subscribeReplySetting(() => {
          Queue.offerUnsafe(queue, !streamed);
        }),
      ),
      (unsubscribe) => Effect.sync(unsubscribe),
    ),
  ),
};
