import { describe, expect, it } from "@effect/vitest";

import {
  PERSONAL_TASK_STUCK_DEFAULT_MINUTES,
  PERSONAL_TASK_STUCK_MAX_ALERTS,
  quietMinutes,
  stepStuck,
  stuckLeadAlertText,
  stuckPushText,
  stuckThresholdMs,
  type StuckState,
} from "./taskStuckPolicy.ts";

const MIN = 60_000;
const THRESHOLD = 20 * MIN;

/** Runs checks at the given minutes with the given last-output minute each time. */
const run = (checks: ReadonlyArray<{ readonly at: number; readonly output: number }>) => {
  let state: StuckState | undefined;
  const out: Array<{
    readonly at: number;
    readonly stuck: boolean;
    readonly alert: number | null;
  }> = [];
  for (const check of checks) {
    const step = stepStuck(state, {
      attemptKey: "t1:1",
      lastOutputMs: check.output * MIN,
      nowMs: check.at * MIN,
      thresholdMs: THRESHOLD,
    });
    state = step.state;
    out.push({ at: check.at, stuck: step.stuck, alert: step.alert });
  }
  return { out, state };
};

describe("stuckThresholdMs", () => {
  it("defaults to 20 minutes when unset, blank or unreadable", () => {
    expect(PERSONAL_TASK_STUCK_DEFAULT_MINUTES).toBe(20);
    for (const raw of [undefined, "", "  ", "soon", "-5", "NaN", "Infinity"]) {
      expect(stuckThresholdMs(raw)).toBe(20 * MIN);
    }
  });

  it("reads minutes, decimals included, and clamps silly values", () => {
    expect(stuckThresholdMs("45")).toBe(45 * MIN);
    expect(stuckThresholdMs(" 0.5 ")).toBe(30_000);
    expect(stuckThresholdMs("0.01")).toBe(6_000);
    expect(stuckThresholdMs("99999999")).toBe(7 * 24 * 60 * MIN);
  });

  it("turns off only for an explicit off word or zero", () => {
    for (const raw of ["off", "OFF", "0", "false", "no", "none", "disabled", "never"]) {
      expect(stuckThresholdMs(raw)).toBeNull();
    }
  });
});

