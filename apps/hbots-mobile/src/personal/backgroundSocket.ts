import { AppState } from "react-native";

import { androidPerfOptimizationOn } from "../perfFlags";
import { backgroundHoldAt } from "./backgroundHolds";
import { createBackgroundSuspend } from "./backgroundSuspend";
import type { NativePersonal } from "./nativePersonalClient";

/**
 * Runs the background socket rule (backgroundSuspend.ts) for one ready session: the app's
 * AppState starts and ends the grace window, the socket's frames run the check. Returns the stop
 * function, which leaves the socket open.
 */
export function startBackgroundSuspend(native: NativePersonal): () => void {
  const policy = createBackgroundSuspend({
    // Wall time, so a phone that slept through the window still counts it.
    now: Date.now,
    isOn: () => androidPerfOptimizationOn("android-background-suspend"),
    hold: () => backgroundHoldAt(Date.now()),
    suspend: native.suspendConnection,
    resume: native.resumeConnection,
  });
  policy.appState(AppState.currentState);
  const subscription = AppState.addEventListener("change", (next) => policy.appState(next));
  const stopFrames = native.subscribeFrames(policy.activity);
  return () => {
    subscription.remove();
    stopFrames();
    native.resumeConnection();
  };
}
