import {
  NO_BATCHED_REPLIES,
  batchReplies,
  type BatchedReplies,
} from "@hbots/personal-client/conversation/batchedReplies";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { useEffect, useMemo, useState } from "react";

/**
 * Replies in one go for a chat screen: what the chat leaves out. The clock is read on mount
 * and again when a quiet live turn is due to show its text (one timer, none otherwise).
 */
export function useBatchedReplies(
  projection: OrchestrationV2ThreadProjection | null,
  repliesStreamed: boolean,
): BatchedReplies {
  const [checkedAt, setCheckedAt] = useState(() => Date.now());
  const batched = useMemo(
    () =>
      repliesStreamed || projection === null
        ? NO_BATCHED_REPLIES
        : batchReplies(projection, checkedAt),
    [repliesStreamed, projection, checkedAt],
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
