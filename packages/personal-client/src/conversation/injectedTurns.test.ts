import {
  ComposerContextId,
  MessageId,
  PERSONAL_CHAT_NOTICE_CONTEXT_KIND,
  PERSONAL_TASK_MESSAGE_CONTEXT_KIND,
  type OrchestrationMessageContext,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildChatFeed } from "../feed/chatFeed.ts";
import type { OrchestrationMessage } from "../conversation/wireTypes.ts";
import { turnStartByAssistantItem } from "../feed/contextUsed.ts";
import { buildConversationItems, isTurnBoundary } from "./conversationModel.ts";
import { injectedTurnKind, type InjectedTurnCandidate } from "./injectedTurns.ts";
import type { ChatMessage, TimelineEntry } from "./types.ts";

const taskContext = (turn: "start" | "retry" | "continuation"): OrchestrationMessageContext => ({
  version: 1,
  records: [
    {
      version: 1,
      contextId: ComposerContextId.make(PERSONAL_TASK_MESSAGE_CONTEXT_KIND),
      label: "Task turn",
      kind: PERSONAL_TASK_MESSAGE_CONTEXT_KIND,
      payload: {
        taskId: "task-1",
        attempt: 1,
        turn,
        source: "delegation",
        title: "Fix the remote",
        delegatorBotId: null,
        children: [],
      },
    },
  ],
});

const noticeContext = (notice: string): OrchestrationMessageContext => ({
  version: 1,
  records: [
    {
      version: 1,
      contextId: ComposerContextId.make(PERSONAL_CHAT_NOTICE_CONTEXT_KIND),
      label: "Chat notice",
      kind: PERSONAL_CHAT_NOTICE_CONTEXT_KIND,
      payload: { notice, provider: "Release" },
    },
  ],
});

const row = (input: Partial<InjectedTurnCandidate> & { readonly text: string }) => ({
  id: "m-1",
  role: "user",
  ...input,
});

describe("injectedTurnKind: what stays hidden", () => {
  it("hides a helper's report that woke the bot (the Cinelite screenshot)", () => {
    expect(
      injectedTurnKind(
        row({
          text: "The mouse mode is gone, and the remote now drives every screen.",
          createdBy: "agent",
          creationSource: "provider",
        }),
      ),
    ).toBe("helper-report");
  });

  it("hides the server's own wakes: delegated completion, restart, limit resume, compaction", () => {
    for (const text of [
      "Delegated task n-1 reached a terminal state. Use task_status with taskId n-1 to read the result.",
      "T3 Code restarted. Continue the turn.",
      "Continue where you left off.",
      "/compact",
    ]) {
      expect(injectedTurnKind(row({ text, createdBy: "agent", creationSource: "server" }))).toBe(
        "app-continue",
      );
    }
  });

  it("hides a retry's continue prompt by its id", () => {
    expect(
      injectedTurnKind(
        row({
          id: "personal-continue:3f2a",
          text: "Continue.",
          createdBy: "system",
          creationSource: "server",
        }),
      ),
    ).toBe("app-continue");
  });

  it("hides a task continuation by its marker", () => {
    expect(
      injectedTurnKind(
        row({
          id: "personal-task-task-1-1",
          text: "[Task continuation] Your delegated tasks have finished. Their results:",
          context: taskContext("continuation"),
          createdBy: "system",
          creationSource: "server",
        }),
      ),
    ).toBe("task-continuation");
  });

  it("hides a task continuation from before the marker, by its id and header", () => {
    expect(
      injectedTurnKind(
        row({
          id: "personal-task-abc-2",
          text: "[Task continuation] These delegated tasks have finished. Their results:\n\n### Fix (completed)",
        }),
      ),
    ).toBe("task-continuation");
  });

  it("hides a release waiter's notice", () => {
    expect(
      injectedTurnKind(
        row({
          id: "personal-release-notice-x",
          text: "Release notice from the app's release waiter (the user did not type this).\nLive.",
          context: noticeContext("release-landed"),
          createdBy: "system",
          creationSource: "server",
        }),
      ),
    ).toBe("release-notice");
  });

  it("hides the other server turn notices (auto-continue, fallback, a lead's answer)", () => {
    for (const notice of ["usage-limit-resumed", "model-fallback-resumed", "team-bot-answer"]) {
      expect(injectedTurnKind(row({ text: "Continue.", context: noticeContext(notice) }))).toBe(
        "server-notice",
      );
    }
  });

  it("hides a task runner's stuck alert steered into a lead's turn", () => {
    expect(
      injectedTurnKind(
        row({
          id: "personal-task-steer-9a8b7c",
          text: 'Task runner: task "Fix the remote" (task-1) may be stuck. It has shown no new output for 20 minutes while its turn is running.',
          createdBy: "system",
          creationSource: "server",
        }),
      ),
    ).toBe("stuck-alert");
  });
});

