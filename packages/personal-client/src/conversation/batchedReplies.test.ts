import {
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  WRITING_REPLY_LINE,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  QUIET_RUN_REVEAL_MS,
  REPLY_BOOKKEEPING_TOOLS,
  isReplyBookkeepingTool,
  batchReplies,
  replyLiveLine,
  shownMessages,
} from "./batchedReplies.ts";
import { groupRunWork, runWork, workStepLabel } from "./liveWork.ts";

// Fake credentials are built at run time, so no scanner mistakes this file for a leak.
const fakeKey = (...parts: ReadonlyArray<string>) => parts.join("");
const GH_KEY = fakeKey("gh", "p_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8");

const threadId = ThreadId.make("thread-1");
const instanceId = ProviderInstanceId.make("claude");
const second = (n: number) => DateTime.makeUnsafe(Date.UTC(2026, 10, 29, 20, 0, n));

function run(status: OrchestrationV2Run["status"], ordinal = 1): OrchestrationV2Run {
  const live =
    status === "running" || status === "starting" || status === "waiting" || status === "queued";
  return {
    id: RunId.make(`run-${ordinal}`),
    threadId,
    ordinal,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "claude-sonnet-5-5" },
    providerThreadId: null,
    userMessageId: MessageId.make(`user-${ordinal}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: second(0),
    startedAt: status === "queued" ? null : second(1),
    completedAt: live ? null : second(59),
    checkpointId: null,
    contextHandoffId: null,
  };
}

/** One step of a turn, in order: text the bot said, a tool, or a card that waits on the owner. */
type Part =
  | {
      readonly said: string;
      readonly id: string;
      readonly streaming?: boolean;
      readonly phase?: "commentary" | "final_answer";
    }
  | { readonly tool: string; readonly status?: OrchestrationV2TurnItem["status"] }
  /** A tool the bot calls by name (an MCP or built-in tool), e.g. `mcp__t3-code__save_memory`. */
  | { readonly named: string; readonly status?: OrchestrationV2TurnItem["status"] }
  | {
      readonly wait: "approval_request" | "user_input_request";
      readonly status?: OrchestrationV2TurnItem["status"];
    };

function turn(
  status: OrchestrationV2Run["status"],
  parts: ReadonlyArray<Part>,
  options: { readonly ordinal?: number; readonly withoutRows?: boolean } = {},
): {
  readonly run: OrchestrationV2Run;
  readonly messages: OrchestrationV2ConversationMessage[];
  readonly items: OrchestrationV2TurnItem[];
} {
  const theRun = run(status, options.ordinal ?? 1);
  const messages: OrchestrationV2ConversationMessage[] = [];
  const items: OrchestrationV2TurnItem[] = [];
  parts.forEach((part, index) => {
    const at = second(2 + index * 2 + (options.ordinal ?? 1) * 100);
    const base = {
      threadId,
      runId: theRun.id,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: index + 1,
      title: null,
      startedAt: at,
      updatedAt: at,
    } as const;
    if ("said" in part) {
      const streaming = part.streaming === true;
      messages.push({
        id: MessageId.make(part.id),
        threadId,
        runId: theRun.id,
        nodeId: null,
        createdBy: "agent",
        creationSource: "provider",
        role: "assistant",
        text: part.said,
        attachments: [],
        streaming,
        createdAt: at,
        updatedAt: at,
      } as OrchestrationV2ConversationMessage);
      if (options.withoutRows === true) return;
      items.push({
        ...base,
        id: TurnItemId.make(`item-${part.id}`),
        type: "assistant_message",
        messageId: MessageId.make(part.id),
        text: part.said,
        streaming,
        status: streaming ? "running" : "completed",
        completedAt: streaming ? null : at,
        ...(part.phase === undefined ? {} : { phase: part.phase }),
      } as OrchestrationV2TurnItem);
      return;
    }
    if ("named" in part) {
      const toolStatus = part.status ?? "completed";
      items.push({
        ...base,
        id: TurnItemId.make(`named-${String(index)}-${String(options.ordinal ?? 1)}`),
        type: "dynamic_tool",
        toolName: part.named,
        input: {},
        status: toolStatus,
        completedAt: toolStatus === "running" ? null : at,
      } as OrchestrationV2TurnItem);
      return;
    }
    if ("tool" in part) {
      const toolStatus = part.status ?? "completed";
      items.push({
        ...base,
        id: TurnItemId.make(`tool-${String(index)}-${String(options.ordinal ?? 1)}`),
        type: "command_execution",
        input: part.tool,
        description: part.tool,
        status: toolStatus,
        completedAt: toolStatus === "running" ? null : at,
      } as OrchestrationV2TurnItem);
      return;
    }
    items.push({
      ...base,
      id: TurnItemId.make(`wait-${String(index)}`),
      type: part.wait,
      status: part.status ?? "waiting",
      completedAt: null,
      ...(part.wait === "approval_request"
        ? { requestId: "approval-1", requestKind: "command", command: "rm -rf build" }
        : { requestId: "question-1", questions: [] }),
    } as unknown as OrchestrationV2TurnItem);
  });
  return { run: theRun, messages, items };
}

function projection(
  ...turns: ReadonlyArray<ReturnType<typeof turn>>
): OrchestrationV2ThreadProjection {
  const items = turns.flatMap((each) => each.items);
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project-1"),
      title: "Replies",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "claude-sonnet-5-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: second(0),
      updatedAt: second(59),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: turns.map((each) => each.run),
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: turns.flatMap((each) => each.messages),
    plans: [],
    turnItems: items,
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: items.map((item, position) => ({
      position,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    })),
    updatedAt: second(59),
  };
}

const shownIds = (value: OrchestrationV2ThreadProjection) =>
  shownMessages(value.messages, batchReplies(value)).map((message) => message.id as string);

describe("replies in one go: what the chat shows", () => {
  it("1. keeps a live turn's text out of the chat, in-between lines and all", () => {
    const live = projection(
      turn("running", [
        { said: "Let me check the logs…", id: "a" },
        { tool: "read the log", status: "running" },
        { said: "The answer so f", id: "b", streaming: true },
      ]),
    );
    expect(shownIds(live)).toEqual([]);
    const batched = batchReplies(live);
    expect([...batched.said]).toEqual(["a", "b"]);
  });

  it("1. shows what the bot sent the user mid-turn (send_to_user), and not its in-between lines", () => {
    const parts = [
      { said: "Let me check the logs…", id: "a" },
      { named: "mcp__t3-code__send_to_user" },
      { said: "Back to the logs.", id: "b" },
    ] as const;
    const withSent = (value: OrchestrationV2ThreadProjection): OrchestrationV2ThreadProjection => ({
      ...value,
      messages: [
        ...value.messages,
        // The server stores it with no turn (sentMessages.ts).
        {
          ...value.messages[0]!,
          id: MessageId.make("personal-sent-1"),
          runId: null,
          text: "Halfway.",
        },
      ],
    });
    const live = withSent(
      projection(turn("running", [...parts, { tool: "read the log", status: "running" }])),
    );
    expect(shownIds(live)).toEqual(["personal-sent-1"]);

    const done = withSent(
      projection(
        turn("completed", [...parts, { tool: "read the log" }, { said: "All green.", id: "c" }]),
      ),
    );
    expect(shownIds(done).toSorted()).toEqual(["c", "personal-sent-1"]);
  });

  it("2. shows only the final answer of a finished turn: the text after its last tool step", () => {
    const done = projection(
      turn("completed", [
        { said: "Let me check the logs…", id: "a" },
        { tool: "read the log" },
        { said: "Now the tests.", id: "b" },
        { tool: "run tests" },
        { said: "All green. Here is what changed:", id: "c" },
        { said: "- one fix", id: "d" },
      ]),
    );
    expect(shownIds(done)).toEqual(["c", "d"]);
    expect([...batchReplies(done).said]).toEqual(["a", "b"]);
  });

  it("2. shows all of a turn that used no tools", () => {
    const done = projection(
      turn("completed", [
        { said: "First part.", id: "a" },
        { said: "Second part.", id: "b" },
      ]),
    );
    expect(shownIds(done)).toEqual(["a", "b"]);
    expect(batchReplies(done).hidden.size).toBe(0);
  });

  it("2. shows the last message when a tool came after the answer (a bot that saves a note)", () => {
    const done = projection(
      turn("completed", [
        { said: "Checking.", id: "a" },
        { tool: "grep" },
        { said: "Here is the full answer.", id: "b" },
        { tool: "update work record" },
      ]),
    );
    expect(shownIds(done)).toEqual(["b"]);
  });

  it("2. trusts Codex's own final-answer mark over commentary after the last step", () => {
    const done = projection(
      turn("completed", [
        { tool: "rg" },
        { said: "I will summarise now.", id: "a", phase: "commentary" },
        { said: "The summary.", id: "b", phase: "final_answer" },
      ]),
    );
    expect(shownIds(done)).toEqual(["b"]);
  });

  it("2. orders by time when the server left the message rows out", () => {
    const done = projection(
      turn(
        "completed",
        [{ said: "Looking.", id: "a" }, { tool: "ls" }, { said: "Found it.", id: "b" }],
        { withoutRows: true },
      ),
    );
    // No rows to place the text by: it is placed by when it was said.
    expect(shownIds(done)).toEqual(["b"]);
    expect([...batchReplies(done).said]).toEqual(["a"]);
  });

  it("3. shows the text before a question or approval with its card, while the turn waits", () => {
    const waiting = projection(
      turn("waiting", [
        { said: "I need to delete the build folder.", id: "a" },
        { wait: "approval_request" },
      ]),
    );
    expect(shownIds(waiting)).toEqual(["a"]);
    // Once approved, the turn runs on: the text stays shown, the new text waits for the end.
    const resumed = projection(
      turn("running", [
        { said: "I need to delete the build folder.", id: "a" },
        { wait: "approval_request", status: "completed" },
        { tool: "rm -rf build", status: "completed" },
        { said: "Rebuilding now.", id: "b" },
      ]),
    );
    expect(shownIds(resumed)).toEqual(["a"]);
    const finished = projection(
      turn("completed", [
        { said: "I need to delete the build folder.", id: "a" },
        { wait: "approval_request", status: "completed" },
        { tool: "rm -rf build" },
        { said: "Rebuilding now.", id: "b" },
        { tool: "build" },
        { said: "Done: build green.", id: "c" },
      ]),
    );
    expect(shownIds(finished)).toEqual(["a", "c"]);
  });

  // QA 1.67.73 (emulator, TEXTASK): the line was started 4 ms before the approval, but its row was
  // placed when its text was flushed, after the approval's. It must still show with the card.
  it("3. shows a line said just before an approval whose row landed after the card's", () => {
    const raced = turn("waiting", [
      { wait: "approval_request" },
      { said: "Before I run it, the plan: clean the old build, then rebuild.", id: "a" },
    ]);
    const [approval] = raced.items;
    const startedFirst = DateTime.subtract(approval!.startedAt!, { milliseconds: 4 });
    const fixed = {
      ...raced,
      messages: raced.messages.map((message) => ({ ...message, createdAt: startedFirst })),
    };
    expect(shownIds(projection(fixed))).toEqual(["a"]);
    // Approved and finished with a reply: the line stays and the reply shows.
    const answered = turn("completed", [
      { wait: "approval_request", status: "completed" },
      { said: "Before I run it, the plan: clean the old build, then rebuild.", id: "a" },
      { said: "Approved: the command ran.", id: "b" },
    ]);
    const answeredFixed = {
      ...answered,
      messages: answered.messages.map((message) =>
        message.id === "a" ? { ...message, createdAt: startedFirst } : message,
      ),
    };
    expect(shownIds(projection(answeredFixed))).toEqual(["a", "b"]);
  });

  it("2. a line said just before a tool step stays in the steps view though its row came after", () => {
    const raced = turn("completed", [
      { tool: "build" },
      { said: "Checking the build first.", id: "a" },
      { said: "Build green.", id: "b" },
    ]);
    const [tool] = raced.items;
    const startedFirst = DateTime.subtract(tool!.startedAt!, { milliseconds: 4 });
    const fixed = {
      ...raced,
      messages: raced.messages.map((message) =>
        message.id === "a" ? { ...message, createdAt: startedFirst } : message,
      ),
    };
    expect(shownIds(projection(fixed))).toEqual(["b"]);
    expect([...batchReplies(projection(fixed)).said]).toEqual(["a"]);
  });

  it("2. a long step's late updates do not pull the answer before it", () => {
    const done = turn("completed", [
      { tool: "watch the build" },
      { said: "Here is the answer.", id: "a" },
    ]);
    // The step started first and was still updating after the answer was written.
    const items = done.items.map((item) =>
      item.type === "command_execution" ? { ...item, updatedAt: second(500) } : item,
    );
    expect(shownIds(projection({ ...done, items }))).toEqual(["a"]);
  });

  it("4. shows everything a failed, interrupted or cancelled turn said, at once", () => {
    for (const status of ["failed", "interrupted", "cancelled"] as const) {
      const ended = projection(
        turn(status, [
          { said: "Let me check.", id: "a" },
          { tool: "ls" },
          { said: "Half an ans", id: "b", streaming: true },
        ]),
      );
      expect(shownIds(ended)).toEqual(["a", "b"]);
    }
  });

  it("only touches the bot's text: the user's messages and earlier turns stay as they were", () => {
    const earlier = turn("completed", [{ said: "Old answer.", id: "old" }], { ordinal: 1 });
    const live = turn("running", [{ said: "New in-betw", id: "new", streaming: true }], {
      ordinal: 2,
    });
    const value = projection(earlier, live);
    const withUser = {
      ...value,
      messages: [
        ...value.messages,
        { ...value.messages[0]!, id: MessageId.make("user-2"), role: "user" as const, text: "Hi" },
      ],
    };
    expect(shownIds(withUser)).toEqual(["old", "user-2"]);
  });

  it("a group's mirrored reply (no turn on the group thread) shows once written", () => {
    const value = projection();
    const message = (streaming: boolean): OrchestrationV2ConversationMessage =>
      ({
        id: MessageId.make("personal-group-r1-reply-1"),
        threadId,
        runId: null,
        nodeId: null,
        createdBy: "system",
        creationSource: "server",
        role: "assistant",
        text: "Member's reply so far",
        attachments: [],
        streaming,
        createdAt: second(3),
        updatedAt: second(3),
      }) as OrchestrationV2ConversationMessage;
    expect(shownIds({ ...value, messages: [message(true)] })).toEqual([]);
    expect(shownIds({ ...value, messages: [message(false)] })).toEqual([
      "personal-group-r1-reply-1",
    ]);
  });

  it("keeps the same array when nothing is hidden, so the feed memo holds", () => {
    const value = projection(turn("completed", [{ said: "Hi.", id: "a" }]));
    expect(shownMessages(value.messages, batchReplies(value))).toBe(value.messages);
  });
});

// Review of 6b1e669dc286 (P1): "answer → update_work_record → Saved." showed only "Saved.", and
// once the next turn started the answer could not be seen at all. Each case fails on the old rule
// (the answer is the text after the last tool step of any kind).
describe("replies in one go: bookkeeping tools do not end the answer", () => {
  it("answer → work record → 'Saved.' shows both", () => {
    const done = projection(
      turn("completed", [
        { said: "Let me look.", id: "x" },
        { tool: "grep -rn retry src" },
        { said: "The retry loop never backs off; here is the fix: …", id: "a" },
        { named: "mcp__t3-code__update_work_record" },
        { said: "Saved.", id: "b" },
      ]),
    );
    expect(shownIds(done)).toEqual(["a", "b"]);
    expect([...batchReplies(done).said]).toEqual(["x"]);
  });

  it("answer → save_memory with nothing after it shows the whole answer", () => {
    const done = projection(
      turn("completed", [
        { tool: "read notes" },
        { said: "Here is the plan:", id: "a" },
        { said: "- step one\n- step two", id: "b" },
        { named: "mcp__t3-code__save_memory" },
      ]),
    );
    expect(shownIds(done)).toEqual(["a", "b"]);
  });

  it("real tool → answer → notify_user → short line: the answer and the line show", () => {
    const done = projection(
      turn("completed", [
        { said: "Checking the build.", id: "x" },
        { tool: "rg TODO" },
        { said: "Build is green; two TODOs left.", id: "a" },
        { named: "mcp__t3-code__notify_user" },
        { said: "Pinged you.", id: "b" },
      ]),
    );
    expect(shownIds(done)).toEqual(["a", "b"]);
    expect([...batchReplies(done).said]).toEqual(["x"]);
  });

  it("a turn whose only steps are bookkeeping shows everything it said", () => {
    const done = projection(
      turn("completed", [
        { said: "Noted: you prefer metric units.", id: "a" },
        { named: "mcp__t3-code__save_memory" },
        { named: "TodoWrite" },
        { said: "Saved.", id: "b" },
      ]),
    );
    expect(shownIds(done)).toEqual(["a", "b"]);
    expect(batchReplies(done).hidden.size).toBe(0);
    const onlyStep = projection(
      turn("completed", [
        { named: "mcp__t3-code__forget_memory" },
        { said: "Forgotten.", id: "a" },
      ]),
    );
    expect(shownIds(onlyStep)).toEqual(["a"]);
  });

  it("a real tool after the bookkeeping one still ends the text before it", () => {
    const done = projection(
      turn("completed", [
        { said: "Saving first.", id: "x" },
        { named: "mcp__t3-code__update_work_record" },
        { tool: "run tests" },
        { said: "All green.", id: "a" },
      ]),
    );
    expect(shownIds(done)).toEqual(["a"]);
  });

  it("keeps Codex's final-answer mark across a bookkeeping step", () => {
    const done = projection(
      turn("completed", [
        { tool: "rg" },
        { said: "I will summarise now.", id: "a", phase: "commentary" },
        { said: "The summary.", id: "b", phase: "final_answer" },
        { named: "t3-code.update_work_record" },
        { said: "Recorded.", id: "c", phase: "commentary" },
      ]),
    );
    expect(shownIds(done)).toEqual(["b"]);
  });

  it("knows our server's bookkeeping tools by any provider's spelling of the name", () => {
    expect(REPLY_BOOKKEEPING_TOOLS).toContain("update_work_record");
    for (const name of [
      // Claude
      "mcp__t3-code__update_work_record",
      "mcp__t3-code__update_project",
      "mcp__t3-code__notify_user",
      "mcp__t3-code__cast_vote",
      // Codex
      "t3-code.save_memory",
      "t3-code-direct.update_work_record",
      "forget_memory",
      // ACP
      "t3-code · update_work_record",
      "mcp_t3-code_save_memory",
      // OpenCode, and OpenCode 2's per-thread server name
      "t3-code_update_work_record",
      "t3-code-thread_opencode2-adapter_update_work_record",
      "t3-code_update_work_record completed",
      // The providers' own to-do lists, bare
      "TodoWrite",
      "update_plan",
    ]) {
      expect(isReplyBookkeepingTool(name), name).toBe(true);
    }
    for (const name of [
      "mcp__linear__update_project",
      "linear.update_project",
      "linear_update_project",
      "mcp__notion__save_memory",
      "mcp__other__TodoWrite",
      "mcp__t3-code__read_pages",
      "t3-code_read_pages",
      "Bash",
      "save_memory_dump",
      "",
      null,
    ]) {
      expect(isReplyBookkeepingTool(name), String(name)).toBe(false);
    }
  });

  it("ends the answer at another server's update_project", () => {
    const done = projection(
      turn("completed", [
        { said: "Let me file it.", id: "a" },
        { named: "mcp__linear__update_project" },
        { said: "Filed as LIN-42.", id: "b" },
      ]),
    );
    expect(shownIds(done)).toEqual(["b"]);
  });

  it("keeps the answer before OpenCode's update_work_record", () => {
    const done = projection(
      turn("completed", [
        { tool: "rg" },
        { said: "Here is the fix.", id: "a" },
        { named: "t3-code_update_work_record" },
        { said: "Saved.", id: "b" },
      ]),
    );
    expect(shownIds(done)).toEqual(["a", "b"]);
  });
});

describe("replies in one go: a turn that never settles", () => {
  const lastActivity = (value: OrchestrationV2ThreadProjection) =>
    Math.max(
      ...value.turnItems.map((item) => DateTime.toEpochMillis(item.updatedAt)),
      ...value.messages.map((message) => DateTime.toEpochMillis(message.updatedAt)),
    );
  const stuckTurn = () =>
    projection(
      turn("running", [
        { said: "Let me check.", id: "x" },
        { tool: "read the log" },
        { said: "Found it: the cron runs twice.", id: "a" },
      ]),
    );

  it(`shows a quiet running turn's answer after ${String(QUIET_RUN_REVEAL_MS / 1000)} s`, () => {
    const stuck = stuckTurn();
    const event = 5_000_000;
    expect(shownIds(stuck)).toEqual([]);
    const early = batchReplies(stuck, {
      nowMs: event + QUIET_RUN_REVEAL_MS - 1,
      lastEventAtMs: event,
    });
    expect(shownMessages(stuck.messages, early)).toEqual([]);
    expect(early.revealAt).toBe(event + QUIET_RUN_REVEAL_MS);
    const late = batchReplies(stuck, { nowMs: event + QUIET_RUN_REVEAL_MS, lastEventAtMs: event });
    expect(shownMessages(stuck.messages, late).map((message) => message.id as string)).toEqual([
      "a",
    ]);
    expect([...late.said]).toEqual(["x"]);
  });

  // Review of 5d5189a49a8a (item 3): quiet was server time against the phone's clock, so a
  // phone running 10 minutes fast showed a live turn's text at once.
  it("times the quiet on the phone's clock, whatever the server's times say", () => {
    const stuck = stuckTurn();
    const server = lastActivity(stuck);
    for (const skew of [10 * 60_000, -10 * 60_000, 0]) {
      const event = server + skew;
      const soon = batchReplies(stuck, { nowMs: event + 1_000, lastEventAtMs: event });
      expect(soon.hidden.has("a"), `skew ${String(skew)}`).toBe(true);
      expect(soon.revealAt, `skew ${String(skew)}`).toBe(event + QUIET_RUN_REVEAL_MS);
      const quiet = batchReplies(stuck, {
        nowMs: event + QUIET_RUN_REVEAL_MS,
        lastEventAtMs: event,
      });
      expect(quiet.hidden.has("a"), `skew ${String(skew)}`).toBe(false);
    }
  });

  it("keeps waiting while a step runs, text is still being written, or the turn waits on the owner", () => {
    const hour = 3_600_000;
    const stepRunning = projection(
      turn("running", [
        { said: "Building.", id: "a" },
        { tool: "build apk", status: "running" },
      ]),
    );
    const writing = projection(
      turn("running", [{ tool: "ls" }, { said: "The answer so f", id: "a", streaming: true }]),
    );
    const waiting = projection(
      turn("waiting", [
        { tool: "ls" },
        { said: "Done listing.", id: "a" },
        { wait: "user_input_request" },
      ]),
    );
    for (const value of [stepRunning, writing]) {
      const event = lastActivity(value);
      const batched = batchReplies(value, { nowMs: event + hour, lastEventAtMs: event });
      expect(batched.hidden.has("a")).toBe(true);
      expect(batched.revealAt).toBeNull();
    }
    // The text before the question already shows with its card; nothing else waits to show.
    expect(shownIds(waiting)).toEqual(["a"]);
  });
});

