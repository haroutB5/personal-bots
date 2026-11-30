import {
  LIVE_STATUS_STEP_TYPES,
  liveStatusLine,
  liveStatusText,
  MASK_INPUT_MAX_CHARS,
  maskCommandText,
  maskWithin,
  orchestrationV2RunWorkStartedAt,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type RunId,
  type TurnItemId,
} from "@t3tools/contracts";
import {
  commandDisplayText,
  withVisibleControlCharacters,
} from "@t3tools/client-runtime/work-log/command-label";
import {
  liveThoughtLine,
  summarizeToolGroup,
  toolGroupSummaryKind,
  type ToolGroupSummaryKind,
  type WorkLogPresentationEntry,
  type WorkLogToolLifecycleStatus,
} from "@t3tools/client-runtime/work-log/presentation";
import * as DateTime from "effect/DateTime";

export type WorkStepStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

/**
 * One line of a run's work log. The union keeps a thought from carrying a
 * command label and a file row from carrying a tool name.
 */
export type WorkStep =
  | {
      readonly kind: "thinking";
      readonly id: TurnItemId;
      readonly line: string;
      readonly status: WorkStepStatus;
    }
  | {
      readonly kind: "command";
      readonly id: TurnItemId;
      readonly label: string;
      readonly status: WorkStepStatus;
    }
  | {
      readonly kind: "tool";
      readonly id: TurnItemId;
      readonly label: string;
      readonly status: WorkStepStatus;
    }
  | {
      readonly kind: "file";
      readonly id: TurnItemId;
      readonly label: string;
      readonly status: WorkStepStatus;
    }
  | {
      /** A line the bot said between steps, kept out of the chat (replies in one go). */
      readonly kind: "said";
      readonly id: TurnItemId;
      readonly line: string;
      readonly status: WorkStepStatus;
    };

export interface RunWorkSummary {
  readonly count: number;
  readonly kind: ToolGroupSummaryKind;
  readonly hasFailure: boolean;
}

/**
 * A run's work as one state machine. The phase comes from the run, so no
 * second boolean can disagree with it.
 */
export type RunWork =
  | { readonly phase: "idle" }
  | {
      readonly phase: "working";
      readonly runId: RunId;
      readonly startedAt: string;
      readonly current: WorkStep | null;
      readonly steps: ReadonlyArray<WorkStep>;
      readonly waitingOnBackground: boolean;
    }
  | {
      readonly phase: "settled";
      readonly runId: RunId;
      readonly durationMs: number;
      readonly steps: ReadonlyArray<WorkStep>;
      /** Steps the server collapsed on the wire, absent from `steps`. */
      readonly deferredCount: number;
      readonly summary: RunWorkSummary;
    };

export const IDLE_RUN_WORK: RunWork = { phase: "idle" };

const NO_SAID: ReadonlySet<string> = new Set();

function isTerminalRun(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled" ||
    status === "rolled_back"
  );
}

/** A queued or preparing run has not begun, so its row waits for the real start. */
function runHasStarted(run: OrchestrationV2Run): boolean {
  if (run.status === "queued" || run.status === "preparing") return false;
  return (
    run.startedAt !== null ||
    run.status === "running" ||
    run.status === "waiting" ||
    isTerminalRun(run.status)
  );
}

function stepStatus(status: OrchestrationV2TurnItem["status"]): WorkStepStatus {
  switch (status) {
    case "idle":
    case "pending":
      return "pending";
    case "running":
    case "waiting":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "cancelled";
  }
}

function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return slash === -1 ? trimmed : trimmed.slice(slash + 1);
}

/**
 * A bot usually starts commands with `cd <dir> &&`. The directory is not what
 * the reader wants, so the label begins at the command itself. With
 * `keepShellWrapper`, a `bash -lc '…'` stays as it is: a cut command's wrapper
 * cannot be known to close, so it is kept however the cut ends.
 */
export function commandStepLabel(
  input: string,
  options: { readonly keepShellWrapper?: boolean } = {},
): string {
  let label = (
    options.keepShellWrapper === true
      ? withVisibleControlCharacters(input)
      : commandDisplayText(input)
  ).trim();
  if (isPlaceholderLine(label) || isEmptyToolCall(label)) return "";
  for (;;) {
    const match = /^cd\s+(?:"[^"]*"|'[^']*'|[^;&\n]+?)\s*(?:&&|;)\s*/u.exec(label);
    if (match === null) return label;
    const next = label.slice(match[0].length).trim();
    if (next === "") return label;
    label = next;
  }
}

