import {
  LIVE_STATUS_STEP_TYPES,
  REPLY_OWNER_WAIT_TYPES,
  REPLY_TOOL_STEP_TYPES,
  liveReplyLine,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/**
 * Replies in one go (the phone's default): a live turn's text stays out of the chat; at
 * the end the answer (text after the last tool step) shows and in-between lines move to
 * the steps view. Text before an owner wait shows with its card; failed turns show all.
 */

type ProjectedRow = OrchestrationV2ThreadProjection["visibleTurnItems"][number];

export interface BatchedReplies {
  /** Assistant messages kept out of the chat. */
  readonly hidden: ReadonlySet<string>;
  /** The hidden messages said between steps (or so far, while live): the steps view's lines. */
  readonly said: ReadonlySet<string>;
}

export const NO_BATCHED_REPLIES: BatchedReplies = { hidden: new Set(), said: new Set() };

function isLive(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "preparing" ||
    status === "queued" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting"
  );
}

/** A failed, interrupted, cancelled or rolled-back turn shows whatever it said. */
function showsEverything(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled" ||
    status === "rolled_back"
  );
}

function itemMillis(item: OrchestrationV2TurnItem): number {
  return DateTime.toEpochMillis(item.startedAt ?? item.updatedAt);
}

interface RunMarks {
  /** The newest tool step and owner wait of the run, by position. */
  lastTool: ProjectedRow | null;
  lastWait: ProjectedRow | null;
}

interface MessagePlace {
  readonly position: number | null;
  readonly finalAnswer: boolean;
}

/**
 * Said before a step or wait: by position, or by time. A line's row is placed when its text is
 * flushed, so a line written just before an approval can sit after the approval's row (QA 1.67.73:
 * the line started 4 ms earlier and showed only after Approve).
 */
function isBefore(
  message: OrchestrationV2ConversationMessage,
  place: MessagePlace | undefined,
  row: ProjectedRow,
): boolean {
  const written = DateTime.toEpochMillis(message.createdAt);
  if (place?.position == null) return written < itemMillis(row.item);
  if (place.position < row.position) return true;
  // Only the step's start: a long step's last update comes after the answer.
  const started = row.item.startedAt;
  return started != null && written <= DateTime.toEpochMillis(started);
}

/** Which assistant messages the chat leaves out, and which of those are in-between lines. */
export function batchReplies(projection: OrchestrationV2ThreadProjection): BatchedReplies {
  const runs = new Map<string, OrchestrationV2Run>();
  for (const run of projection.runs) runs.set(run.id, run);
  const places = new Map<string, MessagePlace>();
  const marks = new Map<string, RunMarks>();
  for (const row of projection.visibleTurnItems) {
    const item = row.item;
    if (item.type === "assistant_message") {
      places.set(item.messageId, {
        position: row.position,
        finalAnswer: item.phase === "final_answer",
      });
    }
    if (item.runId === null) continue;
    const isTool = REPLY_TOOL_STEP_TYPES.includes(item.type);
    const isWait = REPLY_OWNER_WAIT_TYPES.includes(item.type);
    if (!isTool && !isWait) continue;
    let mark = marks.get(item.runId);
    if (mark === undefined) {
      mark = { lastTool: null, lastWait: null };
      marks.set(item.runId, mark);
    }
    if (isTool && (mark.lastTool === null || row.position > mark.lastTool.position)) {
      mark.lastTool = row;
    }
    if (isWait && (mark.lastWait === null || row.position > mark.lastWait.position)) {
      mark.lastWait = row;
    }
  }

  const byRun = new Map<string, OrchestrationV2ConversationMessage[]>();
  const hidden = new Set<string>();
  const said = new Set<string>();
  for (const message of projection.messages) {
    if (message.role !== "assistant") continue;
    const run = message.runId === null ? undefined : runs.get(message.runId);
    if (run === undefined) {
      // No turn around it (a group's mirrored reply, a notice) or its turn paged out:
      // it shows once written.
      if (message.streaming) hidden.add(message.id);
      continue;
    }
    if (showsEverything(run.status)) continue;
    const list = byRun.get(run.id);
    if (list === undefined) byRun.set(run.id, [message]);
    else list.push(message);
  }

  for (const [runId, messages] of byRun) {
    const run = runs.get(runId)!;
    const mark = marks.get(runId) ?? { lastTool: null, lastWait: null };
    // Text before the newest question or approval shows with its card.
    const lastWait = mark.lastWait;
    const pending =
      lastWait === null
        ? messages
        : messages.filter((message) => !isBefore(message, places.get(message.id), lastWait));
    if (pending.length === 0) continue;
    if (isLive(run.status)) {
      for (const message of pending) {
        hidden.add(message.id);
        said.add(message.id);
      }
      continue;
    }
    const lastTool = mark.lastTool;
    let answer =
      lastTool === null
        ? pending
        : pending.filter((message) => !isBefore(message, places.get(message.id), lastTool));
    // Codex marks its answer; anything else after the last step was commentary.
    const marked = answer.filter((message) => places.get(message.id)?.finalAnswer === true);
    if (marked.length > 0) answer = marked;
    // Nothing after the last step (a bot that answers, then saves a note): the last message.
    if (answer.length === 0) answer = [pending.at(-1)!];
    const shown = new Set(answer.map((message) => message.id));
    for (const message of pending) {
      if (shown.has(message.id)) continue;
      hidden.add(message.id);
      said.add(message.id);
    }
  }
  return hidden.size === 0 ? NO_BATCHED_REPLIES : { hidden, said };
}

