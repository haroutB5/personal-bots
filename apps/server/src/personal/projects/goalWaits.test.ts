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

  it("a step flagged ahead of time starts waiting only when it holds the goal", () => {
    const plan = [
      step("Build", "doing"),
      step("Test on your phone", "todo", { waitsOnOwner: true }),
    ];
    const flagged = carryStepWaits([], plan, NOW);
    // Flagged, but the build holds the goal: no wait yet, so no reminder clock.
    expect(flagged).toEqual(plan);
    const later = at("2026-11-29T18:00:00.000Z");
    const current = carryStepWaits(
      flagged,
      [step("Build", "done"), step("Test on your phone", "doing", { waitsOnOwner: true })],
      later,
    );
    expect(current[1]).toEqual(
      step("Test on your phone", "doing", { waitsOnOwner: true, waitingSince: later }),
    );
    expect(reminderDueMs(current, 4 * HOUR)).toBe(DateTime.toEpochMillis(later) + 4 * HOUR);
  });

  it("a step that stops holding the goal loses its wait, and starts afresh when it holds it again", () => {
    const waiting = [
      step("Test", "doing", {
        waitsOnOwner: true,
        waitingSince: NOW,
        remindedAt: at("2026-11-29T14:00:00.000Z"),
      }),
      step("Fix", "todo"),
    ];
    const later = at("2026-11-29T16:00:00.000Z");
    const parked = carryStepWaits(
      waiting,
      [step("Test", "todo", { waitsOnOwner: true }), step("Fix", "doing")],
      later,
    );
    expect(parked).toEqual([step("Test", "todo", { waitsOnOwner: true }), step("Fix", "doing")]);
    const again = at("2026-11-29T17:00:00.000Z");
    expect(
      carryStepWaits(
        parked,
        [step("Test", "doing", { waitsOnOwner: true }), step("Fix", "done")],
        again,
      )[0],
    ).toEqual(step("Test", "doing", { waitsOnOwner: true, waitingSince: again }));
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

  it("done starts the wait of a next step that waits on you too", () => {
    const two = [
      step("Approve the design", "doing", { waitsOnOwner: true, waitingSince: NOW }),
      step("Test on your phone", "todo", { waitsOnOwner: true }),
    ];
    const later = at("2026-11-29T12:00:00.000Z");
    expect(ownerActionSteps(two, "done", later)).toEqual({
      _tag: "Changed",
      steps: [
        step("Approve the design", "done"),
        step("Test on your phone", "todo", { waitsOnOwner: true, waitingSince: later }),
      ],
      close: null,
    });
  });

  it("done or snooze on a step that no longer holds the goal changes nothing", () => {
    const label = "Test on your phone";
    expect(ownerActionSteps(waiting, "done", NOW, label)).toMatchObject({ _tag: "Changed" });
    const after = [step("Build", "done"), step(label, "done"), step("Ship", "doing")];
    // A repeat of a Done that went through: Ship is not finished, the goal stays open.
    expect(ownerActionSteps(after, "done", NOW, label)).toEqual({ _tag: "Unchanged" });
    expect(ownerActionSteps(after, "snooze", NOW, label)).toEqual({ _tag: "Unchanged" });
    const next = [step(label, "done"), step("Approve", "doing", { waitsOnOwner: true })];
    expect(ownerActionSteps(next, "done", NOW, label)).toEqual({ _tag: "Unchanged" });
    expect(ownerActionSteps(next, "drop", NOW, label)).toMatchObject({ close: "dropped" });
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
      settleSteps(
        auto,
        [
          { taskId: "root", status: "completed" },
          { taskId: "child", status: "completed" },
        ],
        NOW,
      ),
    ).toEqual({ steps: [step("Build the APK", "done", { taskId: "root" })], close: "done" });
  });

  it("keeps the goal open while a linked task can still move", () => {
    for (const status of ["running", "waiting_for_agent", "queued", "interrupted"]) {
      expect(
        settleSteps(
          auto,
          [
            { taskId: "root", status: "completed" },
            { taskId: "child", status },
          ],
          NOW,
        ),
      ).toEqual({ steps: [step("Build the APK", "done", { taskId: "root" })], close: null });
    }
  });

  it("a failed or cancelled helper does not hold a finished goal open", () => {
    expect(
      settleSteps(
        auto,
        [
          { taskId: "root", status: "completed" },
          { taskId: "child", status: "failed" },
          { taskId: "other", status: "cancelled" },
        ],
        NOW,
      ),
    ).toMatchObject({ close: "done" });
  });

  it("closes a server-made goal as dropped once its step's own task failed or was cancelled", () => {
    for (const status of ["failed", "cancelled"]) {
      expect(settleSteps(auto, [{ taskId: "root", status }], NOW)).toEqual({
        steps: auto,
        close: "dropped",
      });
      // Its helpers' endings do not change that, whatever they were.
      expect(
        settleSteps(
          auto,
          [
            { taskId: "root", status },
            { taskId: "child", status: "completed" },
            { taskId: "other", status: "cancelled" },
          ],
          NOW,
        ),
      ).toEqual({ steps: auto, close: "dropped" });
    }
  });

  it("a failed request's goal stays open while a linked task can still move or be retried", () => {
    for (const status of ["running", "queued", "waiting_for_user", "rate_limited", "interrupted"]) {
      expect(
        settleSteps(
          auto,
          [
            { taskId: "root", status: "failed" },
            { taskId: "child", status },
          ],
          NOW,
        ),
      ).toBeNull();
    }
    // The request itself interrupted: it may be retried.
    expect(settleSteps(auto, [{ taskId: "root", status: "interrupted" }], NOW)).toBeNull();
  });

  it("never drops a goal whose step's task is not linked, nor one the lead planned", () => {
    expect(settleSteps(auto, [{ taskId: "child", status: "failed" }], NOW)).toBeNull();
    expect(settleSteps(auto, [], NOW)).toBeNull();
    const planned = [step("Build", "doing", { taskId: "root" }), step("Announce", "todo")];
    expect(settleSteps(planned, [{ taskId: "root", status: "failed" }], NOW)).toBeNull();
  });

  it("a two-step server goal with one step done and the other's task failed is dropped", () => {
    const two = [
      step("Build", "doing", { taskId: "root" }),
      step("Review", "doing", { taskId: "review" }),
    ];
    expect(
      settleSteps(
        two,
        [
          { taskId: "root", status: "completed" },
          { taskId: "review", status: "cancelled" },
        ],
        NOW,
      ),
    ).toEqual({
      steps: [
        step("Build", "done", { taskId: "root" }),
        step("Review", "doing", { taskId: "review" }),
      ],
      close: "dropped",
    });
  });

  it("never closes a goal the lead planned, though it ticks the tied step", () => {
    const planned = [step("Build", "doing", { taskId: "root" }), step("Announce", "done")];
    expect(settleSteps(planned, [{ taskId: "root", status: "completed" }], NOW)).toEqual({
      steps: [step("Build", "done", { taskId: "root" }), step("Announce", "done")],
      close: null,
    });
    const allDone = [step("Build", "done"), step("Announce", "done")];
    expect(settleSteps(allDone, [{ taskId: "root", status: "completed" }], NOW)).toBeNull();
  });

  it("a completed task hands the goal to a step that waits on you, which starts waiting now", () => {
    const planned = [
      step("Build", "doing", { taskId: "root" }),
      step("Test on your phone", "todo", { waitsOnOwner: true }),
    ];
    expect(settleSteps(planned, [{ taskId: "root", status: "completed" }], NOW)).toEqual({
      steps: [
        step("Build", "done", { taskId: "root" }),
        step("Test on your phone", "todo", { waitsOnOwner: true, waitingSince: NOW }),
      ],
      close: null,
    });
  });

  it("a finished goal with every step already done closes without changes to its steps", () => {
    const done = [step("Build the APK", "done", { taskId: "root" })];
    expect(settleSteps(done, [{ taskId: "root", status: "completed" }], NOW)).toEqual({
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
    const reminded = stepsReminded(waiting, { stepLabel: "Test", waitingSince: since }, NOW);
    expect(reminded?.[0]?.remindedAt).toEqual(NOW);
    expect(reminderDueMs(reminded ?? [], 4 * HOUR)).toBeNull();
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
  });

  it("records nothing when the goal changed after the reminder was decided", () => {
    const decided = { stepLabel: "Test", waitingSince: since };
    // Nothing waits any more, or another step holds the goal.
    expect(stepsReminded([step("Test", "doing")], decided, NOW)).toBeNull();
    expect(
      stepsReminded(
        [step("Other", "doing", { waitsOnOwner: true, waitingSince: since })],
        decided,
        NOW,
      ),
    ).toBeNull();
    // The wait began again.
    expect(stepsReminded([{ ...waiting[0]!, waitingSince: NOW }], decided, NOW)).toBeNull();
    // Already reminded.
    expect(stepsReminded([{ ...waiting[0]!, remindedAt: NOW }], decided, NOW)).toBeNull();
    // Snoozed just now: the snooze wins.
    const snoozedUntil = DateTime.add(NOW, { milliseconds: GOAL_SNOOZE_MS });
    expect(stepsReminded([{ ...waiting[0]!, snoozedUntil }], decided, NOW)).toBeNull();
    // A snooze that has run out does not hold the reminder back.
    const ended = [{ ...waiting[0]!, snoozedUntil: at("2026-11-29T09:00:00.000Z") }];
    expect(stepsReminded(ended, decided, NOW)?.[0]?.remindedAt).toEqual(NOW);
  });
});