/**
 * A command that has just started can carry an empty input before the real
 * one arrives: blank, `{}` or `[]`. That is no line to show, so the row falls
 * back to the previous step, or "Starting…" when there is none.
 */
function isPlaceholderLine(text: string): boolean {
  return /^(?:\{\s*\}|\[\s*\])?$/u.test(text.trim());
}

/**
 * A tool called without arguments reaches the row as `Name: {}`, the server's
 * stand-in for a command. No command text is behind it, so it is a placeholder.
 */
function isEmptyToolCall(text: string): boolean {
  return /^[\w.-]+:\s*(?:\{\s*\}|\[\s*\])$/u.test(text.trim());
}

/** `mcp__t3-code__update_work_record` or `t3-code.html_render` reads as "update work record" / "html render". */
export function humanizeToolName(name: string): string {
  const trimmed = name.trim();
  const withoutServer = trimmed.startsWith("mcp__")
    ? trimmed.split("__").slice(2).join("__")
    : /^[a-z0-9_-]+\.[a-z0-9_]+$/iu.test(trimmed)
      ? trimmed.slice(trimmed.indexOf(".") + 1)
      : trimmed;
  return (withoutServer || trimmed).replace(/_+/gu, " ").trim();
}

const GENERIC_STEP_LABELS: Partial<Record<OrchestrationV2TurnItem["type"], string>> = {
  subagent: "Subagent",
  web_search: "Web search",
  file_search: "File search",
};

/**
 * Rows with their own card. They are not work, so they never count as steps.
 */
const NON_STEP_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "notification",
  "checkpoint",
  "user_message",
  "assistant_message",
  "proposed_plan",
  "todo_list",
  "approval_request",
  "run_interrupt_request",
  "run_interrupt_result",
  "system_notice",
  "handoff",
]);

