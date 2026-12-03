/**
 * android-background-suspend: a laptop socket still open 60 s after the app left the screen is
 * closed until the app is back, unless a voice call or an outbox send needs it. Android pauses JS
 * timers in the background, so the check runs on the socket's own inbound frames.
 */

/** How long a socket may stay open after the app leaves the screen. A quick switch back is free. */
export const BACKGROUND_GRACE_MS = 60_000;

/**
 * A frame past the grace window only arms the close; a frame this much later does it. Coming back
 * to the app, Android lets the network and the process run again before the app is told it is on
 * screen, so a burst of held-back frames lands first: one of them must not close the socket just
 * as the app reopens it. Frames that keep arriving in the background close it within a second.
 */
export const SUSPEND_CONFIRM_MS = 1_000;

/**
 * A close armed longer ago than this is armed again, not done: Android may let a cached app run for
 * a moment (a push) and freeze it again, and the burst on the way back must not find an old arming.
 */
export const ARM_EXPIRES_MS = 10_000;

/** Why the socket must stay open in the background right now. */
export type BackgroundHold = "voice-call" | "send" | "outbox";

export interface BackgroundSuspendDeps {
  /** A clock that system time changes do not move. */
  readonly now: () => number;
  /** The kill switch: false keeps the old behaviour (the socket stays open). */
  readonly isOn: () => boolean;
  /** The first reason the socket must stay open, or null when nothing needs it. */
  readonly hold: () => BackgroundHold | null;
  /** Close the socket and keep it closed. */
  readonly suspend: () => void;
  /** Reopen it at once. */
  readonly resume: () => void;
  readonly graceMs?: number;
  readonly confirmMs?: number;
}

export interface BackgroundSuspend {
  /** The app's AppState: "active" is on screen, anything else is not. */
  appState(state: string): void;
  /** An inbound socket frame (or other socket work) arrived. Cheap: a clock read when nothing is due. */
  activity(): void;
  isSuspended(): boolean;
  /** The last hold that kept the socket open past the grace window, for diagnostics. */
  lastHold(): BackgroundHold | null;
}

export function createBackgroundSuspend(deps: BackgroundSuspendDeps): BackgroundSuspend {
  const graceMs = deps.graceMs ?? BACKGROUND_GRACE_MS;
  const confirmMs = deps.confirmMs ?? SUSPEND_CONFIRM_MS;
  /** When the app left the screen, null while it is on screen. */
  let backgroundSince: number | null = null;
  let suspended = false;
  let held: BackgroundHold | null = null;
  /** When a frame past the grace window armed the close, null while nothing is armed. */
  let armedAt: number | null = null;

  return {
    appState(state) {
      if (state === "active") {
        backgroundSince = null;
        held = null;
        armedAt = null;
        if (suspended) {
          suspended = false;
          deps.resume();
        }
        return;
      }
      // "background", or "inactive"/"unknown" on the way there: the first one starts the window.
      if (backgroundSince === null) backgroundSince = deps.now();
    },
    activity() {
      if (suspended || backgroundSince === null) return;
      const now = deps.now();
      if (now - backgroundSince < graceMs) return;
      if (!deps.isOn()) return;
      held = deps.hold();
      if (held !== null) {
        armedAt = null;
        return;
      }
      if (armedAt === null || now < armedAt || now - armedAt > ARM_EXPIRES_MS) {
        armedAt = now;
        return;
      }
      if (now - armedAt < confirmMs) return;
      armedAt = null;
      suspended = true;
      deps.suspend();
    },
    isSuspended: () => suspended,
    lastHold: () => held,
  };
}
