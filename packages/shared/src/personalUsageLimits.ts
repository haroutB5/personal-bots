/**
 * personal-bots fork: usage-window helpers that read a reading against the
 * clock (reset passed, next reset, reading out of date). Kept out of
 * usageLimits.ts so upstream's edits there merge without ours in the way.
 * @module personalUsageLimits
 */
import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";

/**
 * The window's reset as epoch ms, or null when absent or unreadable. Our own
 * copy: upstream un-exported its resetMillis when it reverted per-account quotas.
 */
function resetMillis(window: ServerProviderUsageWindow): number | null {
  if (window.resetsAt === undefined) return null;
  const at = Date.parse(window.resetsAt);
  return Number.isFinite(at) ? at : null;
}

/** True once the clock has passed the window's reset, so its reading no longer applies. */
export function windowHasReset(window: ServerProviderUsageWindow, now: number): boolean {
  const resetsAt = resetMillis(window);
  return resetsAt !== null && resetsAt <= now;
}

/**
 * The window as it stands at `now`: a window whose reset has passed starts
 * over at 0% used, whatever the last reading said. Readings only arrive with
 * a probe or a turn, so without this a spent window kept showing 100% after
 * its reset until the next read came back.
 */
export function windowAsOf(
  window: ServerProviderUsageWindow,
  now: number,
): ServerProviderUsageWindow {
  return windowHasReset(window, now) && window.usedPercent !== 0
    ? { ...window, usedPercent: 0 }
    : window;
}

/** Earliest reset still ahead of `now`, epoch ms, or null when none is reported. */
export function nextUsageResetAt(
  limits: ServerProviderUsageLimits | undefined,
  now: number,
): number | null {
  let next: number | null = null;
  for (const window of limits?.windows ?? []) {
    const resetsAt = resetMillis(window);
    if (resetsAt !== null && resetsAt > now && (next === null || resetsAt < next)) next = resetsAt;
  }
  return next;
}

/** A window has reset since this reading was taken, so the reading is out of date. */
export function usageResetSinceReading(
  limits: ServerProviderUsageLimits | undefined,
  now: number,
): boolean {
  if (limits === undefined) return false;
  const readAt = Date.parse(limits.checkedAt);
  if (!Number.isFinite(readAt)) return false;
  return limits.windows.some((window) => {
    const resetsAt = resetMillis(window);
    return resetsAt !== null && resetsAt > readAt && resetsAt <= now;
  });
}
