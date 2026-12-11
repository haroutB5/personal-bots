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
import { resolveT3McpServerToolName } from "@t3tools/shared/t3McpToolPresentation";
import * as DateTime from "effect/DateTime";

/**
 * Replies in one go: a live turn's text stays out of the chat; at the end the answer (after
 * the last non-bookkeeping tool step) shows, in-between lines go to the steps view, text
 * since the last step before an owner wait shows with its card, failed turns show all.
 */

type ProjectedRow = OrchestrationV2ThreadProjection["visibleTurnItems"][number];

export interface BatchedReplies {
  /** Assistant messages kept out of the chat. */
  readonly hidden: ReadonlySet<string>;
  /** The hidden messages said between steps (or so far, while live): the steps view's lines. */
  readonly said: ReadonlySet<string>;
  /**
   * When a quiet live turn's text would show (epoch ms, on the `QuietClock`'s clock), so a
   * screen can look again then;
   * null when no turn is waiting to go quiet.
   */
  readonly revealAt: number | null;
}

export const NO_BATCHED_REPLIES: BatchedReplies = {
  hidden: new Set(),
  said: new Set(),
  revealAt: null,
};

/**
 * A turn still `running` with no step running, no text being written and nothing new for
 * this long has likely lost its provider: its text so far shows as if it had finished.
 */
export const QUIET_RUN_REVEAL_MS = 90_000;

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

/**
 * Our server's tools that show the owner nothing: one after the answer does not end it. Any
 * provider's spelling of our server counts (`mcp__t3-code__x`, `t3-code.x`, `t3-code_x`);
 * another server's tool of the same name (`mcp__linear__update_project`) does not.
 */
export const REPLY_BOOKKEEPING_TOOLS: ReadonlyArray<string> = [
  "update_work_record",
  "save_memory",
  "forget_memory",
  "update_project",
  "notify_user",
  "cast_vote",
];

/** The providers' own to-do lists (Claude's TodoWrite, Codex's update_plan), by bare name only. */
export const REPLY_BOOKKEEPING_BUILTINS: ReadonlyArray<string> = ["TodoWrite", "update_plan"];

const BOOKKEEPING_TOOLS: ReadonlySet<string> = new Set(REPLY_BOOKKEEPING_TOOLS);
const builtinName = (name: string): string => name.toLowerCase().replaceAll(/[\s_-]/gu, "");
const BOOKKEEPING_BUILTINS: ReadonlySet<string> = new Set(
  REPLY_BOOKKEEPING_BUILTINS.map(builtinName),
);

/** True for one of our server's bookkeeping tools, or a provider's own to-do list. */
export function isReplyBookkeepingTool(toolName: string | null | undefined): boolean {
  if (typeof toolName !== "string") return false;
  const trimmed = toolName.trim();
  if (BOOKKEEPING_BUILTINS.has(builtinName(trimmed))) return true;
  return resolveT3McpServerToolName(trimmed, BOOKKEEPING_TOOLS) !== null;
}

/** A tool step that ends the text before it; bookkeeping tools (a note, a memory) do not. */
function isAnswerBreak(item: OrchestrationV2TurnItem): boolean {
  if (!REPLY_TOOL_STEP_TYPES.includes(item.type)) return false;
  return !(item.type === "dynamic_tool" && isReplyBookkeepingTool(item.toolName));
}