// Review of 6b1e669dc286 (P2 6): only the text since the last step before a question or approval
// shows with its card; earlier chatter stays in the steps view.
describe("replies in one go: text before an owner wait", () => {
  it("shows only the text since the last step before the newest wait", () => {
    const waiting = turn("waiting", [
      { said: "Hi, looking.", id: "x" },
      { tool: "ls build" },
      { said: "Found three old builds.", id: "y" },
      { said: "I need to delete them.", id: "a" },
      { wait: "approval_request" },
    ]);
    expect(shownIds(projection(waiting))).toEqual(["y", "a"]);
    expect([...batchReplies(projection(waiting)).said]).toEqual(["x"]);
    const finished = turn("completed", [
      { said: "Hi, looking.", id: "x" },
      { tool: "ls build" },
      { said: "Found three old builds.", id: "y" },
      { said: "I need to delete them.", id: "a" },
      { wait: "approval_request", status: "completed" },
      { tool: "rm -rf build" },
      { said: "Deleted; 2 GB free.", id: "c" },
    ]);
    expect(shownIds(projection(finished))).toEqual(["y", "a", "c"]);
  });

  it("keeps the text shown with an earlier card when a later wait comes", () => {
    const value = projection(
      turn("waiting", [
        { said: "Which branch?", id: "a" },
        { wait: "user_input_request", status: "completed" },
        { tool: "git checkout main" },
        { said: "On main. Delete the old tag?", id: "b" },
        { wait: "approval_request" },
      ]),
    );
    expect(shownIds(value)).toEqual(["a", "b"]);
  });

  it("keeps the line before an approval's own command with its card (QA 1.67.73 on bb4af6d48a)", () => {
    // Claude places the Bash step it asks about before the card; that step is still open.
    const waiting = turn("waiting", [
      { tool: "ls build" },
      { said: "Before I run it, the plan: clean, then rebuild.", id: "a" },
      { tool: "rm -rf build", status: "pending" },
      { wait: "approval_request" },
    ]);
    expect(shownIds(projection(waiting))).toEqual(["a"]);
    // After Approve the command finishes later than the card came: the line stays shown.
    const approved = turn("completed", [
      { tool: "ls build" },
      { said: "Before I run it, the plan: clean, then rebuild.", id: "a" },
      { tool: "rm -rf build" },
      { wait: "approval_request", status: "completed" },
      { said: "Approved: the command ran.", id: "b" },
    ]);
    const command = approved.items[2]!;
    approved.items[2] = { ...command, updatedAt: second(150) } as OrchestrationV2TurnItem;
    expect(shownIds(projection(approved))).toEqual(["a", "b"]);
  });

  it("a bookkeeping step before the wait does not cut the text before it", () => {
    const value = projection(
      turn("waiting", [
        { tool: "ls" },
        { said: "Two folders to remove.", id: "a" },
        { named: "mcp__t3-code__update_work_record" },
        { wait: "approval_request" },
      ]),
    );
    expect(shownIds(value)).toEqual(["a"]);
  });
});

