import { getOutboxSnapshot, type OutboxSnapshot } from "@hbots/personal-client/composer/outbox";

import type { BackgroundHold } from "./backgroundSuspend";

/**
 * After a call hangs up, its finish and transcript requests are still on the socket for a moment:
 * the socket stays open this long after the call view ends.
 */
export const VOICE_CALL_TAIL_MS = 15_000;

let callActive = false;
let callEndedAt: number | null = null;

/** Called by the voice call provider whenever a call starts or ends. */
export function setVoiceCallActive(active: boolean, now: number): void {
  if (callActive && !active) callEndedAt = now;
  if (active) callEndedAt = null;
  callActive = active;
}

/** A message the outbox is sending or will send on its own: only a `failed` one waits for the owner. */
export function outboxNeedsSocket(snapshot: OutboxSnapshot): boolean {
  return snapshot.sending.size > 0 || snapshot.entries.some((entry) => entry.status === "waiting");
}

export function backgroundHoldAt(
  now: number,
  readOutbox: () => OutboxSnapshot = getOutboxSnapshot,
): BackgroundHold | null {
  if (callActive || (callEndedAt !== null && now - callEndedAt < VOICE_CALL_TAIL_MS)) {
    return "voice-call";
  }
  if (outboxNeedsSocket(readOutbox())) return "outbox";
  return null;
}

export function resetBackgroundHoldsForTest(): void {
  callActive = false;
  callEndedAt = null;
}