function typeLabel(type: string): string {
  const words = type.replace(/_+/gu, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A work row is one line: more than this of a step's text is never shown or read. */
export const WORK_ROW_MAX_CHARS = 4_000;

/** A thought's row: its first sentence or title, masked, then cut. Only its start is read. */
export function thoughtRowLine(text: string): string {
  return maskWithin(text, MASK_INPUT_MAX_CHARS, (part) =>
    maskCommandText(liveThoughtLine(part), { max: WORK_ROW_MAX_CHARS }),
  );
}

/**
 * A command's row, word for word but never a credential: `GH_TOKEN=[hidden] gh pr list`.
 * Masked, then cut (`maskWithin`). A cut command keeps its shell wrapper (`bash -lc '…`):
 * a closing quote `maskWithin` tries would take it off in one try only, leaving just "…".
 */
export function commandRowLabel(input: string): string {
  const keepShellWrapper = input.length > MASK_INPUT_MAX_CHARS;
  return maskWithin(input, MASK_INPUT_MAX_CHARS, (part) =>
    maskCommandText(commandStepLabel(part, { keepShellWrapper }), { max: WORK_ROW_MAX_CHARS }),
  );
}

function stepForItem(item: OrchestrationV2TurnItem): WorkStep | null {
  switch (item.type) {
    case "reasoning": {
      // A thought accumulates for the whole turn: only its start is read.
      const line = thoughtRowLine(item.text);
      return isPlaceholderLine(line)
        ? null
        : { kind: "thinking", id: item.id, line, status: stepStatus(item.status) };
    }
    case "command_execution": {
      const label = commandRowLabel(item.input);
      return isPlaceholderLine(label)
        ? null
        : { kind: "command", id: item.id, label, status: stepStatus(item.status) };
    }
    case "dynamic_tool": {
      const named = humanizeToolName(item.toolName ?? item.title ?? "Tool");
      const label = isPlaceholderLine(named) ? "Tool" : named;
      return { kind: "tool", id: item.id, label, status: stepStatus(item.status) };
    }
    case "file_change": {
      const label = basename(item.fileName);
      return isPlaceholderLine(label)
        ? null
        : { kind: "file", id: item.id, label, status: stepStatus(item.status) };
    }
    case "subagent": {
      const title = maskCommandText(item.title?.trim() ?? "", { max: WORK_ROW_MAX_CHARS });
      return {
        kind: "tool",
        id: item.id,
        label: title.length > 0 && !isPlaceholderLine(title) ? title : "Subagent",
        status: stepStatus(item.status),
      };
    }
    default: {
      if (NON_STEP_ITEM_TYPES.has(item.type)) return null;
      return {
        kind: "tool",
        id: item.id,
        label: GENERIC_STEP_LABELS[item.type] ?? typeLabel(item.type),
        status: stepStatus(item.status),
      };
    }
  }
}

function settleStep(step: WorkStep, runStatus: OrchestrationV2Run["status"]): WorkStep {
  if (
    (runStatus === "interrupted" || runStatus === "cancelled" || runStatus === "rolled_back") &&
    (step.status === "pending" || step.status === "running")
  ) {
    return { ...step, status: "cancelled" };
  }
  return step;
}

export function workStepLabel(step: WorkStep): string {
  return step.kind === "thinking" || step.kind === "said" ? step.line : step.label;
}

/** The most a said line keeps: the steps view shows it whole, up to this. */
export const SAID_STEP_MAX_CHARS = 4_000;

/** A said line as the steps view shows it: each line plain and redacted, links to hosts. */
export function saidStepText(text: string): string {
  const lines: string[] = [];
  let used = 0;
  for (const raw of text.split(/\r?\n/u)) {
    const line = liveStatusText(raw, SAID_STEP_MAX_CHARS);
    if (line === null) continue;
    lines.push(line);
    used += line.length + 1;
    if (used >= SAID_STEP_MAX_CHARS) break;
  }
  const joined = lines.join("\n");
  return joined.length <= SAID_STEP_MAX_CHARS
    ? joined
    : `${joined.slice(0, SAID_STEP_MAX_CHARS - 1).trimEnd()}…`;
}

function lifecycleStatus(status: WorkStepStatus): WorkLogToolLifecycleStatus {
  switch (status) {
    case "pending":
    case "running":
      return "inProgress";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "stopped";
  }
}

function summaryEntry(
  step: WorkStep,
  itemType: OrchestrationV2TurnItem["type"],
): WorkLogPresentationEntry {
  return {
    id: step.id,
    createdAt: "",
    label: workStepLabel(step),
    tone: step.kind === "thinking" ? "thinking" : "tool",
    itemType,
    toolLifecycleStatus: lifecycleStatus(step.status),
  };
}

function durationMs(
  run: OrchestrationV2Run,
  lastItem: OrchestrationV2TurnItem | undefined,
): number {
  const start = DateTime.toEpochMillis(orchestrationV2RunWorkStartedAt(run));
  const end = run.completedAt ?? lastItem?.completedAt ?? orchestrationV2RunWorkStartedAt(run);
  return Math.max(0, DateTime.toEpochMillis(end) - start);
}

interface RunSteps {
  readonly steps: ReadonlyArray<WorkStep>;
  readonly itemTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]>;
  readonly deferredCount: number;
}

function saidStep(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>,
  texts: ReadonlyMap<string, string>,
): WorkStep | null {
  const text = item.text.trim().length > 0 ? item.text : (texts.get(item.messageId) ?? "");
  const line = saidStepText(text);
  return line.length === 0
    ? null
    : { kind: "said", id: item.id, line, status: stepStatus(item.status) };
}

function runSteps(
  rows: ReadonlyArray<OrchestrationV2ThreadProjection["visibleTurnItems"][number]>,
  runStatus: OrchestrationV2Run["status"],
  said: ReadonlySet<string>,
  texts: ReadonlyMap<string, string>,
): RunSteps {
  const steps: WorkStep[] = [];
  const itemTypes: OrchestrationV2TurnItem["type"][] = [];
  let deferredCount = 0;
  for (const row of rows) {
    const item = row.item;
    const step =
      item.type === "assistant_message" && said.has(item.messageId)
        ? saidStep(item, texts)
        : stepForItem(item);
    // The wire count includes the anchor, so omitted rows number one fewer.
    // Subtract the empty reasoning the server reports; an older server
    // omits the field and every omitted row counts.
    const deferred = item.deferredWork;
    if (deferred !== undefined) {
      deferredCount += Math.max(0, deferred.itemCount - 1 - (deferred.emptyItemCount ?? 0));
    }
    if (step === null) continue;
    steps.push(settleStep(step, runStatus));
    itemTypes.push(item.type);
  }
  return { steps, itemTypes, deferredCount };
}

/**
 * Live thinking and steps for the thread's latest started run. A queued run
 * does not replace the previous run's row until it begins. Reads turn items
 * directly so the v1 chat adapter and its tool-step setting stay untouched.
 */
export function runWork(
  projection: OrchestrationV2ThreadProjection,
  options?: {
    /** Assistant messages said between steps and kept out of the chat: shown as steps. */
    readonly said?: ReadonlySet<string>;
  },
): RunWork {
  const run = projection.runs.findLast(runHasStarted);
  if (run === undefined) return IDLE_RUN_WORK;

  const rows = projection.visibleTurnItems
    .filter((row) => row.item.runId === run.id)
    .toSorted((left, right) => left.position - right.position);
  const said = options?.said ?? NO_SAID;
  const texts = new Map<string, string>();
  if (said.size > 0) {
    for (const message of projection.messages) {
      if (said.has(message.id)) texts.set(message.id, message.text);
    }
  }
  const { steps, itemTypes, deferredCount } = runSteps(rows, run.status, said, texts);

  if (!isTerminalRun(run.status)) {
    const current = steps.findLast((step) => step.status === "running") ?? steps.at(-1) ?? null;
    return {
      phase: "working",
      runId: run.id,
      startedAt: DateTime.formatIso(orchestrationV2RunWorkStartedAt(run)),
      current,
      steps,
      waitingOnBackground: run.status === "waiting",
    };
  }

  // A said line is not work: it does not count as a step.
  const entries = steps.flatMap((step, index) =>
    step.kind === "said" ? [] : [summaryEntry(step, itemTypes[index]!)],
  );
  const summary = summarizeToolGroup(entries);
  return {
    phase: "settled",
    runId: run.id,
    durationMs: durationMs(run, rows.at(-1)?.item),
    steps,
    deferredCount,
    summary: {
      count: entries.length + deferredCount,
      kind: toolGroupSummaryKind(entries),
      hasFailure: summary.hasFailure || run.status === "failed",
    },
  };
}

/**
 * The chat header's live line ("Running: build APK"): the live run's newest unfinished
 * step, worded by the server's `liveStatusLine` so header and Tasks row agree. Read from
 * the projection already held (no request); null between steps and for monitors.
 */
export function runLiveStatus(projection: OrchestrationV2ThreadProjection): string | null {
  const run = projection.runs.findLast(runHasStarted);
  if (run === undefined || isTerminalRun(run.status) || run.status === "waiting") return null;
  let newest: OrchestrationV2ThreadProjection["visibleTurnItems"][number] | undefined;
  for (const row of projection.visibleTurnItems) {
    const item = row.item;
    if (item.runId !== run.id || !LIVE_STATUS_STEP_TYPES.includes(item.type)) continue;
    if (item.status !== "pending" && item.status !== "running" && item.status !== "waiting") {
      continue;
    }
    if (item.type === "command_execution" && item.monitor === true) continue;
    if (newest === undefined || row.position > newest.position) newest = row;
  }
  if (newest === undefined) return null;
  const item = newest.item;
  return liveStatusLine({
    type: item.type,
    title: item.title,
    description: item.type === "command_execution" ? item.description : null,
    toolName: item.type === "dynamic_tool" ? item.toolName : null,
  });
}

/**
 * A group's bots run on their members' threads, not the group thread, which holds
 * only mirrored messages. Shows the speaking member's work in progress. A settled
 * row would be that member's previous turn while the next one is queued.
 */
export function groupRunWork(input: {
  readonly roundLive: boolean;
  readonly memberProjection: OrchestrationV2ThreadProjection | null;
  /** The member's in-between lines (replies in one go), shown as its live steps. */
  readonly said?: ReadonlySet<string>;
}): RunWork {
  if (!input.roundLive || input.memberProjection === null) return IDLE_RUN_WORK;
  const work = runWork(
    input.memberProjection,
    input.said === undefined ? undefined : { said: input.said },
  );
  return work.phase === "working" ? work : IDLE_RUN_WORK;
}
