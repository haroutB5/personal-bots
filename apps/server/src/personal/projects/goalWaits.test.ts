import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import type { PersonalProjectStep } from "@t3tools/contracts";

import {
  carryStepWaits,
  GOAL_REMIND_AFTER_DEFAULT_MS,
  GOAL_SNOOZE_MS,
  goalRemindAfterMs,
  ownerActionSteps,
  reminderDueMs,
  settleSteps,
  stepsReminded,
  waitingStepIndex,
} from "./goalWaits.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const NOW = at("2026-11-29T10:00:00.000Z");
const HOUR = 60 * 60_000;

const step = (
  label: string,
  state: PersonalProjectStep["state"],
  extra: Partial<PersonalProjectStep> = {},
): PersonalProjectStep => ({ label, state, ...extra });

describe("goalRemindAfterMs", () => {
  it("defaults to 4 h, takes minutes, and 'off' sends none", () => {
    expect(goalRemindAfterMs(undefined)).toBe(GOAL_REMIND_AFTER_DEFAULT_MS);
    expect(goalRemindAfterMs("")).toBe(GOAL_REMIND_AFTER_DEFAULT_MS);
    expect(goalRemindAfterMs("90")).toBe(90 * 60_000);
    expect(goalRemindAfterMs("0.5")).toBe(30_000);
    expect(goalRemindAfterMs(" OFF ")).toBeNull();
    expect(goalRemindAfterMs("0")).toBe(GOAL_REMIND_AFTER_DEFAULT_MS);
    expect(goalRemindAfterMs("-3")).toBe(GOAL_REMIND_AFTER_DEFAULT_MS);
    expect(goalRemindAfterMs("soon")).toBe(GOAL_REMIND_AFTER_DEFAULT_MS);
  });
});

describe("waitingStepIndex", () => {
  it("is the doing step when it waits, and never a later step", () => {
    expect(
      waitingStepIndex([step("Build", "done"), step("Test", "doing", { waitsOnOwner: true })]),
    ).toBe(1);
    expect(
      waitingStepIndex([step("Build", "doing"), step("Test", "todo", { waitsOnOwner: true })]),
    ).toBe(-1);
  });

  it("with nothing in progress, is the first step not done when it waits", () => {
    expect(
      waitingStepIndex([step("Build", "done"), step("Test", "todo", { waitsOnOwner: true })]),
    ).toBe(1);
    expect(
      waitingStepIndex([step("Build", "todo"), step("Test", "todo", { waitsOnOwner: true })]),
    ).toBe(-1);
    expect(waitingStepIndex([step("Test", "done", { waitsOnOwner: true })])).toBe(-1);
    expect(waitingStepIndex([])).toBe(-1);
  });
});

describe("carryStepWaits", () => {
  it("starts a new wait now and keeps an ongoing wait's start, snooze and reminder", () => {
    const first = carryStepWaits([], [step("Test", "doing", { waitsOnOwner: true })], NOW);
    expect(first).toEqual([step("Test", "doing", { waitsOnOwner: true, waitingSince: NOW })]);

    const snoozed = [
      step("Test", "doing", {
        waitsOnOwner: true,
        waitingSince: NOW,
        snoozedUntil: at("2026-11-30T10:00:00.000Z"),
        remindedAt: at("2026-11-29T14:00:00.000Z"),
      }),
    ];
    const later = at("2026-11-29T18:00:00.000Z");
    // The lead's rewrite carries only label, state and the flag.
    expect(carryStepWaits(snoozed, [step("Test", "doing", { waitsOnOwner: true })], later)).toEqual(
      snoozed,
    );
  });

  it("drops the wait when the step is done or no longer waits, and keeps a task tie", () => {
    const before = [
      step("Ship", "doing", { taskId: "task-1" }),
      step("Test", "todo", { waitsOnOwner: true, waitingSince: NOW }),
    ];
    const after = carryStepWaits(
      before,
      [step("Ship", "done"), step("Test", "done", { waitsOnOwner: true })],
      NOW,
    );
    expect(after).toEqual([step("Ship", "done", { taskId: "task-1" }), step("Test", "done")]);
    expect(carryStepWaits(before, [step("Test", "doing")], NOW)).toEqual([step("Test", "doing")]);
  });

  it("a wait that ended and starts again begins anew", () => {
    const before = [step("Test", "done", { waitingSince: NOW })];
    const later = at("2026-11-29T12:00:00.000Z");
    expect(carryStepWaits(before, [step("Test", "doing", { waitsOnOwner: true })], later)).toEqual([
      step("Test", "doing", { waitsOnOwner: true, waitingSince: later }),
    ]);
  });
});

