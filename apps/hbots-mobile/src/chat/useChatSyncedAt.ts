import { useEffect } from "react";
import { AppState } from "react-native";

import type { NativePersonal } from "../personal/nativePersonalClient";

const FLUSH_MS = 60_000;

/**
 * Notes when the open chat last matched the laptop, and returns that time while it does not.
 * Every inbound frame counts, also the answer to the 5 s probe: with the chat synced and the
 * socket answering, there is nothing newer on the laptop.
 */
export function useChatSyncedAt(
  native: Pick<NativePersonal, "chatSyncTimes" | "subscribeFrames">,
  threadId: string,
  copy: { readonly synced: boolean; readonly sequence: number },
): number | null {
  const times = native.chatSyncTimes;
  const { synced, sequence } = copy;

  useEffect(() => {
    if (!synced) return;
    const note = () => times.synced(threadId, sequence, Date.now());
    note();
    return native.subscribeFrames(note);
  }, [native, sequence, synced, threadId, times]);

  useEffect(() => {
    if (!synced) return;
    const timer = setInterval(times.flush, FLUSH_MS);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") times.flush();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
      times.flush();
    };
  }, [synced, times]);

  return synced ? null : times.lastSynced(threadId, sequence);
}
