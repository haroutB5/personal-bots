import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";

/** A chat whose waiting messages the server holds, usually since Stop. */
export const PAUSED_LABEL = "Paused";

const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/**
 * The messages the server keeps until the owner resumes the queue or sends
 * another message, or null while anything else in the chat runs or is about
 * to: a held queue behind a live turn is not what the chat is doing.
 */
export function pausedQueueMessageIds(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): ReadonlySet<string> | null {
  const held = new Set<string>();
  for (const run of projection.runs) {
    if (run.status === "queued" && run.queueHeld === true) held.add(run.userMessageId);
    else if (ACTIVE_RUN_STATUSES.has(run.status)) return null;
  }
  return held.size === 0 ? null : held;
}

/** "Paused · 2 messages waiting", beside the Resume button. */
export function pausedQueueLabel(count: number): string {
  return `${PAUSED_LABEL} · ${count === 1 ? "1 message" : `${count} messages`} waiting`;
}
