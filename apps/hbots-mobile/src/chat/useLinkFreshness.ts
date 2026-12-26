import { useEffect, useState } from "react";
import { AppState } from "react-native";

import type { NativePersonal } from "../personal/nativePersonalClient";
import { LINK_GRACE_MS, linkFreshness, type LinkFreshness } from "./linkFreshness";

/**
 * {@link linkFreshness} for one screen, with its grace period. `subject` is what the screen
 * shows (a chat's id): another subject starts over.
 */
export function useLinkFreshness(
  native: Pick<NativePersonal, "useConnectionState">,
  input: {
    readonly subject: string;
    readonly synced: boolean;
    readonly unconfirmedWork?: boolean;
  },
): LinkFreshness {
  const connection = native.useConnectionState();
  const connected = connection.phase === "connected";
  const fresh = connected && input.synced;
  const { subject } = input;
  const [seen, setSeen] = useState({ subject, wasSynced: fresh, graceOver: false });
  // The next render reads what this one learned, before anything is painted.
  if (seen.subject !== subject) setSeen({ subject, wasSynced: fresh, graceOver: false });
  else if (fresh && (!seen.wasSynced || seen.graceOver)) {
    setSeen({ subject, wasSynced: true, graceOver: false });
  }

  useEffect(() => {
    if (fresh) return;
    const since = Date.now();
    const endGrace = () =>
      setSeen((current) =>
        current.subject !== subject || current.graceOver
          ? current
          : { ...current, graceOver: true },
      );
    const timer = setTimeout(endGrace, LINK_GRACE_MS);
    // Timers stand still in the background. Without this an old copy would get its two seconds
    // of looking live when the owner comes back.
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active" && Date.now() - since >= LINK_GRACE_MS) endGrace();
    });
    return () => {
      clearTimeout(timer);
      subscription.remove();
    };
  }, [fresh, subject]);

  return linkFreshness({
    connected,
    firstConnect:
      connection.phase === "available" ||
      (connection.phase === "connecting" && connection.attempt === 0),
    synced: input.synced,
    wasSynced: seen.wasSynced,
    unconfirmedWork: input.unconfirmedWork ?? false,
    graceOver: seen.graceOver,
  });
}
