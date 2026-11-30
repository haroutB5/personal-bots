import {
  NodeId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { placeToolApprovalCards, type ConversationItem } from "./conversationModel.ts";
import {
  deriveToolApprovalCards,
  TOOL_APPROVAL_DETAIL_MAX_CHARS,
  TOOL_APPROVAL_PREVIEW_CHARS,
  toolApprovalCutLine,
  toolApprovalLabel,
  toolApprovalPreview,
} from "./toolApprovalCards.ts";

const threadId = ThreadId.make("thread-1");
const askedAt = DateTime.makeUnsafe("2026-11-22T19:11:20.980Z");

const approvalItem = (
  requestId: string,
  prompt: string,
  reason?: string,
): OrchestrationV2TurnItem =>
  ({
    threadId,
    runId: RunId.make("run-1"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    title: null,
    startedAt: askedAt,
    completedAt: null,
    updatedAt: askedAt,
    id: TurnItemId.make(`item-${requestId}`),
    ordinal: 1,
    status: "waiting",
    type: "approval_request",
    requestId: RuntimeRequestId.make(requestId),
    requestKind: "command",
    prompt,
    ...(reason === undefined ? {} : { reason }),
    fullAccessOverride: "provider_check",
  }) as OrchestrationV2TurnItem;

const request = (
  id: string,
  status: OrchestrationV2RuntimeRequest["status"] = "pending",
): OrchestrationV2RuntimeRequest =>
  ({
    id: RuntimeRequestId.make(id),
    nodeId: NodeId.make(`node-${id}`),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "command",
    status,
    responseCapability: {
      type: "live",
      providerSessionId: ProviderSessionId.make("session-1"),
      supportsFeedback: true,
    },
    createdAt: askedAt,
    resolvedAt: status === "pending" ? null : askedAt,
  }) as OrchestrationV2RuntimeRequest;

describe("deriveToolApprovalCards", () => {
  it("shows a pending command approval with its command and reason", () => {
    const cards = deriveToolApprovalCards({
      runtimeRequests: [request("r1")],
      turnItems: [approvalItem("r1", "pgrep -a 'qemu-system|netsimd'; echo exit=$?", "Unsure")],
    });
    expect(cards).toEqual([
      {
        requestId: "r1",
        createdAt: "2026-11-22T19:11:20.980Z",
        requestKind: "command",
        detail: "pgrep -a 'qemu-system|netsimd'; echo exit=$?",
        reason: "Unsure",
        detailCutChars: 0,
        appName: null,
        answerable: true,
        supportsFeedback: true,
      },
    ]);
    expect(toolApprovalLabel(cards[0]!)).toBe("Run a command");
  });

  it("hides a credential in the command it asks about (1.67.73)", () => {
    const cards = deriveToolApprovalCards({
      runtimeRequests: [request("r1")],
      turnItems: [approvalItem("r1", "curl -u admin:adm1npw https://x.example", "Unsure")],
    });
    expect(cards[0]?.detail).toBe("curl -u [hidden] https://x.example");
  });

  it("shows a long path word for word, and still hides a token (1.67.73 review)", () => {
    const path = "cd /home/harout/Claude/AI/_wt/hbots-slot-1/apps/hbots-mobile && ls";
    const diff = "git diff -- packages/contracts/src/personalProgressNote.ts";
    const token = ["Zm9v", "YmFyYmF6cXV4", "Y29ycmVjdGhvcnNlYmF0dGVyeXN0YXBsZQ"].join("");
    const cards = deriveToolApprovalCards({
      runtimeRequests: [request("r1"), request("r2")],
      turnItems: [
        approvalItem("r1", path, "Unsure"),
        approvalItem("r2", `${diff} && mysql -phunter2 -e 'x' && echo ${token}`, "Unsure"),
      ],
    });
    expect(cards.map((card) => card.detail)).toEqual([
      path,
      `${diff} && mysql -p[hidden] -e 'x' && echo [hidden]`,
    ]);
  });

  // Review of 5d5189a49a8a (item 4): a command past 20,000 characters was cut with no word of
  // it, so the owner approved a command they could not read to its end.
  it("keeps the whole masked command, a long one too", () => {
    const body = Array.from({ length: 1_500 }, (_, index) => `echo step-${String(index)};`).join(
      " ",
    );
    const command = `${body} curl -u admin:adm1npw https://x.example`;
    expect(command.length).toBeGreaterThan(20_000);
    const [card] = deriveToolApprovalCards({
      runtimeRequests: [request("r1")],
      turnItems: [approvalItem("r1", command, "Unsure")],
    });
    expect(card?.detail).toBe(`${body} curl -u [hidden] https://x.example`);
    expect(card?.detailCutChars).toBe(0);
    expect(toolApprovalCutLine(card!)).toBeNull();
    expect(toolApprovalPreview(card!.detail!, true).text).toBe(card?.detail);
  });

  it("says how much of a command too long to read it leaves out", () => {
    const extra = 51_234;
    const command =
      `${"ls -la /tmp && ".repeat(Math.ceil((TOOL_APPROVAL_DETAIL_MAX_CHARS + extra) / 15))}`.slice(
        0,
        TOOL_APPROVAL_DETAIL_MAX_CHARS + extra,
      );
    const [card] = deriveToolApprovalCards({
      runtimeRequests: [request("r1")],
      turnItems: [approvalItem("r1", command.trim(), "Unsure")],
    });
    // Everything past what the card shows (the word the cut lands in too), not only the part
    // past the limit.
    const shown = card!.detail!.slice(0, -1);
    expect(command.trim().startsWith(shown)).toBe(true);
    const cut = command.trim().length - shown.length;
    expect(cut).toBeGreaterThan(extra);
    expect(card?.detailCutChars).toBe(cut);
    expect(card!.detail!.length).toBeLessThanOrEqual(TOOL_APPROVAL_DETAIL_MAX_CHARS);
    expect(card!.detail!.endsWith("…")).toBe(true);
    expect(toolApprovalCutLine(card!)).toBe(
      `Command cut: ${cut.toLocaleString("en-US")} more characters not shown`,
    );
  });

  // Review of 96f7c6884cd0 (item 3): the count was the length past 200,000, so a command cut
  // back to before an open quote (`echo hi &&…`, 200,415 characters) claimed 415.
  it("counts what the card actually leaves out", () => {
    const card = (command: string) =>
      deriveToolApprovalCards({
        runtimeRequests: [request("r1")],
        turnItems: [approvalItem("r1", command, "Unsure")],
      })[0]!;
    const open = `echo hi && XY="${"a b ".repeat(50_100)}`;
    expect(open.length).toBe(200_415);
    // 1.67.74: the quote, closed, hides the whole assignment, so its marker shows; the run
    // it stands for counts as left off.
    expect(card(open).detail).toBe("echo hi && [hidden]…");
    // The card reads the command trimmed: its last space is not part of it.
    expect(card(open).detailCutChars).toBe(200_414 - "echo hi && ".length);
    // A hidden run counts as long as it was: the card shows `[hidden]` for 31 characters.
    const token = `GH_TOKEN=${"Zq9XkW3pLm".repeat(2)}x`;
    const hidden = `${token} ${"word ".repeat(41_000)}`.trim();
    const shown = card(hidden).detail!.slice(0, -1);
    expect(shown.startsWith("[hidden] word")).toBe(true);
    expect(card(hidden).detailCutChars).toBe(
      hidden.length - (shown.length - "[hidden]".length + token.length),
    );
  });

  it("drops the card once the request resolves in any way", () => {
    for (const status of ["resolved", "cancelled", "expired"] as const) {
      expect(
        deriveToolApprovalCards({
          runtimeRequests: [request("r1", status as never)],
          turnItems: [approvalItem("r1", "ls")],
        }),
      ).toEqual([]);
    }
  });

  it("ignores questions, which have their own card", () => {
    const question = { ...request("q1"), kind: "user_input" } as OrchestrationV2RuntimeRequest;
    expect(deriveToolApprovalCards({ runtimeRequests: [question], turnItems: [] })).toEqual([]);
    expect(deriveToolApprovalCards(null)).toEqual([]);
  });
});

describe("toolApprovalPreview", () => {
  it("truncates long commands until expanded", () => {
    const long = "x".repeat(TOOL_APPROVAL_PREVIEW_CHARS + 50);
    expect(toolApprovalPreview(long, false).truncated).toBe(true);
    expect(toolApprovalPreview(long, false).text.endsWith("…")).toBe(true);
    expect(toolApprovalPreview(long, true)).toEqual({ text: long, truncated: false });
    expect(toolApprovalPreview("ls", false)).toEqual({ text: "ls", truncated: false });
  });
});

describe("placeToolApprovalCards", () => {
  it("puts pending approvals at the end of the chat", () => {
    const items: ConversationItem[] = [
      { kind: "divider", id: "d1", at: new Date("2026-11-22T20:00:00.000Z") },
    ];
    const cards = deriveToolApprovalCards({
      runtimeRequests: [request("r1")],
      turnItems: [approvalItem("r1", "ls")],
    });
    const placed = placeToolApprovalCards(items, cards);
    expect(placed.map((item) => item.id)).toEqual(["d1", "tool-approval:r1"]);
  });
});
