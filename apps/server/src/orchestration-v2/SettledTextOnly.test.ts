import {
  EventId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { isStreamingReplyText, keepSettledText } from "./SettledTextOnly.ts";

type ThreadEvent = Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }>;
const threadId = ThreadId.make("thread-settled-text");
const runId = RunId.make("run-settled-text");
const now = DateTime.makeUnsafe("2026-11-29T22:00:00.000Z");

function message(
  sequence: number,
  options: { text: string; streaming: boolean; role?: "assistant" | "user"; id?: string },
): ThreadEvent {
  return {
    kind: "event",
    sequence,
    event: {
      id: EventId.make(`event-${sequence}`),
      type: "message.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: {
        id: MessageId.make(options.id ?? "message-1"),
        threadId,
        runId,
        nodeId: null,
        createdBy: "agent",
        creationSource: "provider",
        role: options.role ?? "assistant",
        text: options.text,
        attachments: [],
        streaming: options.streaming,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

function item(
  sequence: number,
  options: { type: "assistant_message" | "reasoning"; streaming: boolean; text?: string },
): ThreadEvent {
  const base = {
    id: TurnItemId.make(`item-${options.type}`),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: options.streaming ? ("running" as const) : ("completed" as const),
    title: null,
    startedAt: now,
    completedAt: options.streaming ? null : now,
    updatedAt: now,
    text: options.text ?? "Thinking it over",
    streaming: options.streaming,
  };
  return {
    kind: "event",
    sequence,
    event: {
      id: EventId.make(`event-${sequence}`),
      type: "turn-item.updated",
      threadId,
      runId,
      occurredAt: now,
      payload:
        options.type === "assistant_message"
          ? { ...base, type: "assistant_message", messageId: MessageId.make("message-1") }
          : { ...base, type: "reasoning" },
    },
  } as ThreadEvent;
}

describe("settled text only (1.67.73 replies in one go)", () => {
  it("leaves out only reply text that is still streaming", () => {
    expect(isStreamingReplyText(message(1, { text: "Hel", streaming: true }))).toBe(true);
    expect(isStreamingReplyText(message(2, { text: "Hello.", streaming: false }))).toBe(false);
    expect(isStreamingReplyText(message(3, { text: "Hi", streaming: true, role: "user" }))).toBe(
      false,
    );
    expect(isStreamingReplyText(item(4, { type: "assistant_message", streaming: true }))).toBe(
      true,
    );
    expect(isStreamingReplyText(item(5, { type: "assistant_message", streaming: false }))).toBe(
      false,
    );
    // Reasoning is not reply text: it keeps streaming to the work row.
    expect(isStreamingReplyText(item(6, { type: "reasoning", streaming: true }))).toBe(false);
    expect(isStreamingReplyText({ kind: "synchronized" })).toBe(false);
  });

  it("keeps the finished message and every other event, in order, at their sequences", () => {
    const events = [
      message(1, { text: "Let me", streaming: true }),
      item(2, { type: "assistant_message", streaming: true, text: "Let me" }),
      message(3, { text: "Let me check.", streaming: false }),
      item(4, { type: "reasoning", streaming: true }),
      message(5, { text: "The", streaming: true, id: "message-2" }),
      message(6, { text: "The answer.", streaming: false, id: "message-2" }),
    ];
    expect(keepSettledText(events).map((event) => event.sequence)).toEqual([3, 4, 6]);
    const plain = [message(1, { text: "Done.", streaming: false })];
    expect(keepSettledText(plain)).toBe(plain);
  });

  it("a long reply costs one copy of its text instead of one per update", () => {
    // Paragraph streaming sends the whole message so far at each Markdown boundary.
    const paragraphs = Array.from(
      { length: 30 },
      (_, index) => `Paragraph ${String(index + 1)}: ${"words that explain the result ".repeat(8)}`,
    );
    const updates = paragraphs.map((_, index) =>
      message(index + 1, {
        text: paragraphs.slice(0, index + 1).join("\n\n"),
        streaming: index < paragraphs.length - 1,
      }),
    );
    const bytes = (events: ReadonlyArray<ThreadEvent>) =>
      events.reduce((total, event) => total + JSON.stringify(event).length, 0);
    const before = bytes(updates);
    const after = bytes(keepSettledText(updates));
    expect(after).toBe(bytes([updates.at(-1)!]));
    expect(after * 10).toBeLessThan(before);
  });
});
