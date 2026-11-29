import type { PersonalProject, PersonalProjectStep, PersonalTask } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildProjectCards,
  goalChatLine,
  goalChatMap,
  projectHasScheduledWork,
} from "./projectCards.ts";

const NOW = Date.parse("2026-11-14T12:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms: number) => DateTime.makeUnsafe(new Date(ms).toISOString());

const NAMES: Record<string, string> = {
  poteto: "Poteto",
  builder: "Builder",
  verifier: "Verifier 2",
  shipper: "Shipper",
};
const botName = (botId: string) => NAMES[botId] ?? botId;

const FIVE_STEPS: ReadonlyArray<PersonalProjectStep> = [
  { label: "Design", state: "done" },
  { label: "Build", state: "done" },
  { label: "Verify on emulator", state: "doing" },
  { label: "Release", state: "todo" },
  { label: "Close out", state: "todo" },
];

const ALL_DONE = FIVE_STEPS.map((step) => ({ ...step, state: "done" as const }));

function project(input: {
  readonly id: string;
  readonly name?: string;
  readonly steps?: ReadonlyArray<PersonalProjectStep>;
  readonly dueInMs?: number;
  readonly estimatedAgoMs?: number;
  readonly lastActivityAgoMs?: number;
  readonly closed?: { readonly kind: "done" | "dropped"; readonly agoMs: number };
}): PersonalProject {
  return {
    projectId: input.id,
    leadBotId: "poteto",
    threadId: "thread-poteto",
    name: input.name ?? `Project ${input.id}`,
    steps: input.steps ?? FIVE_STEPS,
    estimate:
      input.dueInMs === undefined
        ? null
        : { dueAt: iso(NOW + input.dueInMs), estimatedAt: iso(NOW - (input.estimatedAgoMs ?? 0)) },
    state:
      input.closed === undefined
        ? { kind: "open" }
        : { kind: input.closed.kind, closedAt: iso(NOW - input.closed.agoMs) },
    lastActivityAt: iso(NOW - (input.lastActivityAgoMs ?? 0)),
    createdAt: iso(NOW - 10 * HOUR),
    updatedAt: iso(NOW - (input.lastActivityAgoMs ?? 0)),
  } as unknown as PersonalProject;
}

function task(input: {
  readonly id: string;
  readonly botId: string;
  readonly status: PersonalTask["status"];
  readonly projectId?: string;
  readonly parentTaskId?: string;
  readonly updatedAgoMs?: number;
}): PersonalTask {
  return {
    taskId: input.id,
    rootTaskId: input.parentTaskId ?? input.id,
    parentTaskId: input.parentTaskId ?? null,
    botId: input.botId,
    threadId: null,
    title: input.id,
    status: input.status,
    createdAt: iso(NOW - HOUR),
    updatedAt: iso(NOW - (input.updatedAgoMs ?? 0)),
    projectId: input.projectId ?? null,
  } as unknown as PersonalTask;
}

const cardOf = (
  projects: ReadonlyArray<PersonalProject>,
  tasks: ReadonlyArray<PersonalTask> = [],
) => {
  const summary = buildProjectCards({ projects, tasks, nowMs: NOW, botName });
  return (summary.cards[0] ?? summary.quiet[0])!;
};

describe("buildProjectCards estimate label", () => {
  it("a fresh estimate due in the future reads About 2 h left, secondary", () => {
    const card = cardOf([project({ id: "a", dueInMs: 2 * HOUR, estimatedAgoMs: 5 * MIN })]);
    expect([card.estimateLabel, card.estimateTone]).toEqual(["About 2 h left", "secondary"]);
  });

  it("under an hour left reads in minutes", () => {
    const card = cardOf([project({ id: "a", dueInMs: 25 * MIN, estimatedAgoMs: 30 * MIN })]);
    expect([card.estimateLabel, card.estimateTone]).toEqual(["About 25 min left", "secondary"]);
  });

  it("88 minutes left rounds to the nearest half hour", () => {
    const card = cardOf([project({ id: "a", dueInMs: 88 * MIN, estimatedAgoMs: 5 * MIN })]);
    expect([card.estimateLabel, card.estimateTone]).toEqual(["About 1 h 30 min left", "secondary"]);
  });

  it("2 h 20 min left rounds to 2 h 30 min", () => {
    const card = cardOf([project({ id: "a", dueInMs: 140 * MIN, estimatedAgoMs: 5 * MIN })]);
    expect(card.estimateLabel).toBe("About 2 h 30 min left");
  });

  it("an estimate 2 h old or more shows its age, tertiary", () => {
    const card = cardOf([project({ id: "a", dueInMs: HOUR, estimatedAgoMs: 3 * HOUR })]);
    expect([card.estimateLabel, card.estimateTone]).toEqual([
      "About 1 h left · est. 3 h ago",
      "tertiary",
    ]);
  });

  it("past dueAt reads Overdue by 25 min in amber", () => {
    const card = cardOf([project({ id: "a", dueInMs: -25 * MIN, estimatedAgoMs: HOUR })]);
    expect([card.estimateLabel, card.estimateTone]).toEqual(["Overdue by 25 min", "overdue"]);
  });

  it("no estimate reads No estimate yet, tertiary", () => {
    const card = cardOf([project({ id: "a" })]);
    expect([card.estimateLabel, card.estimateTone, card.estimate]).toEqual([
      "No estimate yet",
      "tertiary",
      null,
    ]);
  });
});

describe("buildProjectCards waiting on you", () => {
  const waitingSteps = (
    extra: Partial<PersonalProjectStep> = {},
  ): ReadonlyArray<PersonalProjectStep> => [
    { label: "Build", state: "done" },
    {
      label: "Test on your phone",
      state: "doing",
      waitsOnOwner: true,
      waitingSince: iso(NOW - 3 * HOUR),
      ...extra,
    },
    { label: "Ship", state: "todo" },
  ];

  it("a step waiting on you reads Waiting on you in amber, never Overdue", () => {
    const card = cardOf([
      project({ id: "a", steps: waitingSteps(), dueInMs: -5 * HOUR, estimatedAgoMs: 9 * HOUR }),
    ]);
    expect([card.estimateLabel, card.estimateTone]).toEqual(["Waiting on you", "owner"]);
    expect(card.ownerWait).toEqual({
      stepLabel: "Test on your phone",
      sinceMs: NOW - 3 * HOUR,
      snoozedUntilMs: null,
    });
    // The sheet still shows the estimate's own times.
    expect(card.estimate).toEqual({ dueMs: NOW - 5 * HOUR, estimatedMs: NOW - 9 * HOUR });
  });

  it("while a snooze runs it says how long is left, quietly; once over it waits again", () => {
    const snoozed = cardOf([
      project({ id: "a", steps: waitingSteps({ snoozedUntil: iso(NOW + 20 * HOUR) }) }),
    ]);
    expect([snoozed.estimateLabel, snoozed.estimateTone]).toEqual([
      "Waiting on you · snoozed 20 h",
      "tertiary",
    ]);
    expect(snoozed.ownerWait?.snoozedUntilMs).toBe(NOW + 20 * HOUR);
    const over = cardOf([
      project({ id: "a", steps: waitingSteps({ snoozedUntil: iso(NOW - MIN) }) }),
    ]);
    expect([over.estimateLabel, over.estimateTone, over.ownerWait?.snoozedUntilMs]).toEqual([
      "Waiting on you",
      "owner",
      null,
    ]);
  });

  it("only the step holding the goal counts: a later step that will need you does not", () => {
    const later = cardOf([
      project({
        id: "a",
        steps: [
          { label: "Build", state: "doing" },
          { label: "Test on your phone", state: "todo", waitsOnOwner: true },
        ],
      }),
    ]);
    expect([later.estimateLabel, later.ownerWait]).toEqual(["No estimate yet", null]);
    const next = cardOf([
      project({
        id: "a",
        steps: [
          { label: "Build", state: "done" },
          { label: "Test on your phone", state: "todo", waitsOnOwner: true },
        ],
      }),
    ]);
    expect(next.ownerWait).toEqual({
      stepLabel: "Test on your phone",
      sinceMs: null,
      snoozedUntilMs: null,
    });
  });

  it("a goal waiting on you sorts before idle goals so it never folds behind +N more", () => {
    const summary = buildProjectCards({
      projects: [
        project({ id: "fresh-1", lastActivityAgoMs: HOUR }),
        project({ id: "fresh-2", lastActivityAgoMs: HOUR }),
        project({ id: "fresh-3", lastActivityAgoMs: HOUR }),
        project({ id: "fresh-4", lastActivityAgoMs: HOUR }),
        project({ id: "yours", steps: waitingSteps(), lastActivityAgoMs: 10 * HOUR }),
        project({
          id: "snoozed",
          steps: waitingSteps({ snoozedUntil: iso(NOW + HOUR) }),
          lastActivityAgoMs: 20 * HOUR,
        }),
      ],
      tasks: [],
      nowMs: NOW,
      botName,
    });
    expect(summary.cards[0]?.projectId).toBe("yours");
    expect(summary.more.map((card) => card.projectId)).toContain("snoozed");
  });
});

describe("buildProjectCards who and step lines", () => {
  it("names the working bot first, with the step under way", () => {
    const card = cardOf(
      [project({ id: "a" })],
      [
        task({ id: "lead", botId: "poteto", status: "waiting_for_agent", projectId: "a" }),
        task({
          id: "verify",
          botId: "verifier",
          status: "running",
          projectId: "a",
          parentTaskId: "lead",
        }),
      ],
    );
    expect([card.whoLine, card.whoTone, card.whoBotId, card.stepLine]).toEqual([
      "Verifier 2 working",
      "working",
      "verifier",
      "Step 3 of 5 · Verify on emulator",
    ]);
    expect(card.segments).toEqual(["done", "done", "doing", "todo", "todo"]);
  });

  it("a lead waiting on a helper reads Poteto waiting on Builder", () => {
    const card = cardOf(
      [project({ id: "a" })],
      [
        task({ id: "lead", botId: "poteto", status: "waiting_for_agent", projectId: "a" }),
        task({
          id: "build",
          botId: "builder",
          status: "queued",
          projectId: "a",
          parentTaskId: "lead",
        }),
      ],
    );
    expect([card.whoLine, card.whoTone]).toEqual(["Poteto waiting on Builder", "waiting"]);
  });

  it("with nothing scheduled reads Nobody on it and how long it has been quiet", () => {
    const card = cardOf(
      [project({ id: "a", steps: ALL_DONE, lastActivityAgoMs: 3 * HOUR })],
      [
        task({
          id: "old",
          botId: "builder",
          status: "completed",
          projectId: "a",
          updatedAgoMs: 2 * HOUR,
        }),
      ],
    );
    expect([card.whoLine, card.whoTone, card.whoBotId]).toEqual([
      "Nobody on it · quiet 2 h",
      "idle",
      null,
    ]);
  });

  it("with steps left but nobody on it reads Not running", () => {
    const card = cardOf([project({ id: "a", lastActivityAgoMs: 3 * HOUR })]);
    expect([card.whoLine, card.whoTone, card.scheduled]).toEqual(["Not running", "idle", true]);
  });

  it("with a paused (interrupted) linked task reads Paused", () => {
    const card = cardOf(
      [project({ id: "a", steps: ALL_DONE })],
      [task({ id: "p", botId: "builder", status: "interrupted", projectId: "a" })],
    );
    expect([card.whoLine, card.whoTone, card.scheduled]).toEqual(["Paused", "idle", true]);
  });

  it("all steps done reads All 5 steps done; a gap with nothing under way counts what is done", () => {
    const allDone = FIVE_STEPS.map((step) => ({ ...step, state: "done" as const }));
    const gap = FIVE_STEPS.map((step, index) => ({
      ...step,
      state: index < 2 ? ("done" as const) : ("todo" as const),
    }));
    expect(cardOf([project({ id: "a", steps: allDone })]).stepLine).toBe("All 5 steps done");
    expect(cardOf([project({ id: "a", steps: gap })]).stepLine).toBe("2 of 5 steps done");
  });

  it("a task of another project or none never counts", () => {
    const card = cardOf(
      [project({ id: "a", lastActivityAgoMs: HOUR })],
      [
        task({ id: "x", botId: "builder", status: "running", projectId: "b" }),
        task({ id: "y", botId: "shipper", status: "running" }),
      ],
    );
    expect(card.whoLine).toBe("Not running");
    expect(card.activeTaskIds).toEqual([]);
  });
});

describe("buildProjectCards folds", () => {
  it("shows 4 cards, counts the rest, folds projects with nothing scheduled and lists closed ones", () => {
    const summary = buildProjectCards({
      projects: [
        ...["a", "b", "c", "d", "e"].map((id, index) =>
          project({ id, lastActivityAgoMs: (index + 1) * HOUR }),
        ),
        project({ id: "sleepy", steps: ALL_DONE, lastActivityAgoMs: HOUR / 2 }),
        project({ id: "paused-long-ago", lastActivityAgoMs: 200 * HOUR }),
        project({ id: "shipped", closed: { kind: "done", agoMs: 2 * HOUR } }),
        project({ id: "stopped", closed: { kind: "dropped", agoMs: 26 * HOUR } }),
      ],
      tasks: [task({ id: "t", botId: "builder", status: "running", projectId: "e" })],
      nowMs: NOW,
      botName,
    });
    expect(summary.cards.map((card) => card.projectId)).toEqual(["e", "a", "b", "c"]);
    expect(summary.more.map((card) => card.projectId)).toEqual(["d", "paused-long-ago"]);
    expect(summary.quiet.map((card) => card.projectId)).toEqual(["sleepy"]);
    expect(summary.closed.map((entry) => [entry.projectId, entry.outcome])).toEqual([
      ["shipped", "done"],
      ["stopped", "dropped"],
    ]);
  });

  it("never folds a goal with live work behind +N more", () => {
    const ids = ["a", "b", "c", "d", "e"];
    const summary = buildProjectCards({
      projects: ids.map((id, index) => project({ id, lastActivityAgoMs: (index + 1) * HOUR })),
      tasks: ids.map((id) =>
        task({ id: `t-${id}`, botId: "builder", status: "running", projectId: id }),
      ),
      nowMs: NOW,
      botName,
    });
    expect(summary.cards.length).toBe(5);
    expect(summary.more.length).toBe(0);
  });

  it("an overdue idle goal sorts before idle goals so it never folds behind +N more", () => {
    const summary = buildProjectCards({
      projects: [
        project({ id: "live-a", lastActivityAgoMs: 4 * HOUR }),
        project({ id: "live-b", lastActivityAgoMs: 3 * HOUR }),
        project({
          id: "late",
          dueInMs: -2 * HOUR,
          estimatedAgoMs: 5 * HOUR,
          lastActivityAgoMs: 10 * HOUR,
        }),
        project({ id: "fresh", lastActivityAgoMs: HOUR }),
        project({ id: "older", lastActivityAgoMs: 2 * HOUR }),
      ],
      tasks: [
        task({
          id: "t-a",
          botId: "builder",
          status: "running",
          projectId: "live-a",
          updatedAgoMs: 4 * HOUR,
        }),
        task({
          id: "t-b",
          botId: "builder",
          status: "running",
          projectId: "live-b",
          updatedAgoMs: 3 * HOUR,
        }),
      ],
      nowMs: NOW,
      botName,
    });
    expect(summary.cards.map((card) => card.projectId)).toEqual([
      "live-b",
      "live-a",
      "late",
      "fresh",
    ]);
    expect(summary.more.map((card) => card.projectId)).toEqual(["older"]);
  });

  it("no projects gives nothing to draw", () => {
    expect(buildProjectCards({ projects: [], tasks: [], nowMs: NOW, botName })).toEqual({
      cards: [],
      more: [],
      quiet: [],
      closed: [],
    });
  });
});

const CHATS = new Map([
  ["thread-poteto", { title: "Hbots" }],
  ["thread-long", { title: "Goal cards and the chat that runs each goal, named in full" }],
]);
const POTETO = { name: "Poteto" };

const ownerLine = (input?: {
  readonly threadId?: string | null;
  readonly bot?: { readonly name: string; readonly hidePreviews?: boolean } | null;
}) =>
  goalChatLine({
    leadBotId: "poteto",
    threadId: input?.threadId === undefined ? "thread-poteto" : input.threadId,
    bot: input?.bot === undefined ? POTETO : input.bot,
    chats: CHATS,
  });

describe("goalChatLine", () => {
  it("names the lead bot and the chat a normal goal runs in", () => {
    expect(ownerLine()).toEqual({
      botId: "poteto",
      botName: "Poteto",
      chatTitle: "Hbots",
      threadId: "thread-poteto",
    });
  });

  it("a goal with no chat shows the bot alone and cannot be tapped", () => {
    expect(ownerLine({ threadId: null })).toEqual({
      botId: "poteto",
      botName: "Poteto",
      chatTitle: null,
      threadId: null,
    });
  });

  it("a chat that is gone shows the bot alone and cannot be tapped", () => {
    expect(ownerLine({ threadId: "thread-deleted" })).toEqual({
      botId: "poteto",
      botName: "Poteto",
      chatTitle: null,
      threadId: null,
    });
  });

  it("a bot with hidden previews shows its name alone but the chat still opens", () => {
    expect(ownerLine({ bot: { name: "Poteto", hidePreviews: true } })).toEqual({
      botId: "poteto",
      botName: "Poteto",
      chatTitle: null,
      threadId: "thread-poteto",
    });
  });

  it("a long chat title is kept whole for the row to ellipsize, and the bot name never changes", () => {
    const line = ownerLine({ threadId: "thread-long" });
    expect(line.botName).toBe("Poteto");
    expect(line.chatTitle).toBe("Goal cards and the chat that runs each goal, named in full");
    expect(line.threadId).toBe("thread-long");
  });

  it("a removed lead bot still names the chat it left behind", () => {
    expect(ownerLine({ bot: null })).toEqual({
      botId: "poteto",
      botName: "Removed bot",
      chatTitle: "Hbots",
      threadId: "thread-poteto",
    });
  });
});

describe("goalChatMap", () => {
  const shell = (id: string, archivedAt: string | null = null) => ({
    id,
    title: `Chat ${id}`,
    archivedAt,
  });
  const link = (threadId: string, archivedAt: string | null = null) => ({
    threadId,
    archivedAt: archivedAt === null ? null : DateTime.makeUnsafe(archivedAt),
  });

  it("keeps every open chat and leaves out archived ones, from either side", () => {
    const chats = goalChatMap({
      shells: [
        shell("open"),
        shell("shell-archived", "2026-11-01T00:00:00.000Z"),
        shell("link-archived"),
      ],
      links: [
        link("open"),
        link("shell-archived"),
        link("link-archived", "2026-11-02T00:00:00.000Z"),
      ],
    });
    expect([...chats.entries()]).toEqual([["open", { title: "Chat open" }]]);
  });

  it("a chat the list does not hold is not there to name", () => {
    expect(goalChatMap({ shells: [], links: [link("deleted")] }).size).toBe(0);
  });
});

describe("projectHasScheduledWork", () => {
  const open = project({ id: "a", steps: ALL_DONE });
  const linked = (status: PersonalTask["status"]) => [
    task({ id: "t", botId: "builder", status, projectId: "a" }),
  ];
  it("holds for every unfinished linked task, interrupted included", () => {
    for (const status of [
      "queued",
      "running",
      "waiting_for_agent",
      "waiting_for_user",
      "waiting_for_browser",
      "rate_limited",
      "interrupted",
    ] as const) {
      expect(projectHasScheduledWork(open, linked(status))).toBe(true);
    }
  });
  it("does not hold for finished tasks alone with every step done", () => {
    for (const status of ["completed", "failed", "cancelled"] as const) {
      expect(projectHasScheduledWork(open, linked(status))).toBe(false);
    }
    expect(projectHasScheduledWork(open, [])).toBe(false);
  });
  it("holds for a step not done with no tasks, and never for a closed project", () => {
    expect(projectHasScheduledWork(project({ id: "a" }), [])).toBe(true);
    const closed = project({ id: "a", closed: { kind: "done", agoMs: HOUR } });
    expect(projectHasScheduledWork(closed, linked("running"))).toBe(false);
  });
});