interface RunMarks {
  /** The run's answer-ending tool steps and owner waits, by position. */
  readonly tools: ProjectedRow[];
  readonly waits: ProjectedRow[];
  /** A step of the run is pending or running, or a message row is still being written. */
  busy: boolean;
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

function isUnsettled(status: OrchestrationV2TurnItem["status"]): boolean {
  return status === "pending" || status === "running";
}

/** A step that ended before the wait came (by its last update), placed before it. */
function finishedBefore(tool: ProjectedRow, wait: ProjectedRow): boolean {
  return (
    tool.position < wait.position &&
    isSettledStatus(tool.item.status) &&
    DateTime.toEpochMillis(tool.item.updatedAt) <= itemMillis(wait.item)
  );
}

/**
 * The phone's own clock for the quiet-turn rule: both times are on one phone clock (the app
 * uses its monotonic one, `performance.now()`), never the server's, so a phone whose clock
 * runs fast or slow against the server's still waits the full quiet time. `revealAt` is on
 * the same clock.
 */
export interface QuietClock {
  readonly nowMs: number;
  /** When the chat last received an event (a new projection). */
  readonly lastEventAtMs: number;
}

/**
 * Which assistant messages the chat leaves out, and which of those are in-between lines.
 * `clock` dates the quiet-turn rule; without it a live turn's text stays hidden.
 */
export function batchReplies(
  projection: OrchestrationV2ThreadProjection,
  clock?: QuietClock,
): BatchedReplies {
  const runs = new Map<string, OrchestrationV2Run>();
  for (const run of projection.runs) runs.set(run.id, run);
  const places = new Map<string, MessagePlace>();
  const marks = new Map<string, RunMarks>();
  const markOf = (runId: string): RunMarks => {
    let mark = marks.get(runId);
    if (mark === undefined) {
      mark = { tools: [], waits: [], busy: false };
      marks.set(runId, mark);
    }
    return mark;
  };
  for (const row of projection.visibleTurnItems) {
    const item = row.item;
    if (item.type === "assistant_message") {
      places.set(item.messageId, {
        position: row.position,
        finalAnswer: item.phase === "final_answer",
      });
    }
    if (item.runId === null) continue;
    const mark = markOf(item.runId);
    if (isUnsettled(item.status) || (item.type === "assistant_message" && item.streaming)) {
      mark.busy = true;
    }
    if (isAnswerBreak(item)) mark.tools.push(row);
    if (REPLY_OWNER_WAIT_TYPES.includes(item.type)) mark.waits.push(row);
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

  let revealAt: number | null = null;
  for (const [runId, messages] of byRun) {
    const run = runs.get(runId)!;
    const mark = marks.get(runId) ?? { tools: [], waits: [], busy: false };
    const byPosition = (a: ProjectedRow, b: ProjectedRow) => a.position - b.position;
    const tools = mark.tools.toSorted(byPosition);
    // Text said since the last step that finished before a question or approval shows with
    // that card; earlier chatter stays in the steps view. The step an approval is for (its
    // command) is still open when the card comes, so the text before it stays with the card.
    const windows = mark.waits.map((wait) => ({
      wait,
      after: tools.findLast((tool) => finishedBefore(tool, wait)) ?? null,
    }));
    const withCard = (message: OrchestrationV2ConversationMessage): boolean => {
      const place = places.get(message.id);
      return windows.some(
        ({ wait, after }) =>
          isBefore(message, place, wait) && (after === null || !isBefore(message, place, after)),
      );
    };
    // A settled `final_answer` (such as an Antigravity reply delivered while a background
    // command keeps the prompt open) shows at once and stays visible even if later tools run.
    const deliveredAnswer = (message: OrchestrationV2ConversationMessage): boolean =>
      !message.streaming && places.get(message.id)?.finalAnswer === true;
    const pending = messages.filter((message) => !withCard(message));
    if (pending.length === 0) continue;
    if (isLive(run.status)) {
      // Quiet is timed on the phone's clock from the chat's last event, never against the
      // server's times: a phone running fast would show the text early.
      const canGoQuiet =
        run.status === "running" && !mark.busy && !messages.some((message) => message.streaming);
      const quiet =
        canGoQuiet &&
        clock !== undefined &&
        clock.nowMs - clock.lastEventAtMs >= QUIET_RUN_REVEAL_MS;
      if (!quiet) {
        if (canGoQuiet && clock !== undefined) {
          const at = clock.lastEventAtMs + QUIET_RUN_REVEAL_MS;
          revealAt = revealAt === null ? at : Math.min(revealAt, at);
        }
        for (const message of pending) {
          if (deliveredAnswer(message)) continue;
          hidden.add(message.id);
          said.add(message.id);
        }
        continue;
      }
    }
    const lastTool = tools.at(-1) ?? null;
    let answer =
      lastTool === null
        ? pending
        : pending.filter((message) => !isBefore(message, places.get(message.id), lastTool));
    // Codex marks its answer; anything else after the last step was commentary.
    const marked = answer.filter((message) => places.get(message.id)?.finalAnswer === true);
    if (marked.length > 0) answer = marked;
    // Nothing after the last step (a bot that answers, then runs one more tool): its last
    // message, unless that one already shows with a card.
    const newest = messages.at(-1)!;
    if (answer.length === 0 && pending.includes(newest)) answer = [newest];
    const shown = new Set(answer.map((message) => message.id));
    for (const message of pending) {
      if (deliveredAnswer(message)) shown.add(message.id);
    }
    for (const message of pending) {
      if (shown.has(message.id)) continue;
      hidden.add(message.id);
      said.add(message.id);
    }
  }
  return hidden.size === 0 ? NO_BATCHED_REPLIES : { hidden, said, revealAt };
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
  let hasAssistantRows = false;
  let step: ProjectedRow | undefined;
  const rows = projection.visibleTurnItems.filter((row) => row.item.runId === run.id);
  for (const row of rows) {
    const item = row.item;
    if (item.type === "assistant_message") {
      hasAssistantRows = true;
      // A `final_answer` is already shown in the chat; only hidden commentary takes the live line.
      if (item.status !== "completed" || item.streaming || item.phase === "final_answer") continue;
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
  } else if (!hasAssistantRows) {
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
