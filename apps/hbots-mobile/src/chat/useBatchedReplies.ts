import {
  NO_BATCHED_REPLIES,
  batchReplies,
  type BatchedReplies,
} from "@hbots/personal-client/conversation/batchedReplies";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { useEffect, useMemo, useState } from "react";

/**
 * The phone's monotonic clock. A wall clock set back (by the network's time, or by hand)
 * would push the quiet wait out by as much; this one only runs forward.
 */
const monotonicNow = (): number => performance.now();

// When this phone first saw each projection: one per event, so its time is the chat's last event.
const firstSeenAt = new WeakMap<object, number>();

function receivedAtMs(projection: object): number {
  const seen = firstSeenAt.get(projection);
  if (seen !== undefined) return seen;
  const now = monotonicNow();
  firstSeenAt.set(projection, now);
  return now;
}

/** The quiet-turn clock for a projection, checked at `checkedAt` (both monotonic). */
export function batchedRepliesClock(
  projection: object | null,
  checkedAt: number,
): { readonly nowMs: number; readonly lastEventAtMs: number } {
  const lastEventAtMs = projection === null ? 0 : receivedAtMs(projection);
  return { nowMs: Math.max(checkedAt, lastEventAtMs), lastEventAtMs };
}

/**
 * Replies in one go for a chat screen. Quiet is timed on the phone's monotonic clock from the
 * chat's last event (a new projection), never server times. Opening a chat starts the wait
 * again: no snapshot or subscription carries the server's clock (see the handoff's Known).
 */
export function useBatchedReplies(
  projection: OrchestrationV2ThreadProjection | null,
  repliesStreamed: boolean,
): BatchedReplies {
  const [checkedAt, setCheckedAt] = useState(monotonicNow);
  const { nowMs, lastEventAtMs } = batchedRepliesClock(projection, checkedAt);
  const batched = useMemo(
    () =>
      repliesStreamed || projection === null
        ? NO_BATCHED_REPLIES
        : batchReplies(projection, { nowMs, lastEventAtMs }),
    [repliesStreamed, projection, nowMs, lastEventAtMs],
  );
  const revealAt = batched.revealAt;
  useEffect(() => {
    if (revealAt === null) return;
    const timer = setTimeout(
      () => setCheckedAt(monotonicNow()),
      Math.max(0, revealAt - monotonicNow()) + 250,
    );
    return () => clearTimeout(timer);
  }, [revealAt]);
  return batched;
}