/** The messages the chat shows: every message but the hidden ones. */
export function shownMessages<M extends { readonly id: string }>(
  messages: ReadonlyArray<M>,
  batched: BatchedReplies,
): ReadonlyArray<M> {
  return batched.hidden.size === 0
    ? messages
    : messages.filter((message) => !batched.hidden.has(message.id));
}

function isSettledStatus(status: OrchestrationV2TurnItem["status"]): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function runHasStarted(run: OrchestrationV2Run): boolean {
  if (run.status === "queued" || run.status === "preparing") return false;
  return run.startedAt !== null || run.status === "running" || run.status === "waiting";
}

/**
 * The chat header's live line while replies arrive in one go: the bot's in-between line
 * until a tool after it finishes, else the step it is in, else "Writing reply…". The same
 * rule as the Tasks row (`liveReplyLine`). Null when no turn is live or it waits on the owner
 * (the card says so).
 */
export function replyLiveLine(projection: OrchestrationV2ThreadProjection): string | null {
  const run = projection.runs.findLast(runHasStarted);
  if (run === undefined || !isLive(run.status) || run.status === "waiting") return null;
  const texts = new Map<string, string>();
  for (const message of projection.messages) {
    if (message.runId === run.id && message.role === "assistant")
      texts.set(message.id, message.text);
  }
  let saidRow: ProjectedRow | undefined;
  let step: ProjectedRow | undefined;
  const rows = projection.visibleTurnItems.filter((row) => row.item.runId === run.id);
  for (const row of rows) {
    const item = row.item;
    if (item.type === "assistant_message") {
      if (item.status !== "completed" || item.streaming) continue;
      if (saidRow === undefined || row.position > saidRow.position) saidRow = row;
      continue;
    }
    if (!LIVE_STATUS_STEP_TYPES.includes(item.type)) continue;
    if (item.status !== "pending" && item.status !== "running" && item.status !== "waiting") {
      continue;
    }
    if (item.type === "command_execution" && item.monitor === true) continue;
    if (step === undefined || row.position > step.position) step = row;
  }
  let text: string | null = null;
  if (saidRow !== undefined && saidRow.item.type === "assistant_message") {
    const own = saidRow.item.text;
    text = own.trim().length > 0 ? own : (texts.get(saidRow.item.messageId) ?? null);
  } else {
    // A server that sends no assistant rows: the newest finished message of the run.
    const finished = projection.messages.findLast(
      (message) => message.runId === run.id && message.role === "assistant" && !message.streaming,
    );
    text = finished?.text ?? null;
  }
  const after = saidRow?.position ?? -1;
  const toolSettledAfterText =
    text !== null &&
    rows.some(
      (row) =>
        row.position > after &&
        REPLY_TOOL_STEP_TYPES.includes(row.item.type) &&
        isSettledStatus(row.item.status),
    );
  const stepItem = step?.item;
  return liveReplyLine({
    text,
    toolSettledAfterText,
    step:
      stepItem === undefined
        ? null
        : {
            type: stepItem.type,
            title: stepItem.title,
            description: stepItem.type === "command_execution" ? stepItem.description : null,
            toolName: stepItem.type === "dynamic_tool" ? stepItem.toolName : null,
          },
  });
}
