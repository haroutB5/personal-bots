/**
 * A probe's next wait: the configured interval doubled per consecutive failure,
 * capped at PROBE_BACKOFF_CAP. A success restores the configured interval.
 * @module server/probeBackoff
 */
import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import { nextUsageResetAt } from "@t3tools/shared/personalUsageLimits";
import * as Duration from "effect/Duration";

/** The longest gap backoff will stretch a probe interval to. */
export const PROBE_BACKOFF_CAP = Duration.minutes(30);

/** Doubling past this many failures cannot move the result off the cap. */
const MAX_DOUBLINGS = 16;

/**
 * `base` doubled once per consecutive failure, never below `base` and never
 * above the cap. A zero or negative `base` means "periodic refresh is off" and
 * is returned untouched, so backoff can never switch a disabled loop back on.
 */
export const probeBackoffInterval = (
  base: Duration.Input,
  consecutiveFailures: number,
): Duration.Duration => {
  const baseMillis = Duration.toMillis(Duration.fromInputUnsafe(base));
  if (baseMillis <= 0) return Duration.zero;
  const doublings = Math.min(Math.max(Math.trunc(consecutiveFailures), 0), MAX_DOUBLINGS);
  const backedOff = baseMillis * 2 ** doublings;
  return Duration.millis(
    Math.max(baseMillis, Math.min(Duration.toMillis(PROBE_BACKOFF_CAP), backedOff)),
  );
};

/** How long after a reported reset the re-read waits, so the provider has rolled over. */
export const USAGE_RESET_GRACE = Duration.seconds(20);

/**
 * The loop's next wait: `interval`, or less when a usage window resets sooner,
 * waking {@link USAGE_RESET_GRACE} after that reset. Never shorter than the
 * grace, so a reset reported in the past cannot spin the loop.
 */
export const usageAwareWait = (
  interval: Duration.Duration,
  limits: ServerProviderUsageLimits | undefined,
  nowMillis: number,
): Duration.Duration => {
  const nextReset = nextUsageResetAt(limits, nowMillis);
  if (nextReset === null) return interval;
  const untilReset = nextReset - nowMillis + Duration.toMillis(USAGE_RESET_GRACE);
  return Duration.millis(Math.min(Duration.toMillis(interval), untilReset));
};