describe("ownerActionSteps", () => {
  const waiting = [
    step("Build", "done"),
    step("Test on your phone", "doing", {
      waitsOnOwner: true,
      waitingSince: NOW,
      remindedAt: NOW,
    }),
    step("Ship", "todo"),
  ];

  it("drop closes the goal as it stands", () => {
    expect(ownerActionSteps(waiting, "drop", NOW)).toEqual({
      _tag: "Changed",
      steps: waiting,
      close: "dropped",
    });
  });

  it("snooze holds the reminder a day and earns a new one", () => {
    const outcome = ownerActionSteps(waiting, "snooze", NOW);
    expect(outcome._tag).toBe("Changed");
    if (outcome._tag !== "Changed") return;
    expect(outcome.close).toBeNull();
    expect(outcome.steps[1]).toEqual(
      step("Test on your phone", "doing", {
        waitsOnOwner: true,
        waitingSince: NOW,
        snoozedUntil: DateTime.add(NOW, { milliseconds: GOAL_SNOOZE_MS }),
      }),
    );
    expect(outcome.steps[0]).toBe(waiting[0]);
  });

  it("snooze refuses a goal that waits on nobody", () => {
    expect(ownerActionSteps([step("Build", "doing")], "snooze", NOW)).toEqual({
      _tag: "Refused",
      message: "Nothing in this goal waits on you.",
    });
  });

  it("done finishes the waiting step, and the goal once nothing is left", () => {
    const outcome = ownerActionSteps(waiting, "done", NOW);
    expect(outcome).toEqual({
      _tag: "Changed",
      steps: [step("Build", "done"), step("Test on your phone", "done"), step("Ship", "todo")],
      close: null,
    });
    const last = [step("Build", "done"), step("Test", "doing", { waitsOnOwner: true })];
    expect(ownerActionSteps(last, "done", NOW)).toMatchObject({ close: "done" });
  });

  it("done on a goal that waits on nobody closes it as done", () => {
    const steps = [step("Build", "doing")];
    expect(ownerActionSteps(steps, "done", NOW)).toEqual({ _tag: "Changed", steps, close: "done" });
  });
});

describe("settleSteps", () => {
  const auto = [step("Build the APK", "doing", { taskId: "root" })];

  it("ticks a step whose task completed and closes a server-made goal once all work is over", () => {
    expect(
      settleSteps(auto, [
        { taskId: "root", status: "completed" },
        { taskId: "child", status: "completed" },
      ]),
    ).toEqual({ steps: [step("Build the APK", "done", { taskId: "root" })], close: "done" });
  });

  it("keeps the goal open while a linked task can still move", () => {
    for (const status of ["running", "waiting_for_agent", "queued", "interrupted"]) {
      expect(
        settleSteps(auto, [
          { taskId: "root", status: "completed" },
          { taskId: "child", status },
        ]),
      ).toEqual({ steps: [step("Build the APK", "done", { taskId: "root" })], close: null });
    }
  });

  it("a failed or cancelled helper does not hold a finished goal open", () => {
    expect(
      settleSteps(auto, [
        { taskId: "root", status: "completed" },
        { taskId: "child", status: "failed" },
        { taskId: "other", status: "cancelled" },
      ]),
    ).toMatchObject({ close: "done" });
  });

  it("a step whose own task failed stays, and nothing changes", () => {
    expect(settleSteps(auto, [{ taskId: "root", status: "failed" }])).toBeNull();
    expect(settleSteps(auto, [])).toBeNull();
  });

  it("never closes a goal the lead planned, though it ticks the tied step", () => {
    const planned = [step("Build", "doing", { taskId: "root" }), step("Announce", "done")];
    expect(settleSteps(planned, [{ taskId: "root", status: "completed" }])).toEqual({
      steps: [step("Build", "done", { taskId: "root" }), step("Announce", "done")],
      close: null,
    });
    const allDone = [step("Build", "done"), step("Announce", "done")];
    expect(settleSteps(allDone, [{ taskId: "root", status: "completed" }])).toBeNull();
  });

  it("a finished goal with every step already done closes without changes to its steps", () => {
    const done = [step("Build the APK", "done", { taskId: "root" })];
    expect(settleSteps(done, [{ taskId: "root", status: "completed" }])).toEqual({
      steps: done,
      close: "done",
    });
  });
});

describe("reminderDueMs and stepsReminded", () => {
  const since = at("2026-11-29T06:00:00.000Z");
  const waiting = [step("Test", "doing", { waitsOnOwner: true, waitingSince: since })];

  it("is due the set time after the wait began, once", () => {
    expect(reminderDueMs(waiting, 4 * HOUR)).toBe(DateTime.toEpochMillis(since) + 4 * HOUR);
    const reminded = stepsReminded(waiting, NOW);
    expect(reminded[0]?.remindedAt).toEqual(NOW);
    expect(reminderDueMs(reminded, 4 * HOUR)).toBeNull();
  });

  it("a snooze moves it to the snooze's end, never earlier", () => {
    const snoozedUntil = at("2026-11-30T06:00:00.000Z");
    const snoozed = [{ ...waiting[0]!, snoozedUntil }];
    expect(reminderDueMs(snoozed, 4 * HOUR)).toBe(DateTime.toEpochMillis(snoozedUntil));
    expect(reminderDueMs(snoozed, 48 * HOUR)).toBe(DateTime.toEpochMillis(since) + 48 * HOUR);
  });

  it("is null with reminders off, nothing waiting, or a wait with no start", () => {
    expect(reminderDueMs(waiting, null)).toBeNull();
    expect(reminderDueMs([step("Test", "doing")], 4 * HOUR)).toBeNull();
    expect(reminderDueMs([step("Test", "doing", { waitsOnOwner: true })], 4 * HOUR)).toBeNull();
    expect(stepsReminded([step("Test", "doing")], NOW)).toEqual([step("Test", "doing")]);
  });
});
