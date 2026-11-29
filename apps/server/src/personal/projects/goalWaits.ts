/**
 * A goal step that waits on the owner: what carries over when the lead rewrites
 * the steps, what Done, Snooze and Drop do, and when the one reminder is due.
 * Pure, so every rule is tested at a fixed time.
 */
import * as DateTime from "effect/DateTime";

import {
  PERSONAL_PROJECT_SNOOZE_MS,
  personalProjectWaitingStepIndex,
  type PersonalProjectOwnerAction,
  type PersonalProjectStep,
} from "@t3tools/contracts";

export const GOAL_SNOOZE_MS = PERSONAL_PROJECT_SNOOZE_MS;
export const GOAL_REMIND_AFTER_DEFAULT_MS = 4 * 60 * 60_000;

/** `T3CODE_PERSONAL_GOAL_REMIND_MINUTES`: minutes a step waits before its reminder; "off" sends none. */
export function goalRemindAfterMs(raw: string | undefined): number | null {
  const value = raw?.trim().toLowerCase();
  if (value === undefined || value.length === 0) return GOAL_REMIND_AFTER_DEFAULT_MS;
  if (value === "off") return null;
  const minutes = Number(value);
  return Number.isFinite(minutes) && minutes > 0
    ? Math.round(minutes * 60_000)
    : GOAL_REMIND_AFTER_DEFAULT_MS;
}

const waits = (step: PersonalProjectStep) => step.waitsOnOwner === true && step.state !== "done";

/** A step with no waiting fields, keeping its label, state and task. */
const plain = (step: PersonalProjectStep): PersonalProjectStep => ({
  label: step.label,
  state: step.state,
  ...(step.taskId === undefined ? {} : { taskId: step.taskId }),
});

/** The step that holds the goal on the owner, or -1 (see the contract's rule). */
export const waitingStepIndex = personalProjectWaitingStepIndex;

/**
 * The lead's new steps with what the server keeps on them: a step still
 * waiting on the owner keeps when the wait began, the snooze and the reminder
 * (matched by label); a step that starts waiting begins now; a step done or no
 * longer waiting loses them. A step the server tied to a task keeps the tie.
 */
export function carryStepWaits(
  before: ReadonlyArray<PersonalProjectStep>,
  after: ReadonlyArray<PersonalProjectStep>,
  now: DateTime.Utc,
): ReadonlyArray<PersonalProjectStep> {
  return after.map((step) => {
    const previous = before.find((entry) => entry.label === step.label);
    const taskId = step.taskId ?? previous?.taskId;
    const base: PersonalProjectStep = {
      label: step.label,
      state: step.state,
      ...(taskId === undefined ? {} : { taskId }),
    };
    if (!waits(step)) return base;
    if (previous !== undefined && waits(previous) && previous.waitingSince !== undefined) {
      return {
        ...base,
        waitsOnOwner: true,
        waitingSince: previous.waitingSince,
        ...(previous.snoozedUntil === undefined ? {} : { snoozedUntil: previous.snoozedUntil }),
        ...(previous.remindedAt === undefined ? {} : { remindedAt: previous.remindedAt }),
      };
    }
    return { ...base, waitsOnOwner: true, waitingSince: now };
  });
}

export type OwnerActionOutcome =
  | {
      readonly _tag: "Changed";
      readonly steps: ReadonlyArray<PersonalProjectStep>;
      readonly close: "done" | "dropped" | null;
    }
  | { readonly _tag: "Refused"; readonly message: string };

/** What the owner's Done, Snooze 1 day or Drop does to an open goal's steps. */
export function ownerActionSteps(
  steps: ReadonlyArray<PersonalProjectStep>,
  action: PersonalProjectOwnerAction,
  now: DateTime.Utc,
): OwnerActionOutcome {
  if (action === "drop") return { _tag: "Changed", steps, close: "dropped" };
  const index = waitingStepIndex(steps);
  if (action === "snooze") {
    if (index === -1) return { _tag: "Refused", message: "Nothing in this goal waits on you." };
    const step = steps[index]!;
    // A snooze earns one new reminder when it ends.
    const { remindedAt: _reminded, ...rest } = step;
    const snoozed: PersonalProjectStep = {
      ...rest,
      snoozedUntil: DateTime.add(now, { milliseconds: GOAL_SNOOZE_MS }),
    };
    return { _tag: "Changed", steps: steps.with(index, snoozed), close: null };
  }
  if (index === -1) return { _tag: "Changed", steps, close: "done" };
  const next = steps.with(index, { ...plain(steps[index]!), state: "done" });
  return {
    _tag: "Changed",
    steps: next,
    close: next.every((step) => step.state === "done") ? "done" : null,
  };
}

/** A task linked to a goal, as the goal sees it. */
export interface LinkedTask {
  readonly taskId: string;
  readonly status: string;
}

const FINISHED_FOR_GOOD = new Set(["completed", "failed", "cancelled"]);

/**
 * What the goal's linked tasks make of its steps: a step tied to a task that
 * completed is done. A goal the server made (every step tied to a task, as an
 * auto-goal is) closes as done once all its steps are done and no linked task
 * can still move (an interrupted one may be retried). A goal the lead planned
 * is the lead's to close. Null when nothing changes.
 */
export function settleSteps(
  steps: ReadonlyArray<PersonalProjectStep>,
  tasks: ReadonlyArray<LinkedTask>,
): {
  readonly steps: ReadonlyArray<PersonalProjectStep>;
  readonly close: "done" | null;
} | null {
  const completed = new Set(
    tasks.filter((task) => task.status === "completed").map((task) => task.taskId),
  );
  let changed = false;
  const next = steps.map((step) => {
    if (step.taskId === undefined || step.state === "done" || !completed.has(step.taskId)) {
      return step;
    }
    changed = true;
    return { ...plain(step), state: "done" as const };
  });
  const finished =
    next.length > 0 &&
    next.every((step) => step.taskId !== undefined && step.state === "done") &&
    tasks.length > 0 &&
    tasks.every((task) => FINISHED_FOR_GOOD.has(task.status));
  if (!changed && !finished) return null;
  return { steps: next, close: finished ? "done" : null };
}

/**
 * When the waiting step's one reminder is due, in epoch ms, or null when it
 * was sent, nothing waits, or reminders are off. A snooze moves it to the
 * snooze's end, never earlier.
 */
export function reminderDueMs(
  steps: ReadonlyArray<PersonalProjectStep>,
  remindAfterMs: number | null,
): number | null {
  if (remindAfterMs === null) return null;
  const step = steps[waitingStepIndex(steps)];
  if (step === undefined || step.remindedAt !== undefined || step.waitingSince === undefined) {
    return null;
  }
  const due = DateTime.toEpochMillis(step.waitingSince) + remindAfterMs;
  return step.snoozedUntil === undefined
    ? due
    : Math.max(due, DateTime.toEpochMillis(step.snoozedUntil));
}

/** The steps with the waiting step's reminder recorded as sent at `now`. */
export function stepsReminded(
  steps: ReadonlyArray<PersonalProjectStep>,
  now: DateTime.Utc,
): ReadonlyArray<PersonalProjectStep> {
  const index = waitingStepIndex(steps);
  return index === -1 ? steps : steps.with(index, { ...steps[index]!, remindedAt: now });
}
