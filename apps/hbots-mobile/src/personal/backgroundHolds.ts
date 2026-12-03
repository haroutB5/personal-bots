import { getOutboxSnapshot, type OutboxSnapshot } from "@hbots/personal-client/composer/outbox";

import type { BackgroundHold } from "./backgroundSuspend";

/**
 * After a call hangs up, its finish and transcript requests are still on the socket for a moment:
 * the socket stays open this long after the call view ends.
 */
export const VOICE_CALL_TAIL_MS = 15_000;

let callActive = false;
let callEndedAt: number | null = null;
let sendsInFlight = 0;

/** Called by the voice call provider whenever a call starts or ends. */
export function setVoiceCallActive(active: boolean, now: number): void {
  if (callActive && !active) callEndedAt = now;
  if (active) callEndedAt = null;
  callActive = active;
}

/**
 * Runs a send from the chat box with the socket held open: its uploads ask the socket for their
 * addresses, and the turn and its acknowledgement go over it. Released when the send ends.
 */
export async function withSendHold<T>(run: () => Promise<T>): Promise<T> {
  sendsInFlight += 1;
  try {
    return await run();
  } finally {
    sendsInFlight -= 1;
  }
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
  if (sendsInFlight > 0) return "send";
  if (outboxNeedsSocket(readOutbox())) return "outbox";
  return null;
}

export function resetBackgroundHoldsForTest(): void {
  callActive = false;
  callEndedAt = null;
  sendsInFlight = 0;
}
