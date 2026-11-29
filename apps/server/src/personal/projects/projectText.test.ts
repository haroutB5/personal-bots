import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { PersonalBotId, PersonalProjectId, type PersonalProject } from "@t3tools/contracts";

import { projectLine, projectResultNudge } from "./projectText.ts";

describe("projectResultNudge", () => {
  it("asks for why when the goal has none", () => {
    expect(projectResultNudge({ name: "Kino", why: null })).toBe(
      "Project Kino: update its steps and estimate with update_project.\nAdd why it matters with update_project: one plain line.",
    );
  });

  it("asks once the goal has why", () => {
    expect(projectResultNudge({ name: "Kino", why: "Harout cannot keep up" })).toBe(
      "Project Kino: update its steps and estimate with update_project.",
    );
  });

  it("treats an old server's missing why and an empty why as none", () => {
    expect(projectResultNudge({ name: "Kino" })).toContain("Add why it matters");
    expect(projectResultNudge({ name: "Kino", why: "   " })).toContain("Add why it matters");
  });
});

describe("projectLine", () => {
  const NOW = Date.parse("2026-11-29T10:00:00.000Z");
  const HOUR = 60 * 60_000;
  const base: PersonalProject = {
    projectId: PersonalProjectId.make("g1"),
    leadBotId: PersonalBotId.make("bot-lead"),
    threadId: null,
    name: "hbots 1.67.70",
    steps: [
      { label: "Build", state: "done" },
      {
        label: "Test on your phone",
        state: "doing",
        waitsOnOwner: true,
        waitingSince: DateTime.makeUnsafe(NOW - 3 * HOUR),
      },
    ],
    estimate: {
      dueAt: DateTime.makeUnsafe(NOW - 2 * HOUR),
      estimatedAt: DateTime.makeUnsafe(NOW - 5 * HOUR),
    },
    state: { kind: "open" },
    lastActivityAt: DateTime.makeUnsafe(NOW - HOUR),
    createdAt: DateTime.makeUnsafe(NOW - 9 * HOUR),
    updatedAt: DateTime.makeUnsafe(NOW - HOUR),
  };

  it("says a goal waits on the user in place of an estimate that ran out", () => {
    expect(projectLine(base, NOW)).toBe(
      'hbots 1.67.70: step 2 of 2 (Test on your phone); "Test on your phone" waits on the user (3 h); quiet 1 h',
    );
  });

  it("names the user's snooze while it lasts", () => {
    const [built, waiting] = base.steps;
    const snoozed: PersonalProject = {
      ...base,
      steps: [built, { ...waiting!, snoozedUntil: DateTime.makeUnsafe(NOW + 20 * HOUR) }],
    };
    expect(projectLine(snoozed, NOW)).toContain(
      '"Test on your phone" waits on the user (3 h, snoozed by them for 20 h)',
    );
    expect(projectLine(snoozed, NOW + 21 * HOUR)).toContain(
      '"Test on your phone" waits on the user (24 h); quiet',
    );
  });

  it("keeps the estimate when nothing waits on the user", () => {
    const [built, waiting] = base.steps;
    const working: PersonalProject = {
      ...base,
      steps: [built, { label: waiting!.label, state: "doing" }],
    };
    expect(projectLine(working, NOW)).toContain("overdue by 2 h, estimated 5 h ago; quiet 1 h");
  });
});
