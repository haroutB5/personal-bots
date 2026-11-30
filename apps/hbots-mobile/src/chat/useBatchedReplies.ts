import {
  NO_BATCHED_REPLIES,
  batchReplies,
  type BatchedReplies,
} from "@hbots/personal-client/conversation/batchedReplies";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { useEffect, useMemo, useState } from "react";

// When this phone first saw each projection: one per event, so its time is the chat's last event.
const firstSeenAt = new WeakMap<object, number>();

function receivedAtMs(projection: object): number {
  const seen = firstSeenAt.get(projection);
  if (seen !== undefined) return seen;
  const now = Date.now();
  firstSeenAt.set(projection, now);
  return now;
}

/**
 * Replies in one go for a chat screen: what the chat leaves out. Quiet is timed on the phone's
 * own clock from the chat's last event (a new projection), never against server times, so a
 * phone whose clock runs fast does not show a live turn's text early. One timer at most.
 */
export function useBatchedReplies(
  projection: OrchestrationV2ThreadProjection | null,
  repliesStreamed: boolean,
): BatchedReplies {
  const lastEventAtMs = projection === null ? 0 : receivedAtMs(projection);
  const [checkedAt, setCheckedAt] = useState(() => Date.now());
  const batched = useMemo(
    () =>
      repliesStreamed || projection === null
        ? NO_BATCHED_REPLIES
        : batchReplies(projection, {
            nowMs: Math.max(checkedAt, lastEventAtMs),
            lastEventAtMs,
          }),
    [repliesStreamed, projection, checkedAt, lastEventAtMs],
  );
  const revealAt = batched.revealAt;
  useEffect(() => {
    if (revealAt === null) return;
    const timer = setTimeout(
      () => setCheckedAt(Date.now()),
      Math.max(0, revealAt - Date.now()) + 250,
    );
    return () => clearTimeout(timer);
  }, [revealAt]);
  return batched;
}
