import type { PersonalProjectStep } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { goalOwnerActions } from "./goalOwnerActions.ts";

const NOW = Date.parse("2026-11-29T10:00:00.000Z");
const HOUR = 60 * 60_000;
const at = (ms: number) => `at ${new Date(ms).toISOString()}`;

const WAIT = { stepLabel: "Test on your phone", sinceMs: NOW - HOUR, snoozedUntilMs: null };

const card = (
  steps: ReadonlyArray<PersonalProjectStep>,
  extra: { readonly ownerWait?: typeof WAIT | null; readonly activeTaskIds?: string[] } = {},
) => ({
  name: "Ship the APK",
  steps,
  ownerWait: extra.ownerWait === undefined ? WAIT : extra.ownerWait,
  activeTaskIds: extra.activeTaskIds ?? [],
});

const THREE: ReadonlyArray<PersonalProjectStep> = [
  { label: "Build", state: "done" },
  { label: "Test on your phone", state: "doing", waitsOnOwner: true },
  { label: "Ship", state: "todo" },
];

describe("goalOwnerActions", () => {
  it("offers nothing when no step waits on you", () => {
    expect(goalOwnerActions(card(THREE, { ownerWait: null }), at, NOW)).toEqual([]);
  });

  it("offers Done, Snooze 1 day and Drop, in that order", () => {
    const actions = goalOwnerActions(card(THREE), at, NOW);
    expect(actions.map((entry) => [entry.action, entry.label, entry.danger])).toEqual([
      ["done", "Done", false],
      ["snooze", "Snooze 1 day", false],
      ["drop", "Drop goal", true],
    ]);
    expect(actions[1]?.detail).toBe(
      `No reminder until at ${new Date(NOW + 24 * HOUR).toISOString()}`,
    );
  });

  it("Done marks the waiting step, and says it closes the goal when it is the last one left", () => {
    const [moves] = goalOwnerActions(card(THREE), at, NOW);
    expect([moves?.detail, moves?.confirm]).toEqual(["Marks “Test on your phone” done", null]);
    const last: ReadonlyArray<PersonalProjectStep> = [
      { label: "Build", state: "done" },
      { label: "Test on your phone", state: "doing", waitsOnOwner: true },
    ];
    const [closes] = goalOwnerActions(card(last), at, NOW);
    expect(closes?.detail).toBe("Marks “Test on your phone” done and closes the goal");
  });

  it("Drop asks first, and says running tasks keep going", () => {
    const quiet = goalOwnerActions(card(THREE), at, NOW)[2];
    expect(quiet?.confirm).toEqual({
      message: "Drop “Ship the APK”?\nThe goal stops and leaves Work.",
      confirmLabel: "Drop goal",
    });
    expect(
      goalOwnerActions(card(THREE, { activeTaskIds: ["t1"] }), at, NOW)[2]?.confirm?.message,
    ).toBe(
      "Drop “Ship the APK”?\nThe goal stops and leaves Work. Its running task keeps going; stop it from Work.",
    );
    expect(
      goalOwnerActions(card(THREE, { activeTaskIds: ["t1", "t2"] }), at, NOW)[2]?.confirm?.message,
    ).toBe(
      "Drop “Ship the APK”?\nThe goal stops and leaves Work. Its 2 running tasks keep going; stop them from Work.",
    );
  });
});
