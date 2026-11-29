/**
 * Done, Snooze and Drop from the goal sheet: one at a time per goal, and back
 * with a message after 30 s. A late send may still land; that is safe, as the
 * server ignores Done or Snooze for a step that no longer holds the goal.
 */
import { DeadlineError, withDeadline } from "../startup";

export const GOAL_OWNER_ACTION_DEADLINE_MS = 30_000;
export const GOAL_OWNER_ACTION_FAILED = "Couldn't update the goal. Try again.";
export const GOAL_OWNER_ACTION_LATE = "No answer from the laptop yet. Try again in a moment.";

/**
 * What to show once a send settles: `message(outcome)` (null when the server
 * took it), the late line past the deadline, or the failed line when the
 * send itself threw.
 */
export async function settleGoalOwnerAction<T>(
  work: Promise<T>,
  message: (outcome: T) => string | null,
  deadlineMs: number = GOAL_OWNER_ACTION_DEADLINE_MS,
): Promise<string | null> {
  try {
    return message(await withDeadline(work, deadlineMs, "The goal update"));
  } catch (cause) {
    return cause instanceof DeadlineError ? GOAL_OWNER_ACTION_LATE : GOAL_OWNER_ACTION_FAILED;
  }
}

export interface OwnerActionGate {
  /** Runs `work` unless one is already out for this goal; false when it was skipped. */
  readonly run: (projectId: string, work: () => Promise<void>) => Promise<boolean>;
}

/**
 * Taken synchronously on the tap, before any await (a confirm or the send),
 * so two taps in the same frame cannot both start, and released when the
 * work settles or throws.
 */
export function makeOwnerActionGate(): OwnerActionGate {
  const inFlight = new Set<string>();
  return {
    run: async (projectId, work) => {
      if (inFlight.has(projectId)) return false;
      inFlight.add(projectId);
      try {
        await work();
        return true;
      } finally {
        inFlight.delete(projectId);
      }
    },
  };
}