describe("replies in one go: the in-between lines in the steps view", () => {
  it("2. puts a finished turn's in-between lines into its steps, without counting them as steps", () => {
    const value = projection(
      turn("completed", [
        { said: `Let me check the logs with ${GH_KEY}…`, id: "a" },
        { tool: "read the log" },
        { said: "Found it.", id: "b" },
      ]),
    );
    const work = runWork(value, { said: batchReplies(value).said });
    if (work.phase !== "settled") throw new Error("expected settled work");
    expect(work.steps.map(workStepLabel)).toEqual([
      "Let me check the logs with [hidden]…",
      "read the log",
    ]);
    expect(work.steps[0]!.kind).toBe("said");
    expect(work.summary.count).toBe(1);
    expect(JSON.stringify(work)).not.toContain(GH_KEY);
  });

  it("keeps a long in-between line whole (line by line) for the steps view", () => {
    const long = ["First paragraph of a long analysis.", "", "Second paragraph."].join("\n");
    const value = projection(
      turn("completed", [{ said: long, id: "a" }, { tool: "save" }, { said: "Done.", id: "b" }]),
    );
    const work = runWork(value, { said: batchReplies(value).said });
    expect(work.phase === "settled" && workStepLabel(work.steps[0]!)).toBe(
      "First paragraph of a long analysis.\nSecond paragraph.",
    );
  });

  it("shows a live turn's newest in-between line as its current step", () => {
    const value = projection(
      turn("running", [{ tool: "ls" }, { said: "Let me check the logs…", id: "a" }]),
    );
    const work = runWork(value, { said: batchReplies(value).said });
    expect(work.phase === "working" && work.current !== null && workStepLabel(work.current)).toBe(
      "Let me check the logs…",
    );
  });

  it("leaves the steps as they were without the said lines (Show replies as they're written)", () => {
    const value = projection(
      turn("completed", [
        { said: "Checking.", id: "a" },
        { tool: "ls" },
        { said: "Done.", id: "b" },
      ]),
    );
    const work = runWork(value);
    expect(work.phase === "settled" && work.steps.map(workStepLabel)).toEqual(["ls"]);
  });

  it("a group member's in-between line is the group's live row", () => {
    const member = projection(
      turn("running", [
        { said: "Reading the brief…", id: "a" },
        { tool: "ls", status: "completed" },
      ]),
    );
    const work = groupRunWork({
      roundLive: true,
      memberProjection: member,
      said: batchReplies(member).said,
    });
    expect(work.phase === "working" && work.steps.map(workStepLabel)).toEqual([
      "Reading the brief…",
      "ls",
    ]);
  });
});

