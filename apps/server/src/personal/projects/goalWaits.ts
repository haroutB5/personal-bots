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
 * Keeps the wait's start, snooze and reminder on the one step that holds the
 * goal on the owner, and on no other. That step's wait begins now when it has
 * none yet: a step flagged ahead of time starts waiting when it becomes the
 * current one, so its reminder counts from then, not from when it was flagged.
 */
export function withWaitClock(
  steps: ReadonlyArray<PersonalProjectStep>,
  now: DateTime.Utc,
): ReadonlyArray<PersonalProjectStep> {
  const index = waitingStepIndex(steps);
  let changed = false;
  const next = steps.map((step, at) => {
    if (at === index) {
      if (step.waitingSince !== undefined) return step;
      changed = true;
      return { ...step, waitingSince: now };
    }
    if (
      step.waitingSince === undefined &&
      step.snoozedUntil === undefined &&
      step.remindedAt === undefined
    ) {
      return step;
    }
    changed = true;
    const { waitingSince: _since, snoozedUntil: _snoozed, remindedAt: _reminded, ...rest } = step;
    return rest;
  });
  return changed ? next : steps;
}

/**
 * The lead's new steps with what the server keeps on them: while the same step
 * (matched by label) holds the goal on the owner, it keeps when the wait began,
 * the snooze and the reminder; a step that newly holds it begins waiting now;
 * every other step carries only its flag. A step the server tied to a task
 * keeps the tie.
 */
export function carryStepWaits(
  before: ReadonlyArray<PersonalProjectStep>,
  after: ReadonlyArray<PersonalProjectStep>,
  now: DateTime.Utc,
): ReadonlyArray<PersonalProjectStep> {
  const held = before[waitingStepIndex(before)];
  const next = after.map((step): PersonalProjectStep => {
    const previous = before.find((entry) => entry.label === step.label);
    const taskId = step.taskId ?? previous?.taskId;
    return {
      label: step.label,
      state: step.state,
      ...(taskId === undefined ? {} : { taskId }),
      ...(waits(step) ? { waitsOnOwner: true } : {}),
    };
  });
  const index = waitingStepIndex(next);
  const current = next[index];
  if (current !== undefined && held?.waitingSince !== undefined && held.label === current.label) {
    next[index] = {
      ...current,
      waitingSince: held.waitingSince,
      ...(held.snoozedUntil === undefined ? {} : { snoozedUntil: held.snoozedUntil }),
      ...(held.remindedAt === undefined ? {} : { remindedAt: held.remindedAt }),
    };
  }
  return withWaitClock(next, now);
}

export type OwnerActionOutcome =
  | {
      readonly _tag: "Changed";
      readonly steps: ReadonlyArray<PersonalProjectStep>;
      readonly close: "done" | "dropped" | null;
    }
  | { readonly _tag: "Unchanged" }
  | { readonly _tag: "Refused"; readonly message: string };

/**
 * What the owner's Done, Snooze 1 day or Drop does to an open goal's steps.
 * `stepLabel` is the waiting step the owner saw: when another step (or none)
 * holds the goal now, Done and Snooze leave it unchanged, so a repeated tap
 * never finishes the next step or closes the goal.
 */
export function ownerActionSteps(
  steps: ReadonlyArray<PersonalProjectStep>,
  action: PersonalProjectOwnerAction,
  now: DateTime.Utc,
  stepLabel?: string,
): OwnerActionOutcome {
  if (action === "drop") return { _tag: "Changed", steps, close: "dropped" };
  const index = waitingStepIndex(steps);
  if (stepLabel !== undefined && steps[index]?.label !== stepLabel) return { _tag: "Unchanged" };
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
  // The next step may wait on the owner too: its wait begins now.
  const next = withWaitClock(steps.with(index, { ...plain(steps[index]!), state: "done" }), now);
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
const ENDED_UNDONE = new Set(["failed", "cancelled"]);

/**
 * What the goal's linked tasks make of its steps: a step tied to a task that
 * completed is done. A goal the server made (every step tied to a task, as an
 * auto-goal is) closes once no linked task can still move (an interrupted one
 * may be retried): as done when all its steps are done, as dropped when a
 * step's own task failed or was cancelled, so it never stays open for good. A
 * goal the lead planned is the lead's to close. Null when nothing changes.
 */
export function settleSteps(
  steps: ReadonlyArray<PersonalProjectStep>,
  tasks: ReadonlyArray<LinkedTask>,
  now: DateTime.Utc,
): {
  readonly steps: ReadonlyArray<PersonalProjectStep>;
  readonly close: "done" | "dropped" | null;
} | null {
  const completed = new Set(
    tasks.filter((task) => task.status === "completed").map((task) => task.taskId),
  );
  const endedUndone = new Set(
    tasks.filter((task) => ENDED_UNDONE.has(task.status)).map((task) => task.taskId),
  );
  let changed = false;
  const next = steps.map((step) => {
    if (step.taskId === undefined || step.state === "done" || !completed.has(step.taskId)) {
      return step;
    }
    changed = true;
    return { ...plain(step), state: "done" as const };
  });
  const over =
    next.length > 0 &&
    next.every((step) => step.taskId !== undefined) &&
    tasks.length > 0 &&
    tasks.every((task) => FINISHED_FOR_GOOD.has(task.status));
  // Every step not done must be tied to a linked task that ended without finishing it: a
  // step whose task is not linked, or still unknown, keeps the goal open.
  const close = !over
    ? null
    : next.every((step) => step.state === "done")
      ? "done"
      : next.every((step) => step.state === "done" || endedUndone.has(step.taskId!))
        ? "dropped"
        : null;
  if (!changed && close === null) return null;
  return { steps: changed ? withWaitClock(next, now) : next, close };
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

/** The wait a reminder was decided for, as the sweep read it. */
export interface ReminderFor {
  readonly stepLabel: string;
  readonly waitingSince: DateTime.Utc;
}

/**
 * The steps with the waiting step's reminder recorded as sent at `now`, or
 * null when the goal changed after the reminder was decided: another step
 * holds it, the wait began again, it was reminded already, or the owner
 * snoozed it. Read inside the write, so a Snooze tapped at that moment wins.
 */
export function stepsReminded(
  steps: ReadonlyArray<PersonalProjectStep>,
  decided: ReminderFor,
  now: DateTime.Utc,
): ReadonlyArray<PersonalProjectStep> | null {
  const index = waitingStepIndex(steps);
  const step = steps[index];
  if (
    step === undefined ||
    step.label !== decided.stepLabel ||
    step.waitingSince === undefined ||
    DateTime.toEpochMillis(step.waitingSince) !== DateTime.toEpochMillis(decided.waitingSince) ||
    step.remindedAt !== undefined ||
    (step.snoozedUntil !== undefined &&
      DateTime.toEpochMillis(step.snoozedUntil) > DateTime.toEpochMillis(now))
  ) {
    return null;
  }
  return steps.with(index, { ...step, remindedAt: now });
}