describe("injectedTurnKind: what stays shown", () => {
  it("never hides what the owner typed, with or without attachments", () => {
    expect(
      injectedTurnKind(
        row({ text: "Hide those too", createdBy: "user", creationSource: "mobile" }),
      ),
    ).toBeNull();
    expect(
      injectedTurnKind(
        row({
          text: "Release notice from the app's release waiter: I typed this myself",
          createdBy: "user",
          creationSource: "mobile",
        }),
      ),
    ).toBeNull();
    // A message the owner sent with only a photo: the rows carry the same creation fields.
    expect(
      injectedTurnKind(row({ text: "", createdBy: "user", creationSource: "mobile" })),
    ).toBeNull();
  });

  it("never hides an owner-typed row even when it looks like a task turn", () => {
    expect(
      injectedTurnKind(
        row({
          id: "personal-task-abc-2",
          text: "[Task continuation] pasted by hand",
          createdBy: "user",
          creationSource: "mobile",
        }),
      ),
    ).toBeNull();
  });

  it("keeps the owner's reply from a notification and a voice call (written by the server)", () => {
    expect(
      injectedTurnKind(
        row({
          id: "phone-reply:c1",
          text: "yes go",
          createdBy: "system",
          creationSource: "server",
        }),
      ),
    ).toBeNull();
    expect(
      injectedTurnKind(
        row({ id: "voice-call:1", text: "Ship it", createdBy: "system", creationSource: "server" }),
      ),
    ).toBeNull();
  });

  it("keeps a routine's delivery, a guest's words and another bot's message", () => {
    expect(
      injectedTurnKind(
        row({
          text: "Morning summary",
          createdBy: "agent",
          creationSource: "server",
          scheduledTaskId: "routine-1",
        }),
      ),
    ).toBeNull();
    expect(
      injectedTurnKind(
        row({
          text: "Guest (Ana): hi",
          createdBy: "agent",
          creationSource: "server",
          context: {
            version: 1,
            records: [],
            guest: { guestMessageId: "g-1", name: "Ana", text: "hi" },
          } as unknown as OrchestrationMessageContext,
        }),
      ),
    ).toBeNull();
    expect(
      injectedTurnKind(row({ text: "From Opusito", createdBy: "agent", creationSource: "mcp" })),
    ).toBeNull();
  });

  it("keeps a task's opening brief and a lead's steer_task update", () => {
    expect(
      injectedTurnKind(
        row({
          id: "personal-task-task-1-1",
          text: "[Delegated task from Opusito]\n\nTitle: Fix the remote",
          context: taskContext("start"),
        }),
      ),
    ).toBeNull();
    expect(
      injectedTurnKind(
        row({ id: "personal-task-steer-1a2b", text: "Update from Opusito: also hide those" }),
      ),
    ).toBeNull();
  });

  it("keeps the notice rows that are not turn starters, and every non-user row", () => {
    expect(
      injectedTurnKind(row({ text: "Saved a note", context: noticeContext("memory-saved") })),
    ).toBeNull();
    expect(
      injectedTurnKind(
        row({ role: "assistant", text: "Reply", createdBy: "agent", creationSource: "provider" }),
      ),
    ).toBeNull();
  });

  it("keeps rows that carry no creation fields (offline drafts, older reads)", () => {
    expect(injectedTurnKind(row({ text: "hello" }))).toBeNull();
  });
});

function message(id: string, role: ChatMessage["role"], text: string, at: number, extra = {}) {
  const iso = new Date(Date.UTC(2026, 11, 5, 19, 0, at)).toISOString();
  return {
    kind: "message" as const,
    id,
    createdAt: iso,
    message: {
      id: MessageId.make(id),
      role,
      text,
      turnId: null,
      streaming: false,
      createdAt: iso,
      updatedAt: iso,
      ...extra,
    } as ChatMessage,
  } satisfies TimelineEntry;
}

const build = (timeline: ReadonlyArray<TimelineEntry>) =>
  buildConversationItems(timeline, { hideInjected: true });

describe("buildConversationItems with injected turns", () => {
  const entries = [
    message("u-1", "user", "Make every button work", 1, {
      createdBy: "user",
      creationSource: "mobile",
    }),
    message("a-1", "assistant", "I've told the helper it has the TV to itself.", 2),
    message("w-1", "user", "The mouse mode is gone…", 3, {
      createdBy: "agent",
      creationSource: "provider",
    }),
    message("a-2", "assistant", "The helper finished: remote works.", 4),
  ];

  it("turns the helper's report into an invisible turn start, not a bubble", () => {
    const items = build(entries);
    expect(items.map((item) => item.kind)).toEqual([
      "divider",
      "message",
      "message",
      "hidden-turn",
      "message",
    ]);
    const hidden = items[3]!;
    expect(hidden.kind === "hidden-turn" && hidden.injected).toBe("helper-report");
    expect(isTurnBoundary(hidden)).toBe(true);
    const userBubbles = items.filter(
      (item) => item.kind === "message" && item.message.role === "user",
    );
    expect(userBubbles.map((item) => item.id)).toEqual(["u-1"]);
  });

  it("keeps each reply's own Context used turn", () => {
    const starters = turnStartByAssistantItem(build(entries));
    expect(starters.get("a-1")).toBe("u-1");
    expect(starters.get("a-2")).toBe("w-1");
  });

  it("dates nothing for a hidden row: no divider is left with nothing under it", () => {
    const later = 3 * 60 * 60;
    const items = build([
      message("u-1", "user", "Go", 1, { createdBy: "user", creationSource: "mobile" }),
      message("w-1", "user", "report", later, { createdBy: "agent", creationSource: "provider" }),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["divider", "message", "hidden-turn"]);
    const answered = build([
      message("u-1", "user", "Go", 1, { createdBy: "user", creationSource: "mobile" }),
      message("w-1", "user", "report", later, { createdBy: "agent", creationSource: "provider" }),
      message("a-1", "assistant", "Done.", later + 1),
    ]);
    expect(answered.map((item) => item.kind)).toEqual([
      "divider",
      "message",
      "hidden-turn",
      "divider",
      "message",
    ]);
  });

  it("hides nothing unless asked, so the parked web app draws what it always drew", () => {
    expect(buildConversationItems(entries).map((item) => item.kind)).not.toContain("hidden-turn");
  });

  it("is what the Android chat feed asks for", () => {
    const feed = buildChatFeed({
      messages: entries.map((entry) => entry.message as unknown as OrchestrationMessage),
      proposedPlans: [],
      activities: [],
    });
    expect(feed.map((item) => item.kind)).toContain("hidden-turn");
  });
});
