import { describe, expect, it } from "vite-plus/test";
import { MessageId, TurnId } from "@t3tools/contracts";

import { buildChatFeed, workEntriesFromActivities } from "./chatFeed.ts";

function message(id: string, role: "user" | "assistant", text: string, createdAt: string) {
  return {
    id: MessageId.make(id),
    role,
    text,
    turnId: TurnId.make("turn-1"),
    streaming: false,
    createdAt,
    updatedAt: createdAt,
  };
}

describe("buildChatFeed", () => {
  it("puts messages and plans in time order with a divider", () => {
    const items = buildChatFeed({
      messages: [
        message("m1", "user", "hello", "2026-11-04T09:00:00.000Z"),
        message("m2", "assistant", "hi", "2026-11-04T09:00:01.000Z"),
      ],
      proposedPlans: [],
      activities: [],
    });
    expect(items.map((item) => item.kind)).toEqual(["divider", "message", "message"]);
    expect(items[1]?.kind === "message" ? items[1].message.text : null).toBe("hello");
  });

  it("hides work steps unless the setting is on", () => {
    const activities = [
      {
        id: "a1",
        tone: "tool" as const,
        kind: "tool.completed",
        summary: "Ran the tests",
        payload: {},
        turnId: TurnId.make("turn-1"),
        createdAt: "2026-11-04T09:00:02.000Z",
      },
    ];
    const hidden = buildChatFeed({
      messages: [],
      proposedPlans: [],
      activities: activities as never,
    });
    const shown = buildChatFeed({
      messages: [],
      proposedPlans: [],
      activities: activities as never,
      showToolSteps: true,
    });
    expect(hidden.some((item) => item.kind === "work")).toBe(false);
    expect(shown.some((item) => item.kind === "work")).toBe(true);
  });

  it("keeps tool progress and checkpoints out of the work rows", () => {
    const entries = workEntriesFromActivities([
      {
        id: "a1",
        tone: "info",
        kind: "tool.progress",
        summary: "half way",
        payload: {},
        turnId: TurnId.make("turn-1"),
        createdAt: "2026-11-04T09:00:00.000Z",
      },
      {
        id: "a2",
        tone: "info",
        kind: "checkpoint.captured",
        summary: "Checkpoint captured",
        payload: {},
        turnId: TurnId.make("turn-1"),
        createdAt: "2026-11-04T09:00:01.000Z",
      },
      {
        id: "a3",
        tone: "tool",
        kind: "tool.completed",
        summary: "Ran the tests",
        payload: {},
        turnId: TurnId.make("turn-1"),
        createdAt: "2026-11-04T09:00:02.000Z",
      },
    ] as never);
    expect(entries.map((entry) => entry.label)).toEqual(["Ran the tests"]);
  });

  it("sorts out-of-order timestamps and preserves item identity for unchanged messages", () => {
    const m1 = message("m1", "user", "first", "2026-11-04T09:00:00.000Z");
    const m2 = message("m2", "assistant", "second", "2026-11-04T09:00:05.000Z");
    const m3a = message("m3", "assistant", "third", "2026-11-04T09:00:10.000Z");
    const m3b = { ...m3a, text: "third updated" };

    const outOfOrder = buildChatFeed({
      messages: [m2, m1],
      proposedPlans: [],
      activities: [],
    });
    expect(outOfOrder.filter((i) => i.kind === "message").map((i) => i.id)).toEqual(["m1", "m2"]);

    const first = buildChatFeed({
      messages: [m1, m2, m3a],
      proposedPlans: [],
      activities: [],
    });
    const second = buildChatFeed({
      messages: [m1, m2, m3b],
      proposedPlans: [],
      activities: [],
    });
    expect(second[1]).toBe(first[1]);
    expect(second[2]).toBe(first[2]);
    expect(second[3]).not.toBe(first[3]);
  });
});

describe("work rows mask credentials (1.67.73)", () => {
  it("shows a step's command with its credentials hidden", () => {
    const key = ["gh", "p_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("");
    const entries = workEntriesFromActivities([
      {
        id: "a1",
        tone: "tool",
        kind: "tool.completed",
        summary: `GH_TOKEN=${key} git push`,
        payload: {},
        turnId: TurnId.make("turn-1"),
        createdAt: "2026-11-04T09:00:00.000Z",
      },
    ] as never);
    expect(entries.map((entry) => entry.label)).toEqual(["[hidden] git push"]);
  });

  it("shows a step's paths word for word (1.67.73 review)", () => {
    const summary = "git diff -- packages/contracts/src/personalProgressNote.ts";
    const entries = workEntriesFromActivities([
      {
        id: "a1",
        tone: "tool",
        kind: "tool.completed",
        summary,
        payload: {},
        turnId: TurnId.make("turn-1"),
        createdAt: "2026-11-04T09:00:00.000Z",
      },
    ] as never);
    expect(entries.map((entry) => entry.label)).toEqual([summary]);
  });
});