describe("stepStuck", () => {
  it("is not stuck before the threshold and alerts exactly at it", () => {
    const { out } = run([
      { at: 0, output: 0 },
      { at: 19, output: 0 },
      { at: 20, output: 0 },
    ]);
    expect(out).toEqual([
      { at: 0, stuck: false, alert: null },
      { at: 19, stuck: false, alert: null },
      { at: 20, stuck: true, alert: 1 },
    ]);
  });

  it("never alerts while output keeps arriving, however long the task runs", () => {
    const checks = Array.from({ length: 48 }, (_, index) => ({
      at: (index + 1) * 5,
      output: (index + 1) * 5 - 2,
    }));
    const { out } = run(checks);
    expect(out.every((check) => !check.stuck && check.alert === null)).toBe(true);
  });

  it("repeats at most once per threshold and stops after three alerts", () => {
    const { out, state } = run([
      { at: 20, output: 0 },
      { at: 21, output: 0 },
      { at: 39, output: 0 },
      { at: 40, output: 0 },
      { at: 50, output: 0 },
      { at: 60, output: 0 },
      { at: 80, output: 0 },
      { at: 100, output: 0 },
      { at: 500, output: 0 },
    ]);
    expect(out.map((check) => check.alert)).toEqual([1, null, null, 2, null, 3, null, null, null]);
    // The badge stays while the quiet lasts, after the alerts stop.
    expect(out.at(-1)?.stuck).toBe(true);
    expect(state?.alerts).toBe(PERSONAL_TASK_STUCK_MAX_ALERTS);
  });

  it("clears the badge when output resumes and counts the next spell from it", () => {
    const { out } = run([
      { at: 20, output: 0 },
      { at: 25, output: 24 },
      { at: 43, output: 24 },
      { at: 44, output: 24 },
    ]);
    expect(out).toEqual([
      { at: 20, stuck: true, alert: 1 },
      { at: 25, stuck: false, alert: null },
      { at: 43, stuck: false, alert: null },
      { at: 44, stuck: true, alert: 2 },
    ]);
  });

  it("keeps the cap across spells of the same attempt, and resets it for a new attempt", () => {
    let state: StuckState | undefined;
    const alerts: Array<number | null> = [];
    // Three spells of 20 quiet minutes each, 25 minutes apart.
    for (const spell of [0, 1, 2, 3]) {
      const start = spell * 25;
      for (const at of [start + 1, start + 21]) {
        const step = stepStuck(state, {
          attemptKey: "t1:1",
          lastOutputMs: (start + 1) * MIN,
          nowMs: at * MIN,
          thresholdMs: THRESHOLD,
        });
        state = step.state;
        alerts.push(step.alert);
      }
    }
    expect(alerts.filter((alert) => alert !== null)).toEqual([1, 2, 3]);
    const fresh = stepStuck(state, {
      attemptKey: "t1:2",
      lastOutputMs: 200 * MIN,
      nowMs: 220 * MIN,
      thresholdMs: THRESHOLD,
    });
    expect(fresh.alert).toBe(1);
  });

  it("ignores an older output time read later and a time ahead of the clock", () => {
    const first = stepStuck(undefined, {
      attemptKey: "t1:1",
      lastOutputMs: 10 * MIN,
      nowMs: 10 * MIN,
      thresholdMs: THRESHOLD,
    });
    const older = stepStuck(first.state, {
      attemptKey: "t1:1",
      lastOutputMs: 2 * MIN,
      nowMs: 29 * MIN,
      thresholdMs: THRESHOLD,
    });
    expect(older.state.quietSinceMs).toBe(10 * MIN);
    expect(older.stuck).toBe(false);
    const ahead = stepStuck(undefined, {
      attemptKey: "t1:1",
      lastOutputMs: 90 * MIN,
      nowMs: 30 * MIN,
      thresholdMs: THRESHOLD,
    });
    expect(ahead.state.quietSinceMs).toBe(30 * MIN);
  });

  it("counts quiet minutes down to one", () => {
    expect(quietMinutes({ quietSinceMs: 0 }, 25 * MIN + 59_000)).toBe(25);
    expect(quietMinutes({ quietSinceMs: 0 }, 10_000)).toBe(1);
  });
});

describe("stuck alert texts", () => {
  it("tells the lead what to do and that nothing was closed", () => {
    const text = stuckLeadAlertText({
      title: "Build APK",
      taskId: "t1",
      minutes: 25,
      activity: "background",
      alert: 1,
      repeatMinutes: 20,
    });
    expect(text).toContain('task "Build APK" (t1) may be stuck');
    expect(text).toContain("no new output for 25 minutes while it waits on background work");
    expect(text).toContain("It has not been closed");
    expect(text).toContain("stop_task");
    expect(text).toContain("Alert 1 of 3. If it stays quiet you will hear again in 20 minutes.");
    expect(
      stuckLeadAlertText({
        title: "Build APK",
        taskId: "t1",
        minutes: 60,
        activity: "turn",
        alert: 3,
        repeatMinutes: 20,
      }),
    ).toContain("while its turn is running. It has not been closed");
    expect(
      stuckLeadAlertText({
        title: "x",
        taskId: "t1",
        minutes: 60,
        activity: "turn",
        alert: 3,
        repeatMinutes: 20,
      }),
    ).toContain("This is the last alert for it.");
  });

  it("names the bot and task in the push, never more", () => {
    expect(stuckPushText({ botName: "Builder", title: "Build APK", minutes: 25 })).toEqual({
      title: "Builder may be stuck",
      body: '"Build APK" has shown no new output for 25 min.',
    });
    const long = stuckPushText({ botName: "B", title: "x".repeat(300), minutes: 20 });
    expect(long.body.length).toBeLessThan(160);
  });
});