describe("replies in one go: the chat header's live line", () => {
  it("1. reads Writing reply before the bot has said anything", () => {
    expect(replyLiveLine(projection(turn("running", [])))).toBe(WRITING_REPLY_LINE);
    // The answer itself streaming is not yet said: still Writing reply.
    expect(
      replyLiveLine(projection(turn("running", [{ said: "The ans", id: "a", streaming: true }]))),
    ).toBe(WRITING_REPLY_LINE);
  });

  it("1. shows the in-between line, redacted, while the step after it runs", () => {
    const value = projection(
      turn("running", [
        { said: `**Let me check** the logs at https://ci.example.com/x?t=${GH_KEY}`, id: "a" },
        { tool: "read the log", status: "running" },
      ]),
    );
    expect(replyLiveLine(value)).toBe("Let me check the logs at ci.example.com");
  });

  it("1. moves to the step being run once a tool after the line has finished", () => {
    const value = projection(
      turn("running", [
        { said: "Let me check the logs…", id: "a" },
        { tool: "read the log", status: "completed" },
        { tool: "build APK", status: "running" },
      ]),
    );
    expect(replyLiveLine(value)).toBe("Running: build APK");
    const between = projection(
      turn("running", [
        { said: "Let me check…", id: "a" },
        { tool: "ls", status: "completed" },
      ]),
    );
    expect(replyLiveLine(between)).toBe(WRITING_REPLY_LINE);
  });

  it("is null when no turn is live or the turn waits on the owner (its card says so)", () => {
    expect(replyLiveLine(projection(turn("completed", [{ said: "Done.", id: "a" }])))).toBeNull();
    expect(
      replyLiveLine(
        projection(turn("waiting", [{ said: "May I?", id: "a" }, { wait: "approval_request" }])),
      ),
    ).toBeNull();
  });

  it("shows a settled final_answer immediately during a live run and keeps it after later tools", () => {
    const live = projection(
      turn("running", [
        { tool: "tools/gates.sh", status: "running" },
        { said: "Started the release gate.", id: "a", phase: "final_answer" },
        { said: "Checking task status…", id: "b" },
        { named: "manage_task", status: "completed" },
        { said: "Here's where things stand right now.", id: "c", phase: "final_answer" },
        { said: "Still writing…", id: "d", phase: "final_answer", streaming: true },
      ]),
    );
    expect(shownIds(live)).toEqual(["a", "c"]);
    expect([...batchReplies(live).said]).toEqual(["b", "d"]);
    // Once a final_answer is already shown in the chat, the header shows the running background
    // step instead of repeating the bubble.
    const liveWithFinalOnly = projection(
      turn("running", [
        { tool: "tools/gates.sh", status: "running" },
        { said: "Here's where things stand right now.", id: "c", phase: "final_answer" },
      ]),
    );
    expect(replyLiveLine(liveWithFinalOnly)).toBe("Running: tools/gates.sh");

    const done = projection(
      turn("completed", [
        { tool: "tools/gates.sh", status: "completed" },
        { said: "Started the release gate.", id: "a", phase: "final_answer" },
        { said: "Checking task status…", id: "b" },
        { named: "manage_task", status: "completed" },
        { said: "Here's where things stand right now.", id: "c", phase: "final_answer" },
        { tool: "git push", status: "completed" },
        { said: "Released 0.5.11!", id: "e" },
      ]),
    );
    expect(shownIds(done)).toEqual(["a", "c", "e"]);
    expect([...batchReplies(done).said]).toEqual(["b"]);
  });
});
