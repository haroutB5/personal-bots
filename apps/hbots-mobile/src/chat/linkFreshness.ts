import type { ChatHeaderModel } from "./chatModel";

/**
 * How much of what is on screen may be drawn as happening now.
 * - `live`: the laptop is connected and this data is up to date.
 * - `updating`: the way back is open (or opening), but the first fresh data is not here yet.
 * - `offline`: the laptop cannot be reached, so this is the saved copy.
 */
export type LinkFreshness = "live" | "updating" | "offline";

/** A drop shorter than this changes nothing on screen. */
export const LINK_GRACE_MS = 2_000;

export interface LinkFreshnessInput {
  readonly connected: boolean;
  /**
   * The first try after a start or after the app came back: nothing has failed yet. A retry
   * after a failure is still offline, or the label would flip on every attempt.
   */
  readonly firstConnect: boolean;
  /** The data on screen caught up with the laptop on this connection. */
  readonly synced: boolean;
  /** It was synced earlier while this screen showed it, so a drop gets the grace period. */
  readonly wasSynced: boolean;
  /** The copy says a turn runs and nothing fresh confirms it: never shown as live, not even briefly. */
  readonly unconfirmedWork: boolean;
  /** {@link LINK_GRACE_MS} went by since the data stopped being synced. */
  readonly graceOver: boolean;
}

export function linkFreshness(input: LinkFreshnessInput): LinkFreshness {
  const { connected, firstConnect } = input;
  if (connected && input.synced) return "live";
  if (!input.graceOver) {
    if (input.wasSynced) return "live";
    // Opening an idle chat takes a moment to sync. That is no news worth a label.
    if ((connected || firstConnect) && !input.unconfirmedWork) return "live";
  }
  return connected || firstConnect ? "updating" : "offline";
}

/** Stop has to reach the laptop, so it is offered only for a turn that is known to run now. */
export function stopOffered(running: boolean, freshness: LinkFreshness): boolean {
  return running && freshness === "live";
}

/** "19:35" today, "Thu 25 Dec, 19:35" on any other day, in the phone's own zone. */
export function lastUpdatedLabel(atMs: number, nowMs: number, timeZone: string): string {
  const at = new Date(atMs);
  const time = at.toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" });
  const day = (date: Date) => date.toLocaleDateString("en-CA", { timeZone });
  if (day(at) === day(new Date(nowMs))) return time;
  const label = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
  })
    .format(at)
    .replace(",", "");
  return `${label}, ${time}`;
}

/**
 * The header while the chat is not live: a grey dot, no live line, and how old the copy is in
 * the place of the model. The chat's name, mute mark and context count are not live claims.
 */
export function headerForFreshness(
  header: ChatHeaderModel,
  freshness: LinkFreshness,
  copy: { readonly syncedAtMs: number | null; readonly nowMs: number; readonly timeZone: string },
): ChatHeaderModel {
  if (freshness === "live") return header;
  const quiet = {
    ...header,
    state: "idle",
    thinking: false,
    workingInBackground: false,
    queuePaused: false,
    liveLine: null,
  } as const;
  if (freshness === "updating") return { ...quiet, stateLabel: "Updating…", modelLabel: null };
  return {
    ...quiet,
    stateLabel: "Offline",
    modelLabel:
      copy.syncedAtMs === null
        ? "saved copy"
        : `last updated ${lastUpdatedLabel(copy.syncedAtMs, copy.nowMs, copy.timeZone)}`,
  };
}
