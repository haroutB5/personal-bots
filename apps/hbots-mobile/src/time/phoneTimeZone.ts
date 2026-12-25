import { AppState } from "react-native";

import { setDisplayTimeZone } from "@hbots/personal-client/time/displayTimeZone";

/** The zone changes under an open app too (landing with the phone on); look again this often. */
const RECHECK_MS = 30_000;

/**
 * Android's current zone. `Intl` asks Android each time; `Date`'s own getters do not, because
 * Hermes keeps the offset from when the app started.
 */
export function readPhoneTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

function followPhone(): void {
  setDisplayTimeZone(readPhoneTimeZone());
}

/** Keeps every time in the app on the phone's zone: now, on return to the app, and while open. */
export function startPhoneTimeZone(): () => void {
  followPhone();
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") followPhone();
  });
  const timer = setInterval(followPhone, RECHECK_MS);
  return () => {
    subscription.remove();
    clearInterval(timer);
  };
}
