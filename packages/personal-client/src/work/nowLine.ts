import { PERSONAL_TASK_TERMINAL_STATUSES, type PersonalTask } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { formatSpan, type ProjectSummary } from "./projectCards.ts";
import { taskDisplayTitle } from "./taskPresentation.ts";
import {
  placeRunning,
  workLooseHeader,
  workTickLabel,
  type WorkBar,
  type WorkNow,
  type WorkNowRow,
} from "./workTimeline.ts";

export interface NowLine {
  readonly label: string;
  readonly line: string;
  /** Set when the label is the "Maybe stuck" badge, which the row draws as a warning pill. */
  readonly stuck?: true;
}

const ms = DateTime.toEpochMillis;

const ordinal = (position: number): string => {
  const tens = position % 100;
  if (tens >= 11 && tens <= 13) return `${position}th`;
  const suffix = ["th", "st", "nd", "rd"][position % 10] ?? "th";
  return `${position}${suffix}`;
};

const waitingOn = (names: ReadonlyArray<string>): string => {
  if (names.length === 0) return "Waiting on a helper";
  const shown = names.slice(0, 2).join(", ");
  return names.length <= 2 ? `Waiting on ${shown}` : `Waiting on ${shown} +${names.length - 2}`;
};

/**
 * The badge a running task wears while the server reports it quiet past its
 * stuck threshold, as "Maybe stuck · 25 min". Null when it is making
 * progress, has stopped running, or comes from a server that never sends it.
 */
export function taskStuckLabel(
  task: Pick<PersonalTask, "status" | "maybeStuckSince"> | undefined,
  nowMs: number,
): string | null {
  if (task === undefined || task.status !== "running" || task.maybeStuckSince === undefined) {
    return null;
  }
  const since = Date.parse(task.maybeStuckSince);
  if (!Number.isFinite(since)) return null;
  return `Maybe stuck · ${formatSpan(nowMs - since)}`;
}

/**
 * What a running task's bot is doing right now, from the server's live status
 * ("Running: build APK"). Null when it is not running, between steps, or from a
 * server that never sends it.
 */
export function taskLiveStatusText(
  task: Pick<PersonalTask, "status" | "liveStatus" | "replyStatus"> | undefined,
  options?: {
    /**
     * Replies arrive in one go on this phone: the row reads the reply line ("Let me check
     * the logs…", "Writing reply…"), falling back to the step line from an older server.
     */
    readonly batched?: boolean;
  },
): string | null {
  if (task === undefined || task.status !== "running") return null;
  const reply = options?.batched === true ? (task.replyStatus?.text.trim() ?? "") : "";
  if (reply.length > 0) return reply;
  const text = task.liveStatus?.text.trim() ?? "";
  return text.length > 0 ? text : null;
}

export interface TaskHelpers {
  /** The bots of the task's unfinished helpers, once each. */
  readonly names: ReadonlyArray<string>;
  /** When the earliest of them was asked; null with no helper. */
  readonly sinceMs: number | null;
}

/** The helpers a task is waiting on, read from the task feed the phone already holds. */
export function taskHelpers(
  tasks: Iterable<PersonalTask>,
  parentTaskId: string,
  botName: (botId: string) => string,
): TaskHelpers {
  const names = new Set<string>();
  let sinceMs: number | null = null;
  for (const task of tasks) {
    if (task.parentTaskId !== parentTaskId) continue;
    if (PERSONAL_TASK_TERMINAL_STATUSES.includes(task.status)) continue;
    names.add(botName(task.botId));
    const asked = ms(task.createdAt);
    if (sinceMs === null || asked < sinceMs) sinceMs = asked;
  }
  return { names: [...names], sinceMs };
}

/** "Waiting on Opuser · 12 min": who a parked lead waits on, and for how long. */
export function waitingOnLine(
  names: ReadonlyArray<string>,
  sinceMs: number | null,
  nowMs: number,
): string {
  const who = waitingOn(names);
  return sinceMs === null ? who : `${who} · ${formatSpan(nowMs - sinceMs)}`;
}

/**
 * The live line under a task's row: what a running task is doing now, or who a
 * lead parked on its helpers waits on and for how long. Null otherwise. Built from
 * the feed alone, so the minutes move with the clock without a new update.
 */
export function taskLiveLine(input: {
  readonly task: PersonalTask;
  readonly helpers: TaskHelpers;
  readonly nowMs: number;
  /** Replies arrive in one go ("Show replies as they're written" off). */
  readonly batched?: boolean;
}): string | null {
  if (input.task.status === "waiting_for_agent") {
    return waitingOnLine(input.helpers.names, input.helpers.sinceMs, input.nowMs);
  }
  return taskLiveStatusText(input.task, { batched: input.batched === true });
}

export function taskNowLine(input: {
  readonly task: PersonalTask;
  readonly note: string | undefined;
  readonly title: string;
  readonly childBotNames: ReadonlyArray<string>;
  /** When the earliest unfinished helper was asked, for "Waiting on X · 12 min". */
  readonly waitingSinceMs?: number | null;
  readonly queuePosition: number | null;
  readonly nowMs: number;
  /** Replies arrive in one go ("Show replies as they're written" off). */
  readonly batched?: boolean;
}): NowLine {
  const { task, title } = input;
  const span = formatSpan(input.nowMs - ms(task.startedAt ?? task.createdAt));
  switch (task.status) {
    case "running": {
      const live = taskLiveStatusText(task, { batched: input.batched === true });
      const line =
        live !== null
          ? live
          : input.note !== undefined && input.note.trim().length > 0
            ? input.note
            : task.result?.waitingOnBackgroundSince !== undefined
              ? "Waiting on background work"
              : title;
      const stuck = taskStuckLabel(task, input.nowMs);
      return stuck === null
        ? { label: `Working · ${span}`, line }
        : { label: stuck, line, stuck: true };
    }
    case "waiting_for_agent":
      return {
        label: `Waiting · ${span}`,
        line: waitingOnLine(input.childBotNames, input.waitingSinceMs ?? null, input.nowMs),
      };
    case "waiting_for_user":
      return { label: "Needs you", line: "Waiting for your answer" };
    case "waiting_for_browser":
      return { label: "Needs you", line: "Needs you in the browser" };
    case "rate_limited":
      return {
        label: "Paused",
        line:
          task.availableAt === null
            ? "Usage limit"
            : `Usage limit · resumes ${workTickLabel(ms(task.availableAt))}`,
      };
    case "queued":
      return {
        label:
          input.queuePosition === null
            ? "Queued"
            : `Queued · ${ordinal(input.queuePosition)} in line`,
        line: title,
      };
    case "completed":
      return { label: "Finished", line: title };
    case "failed":
      return { label: "Failed", line: title };
    case "interrupted":
    case "cancelled":
      return { label: "Stopped", line: title };
  }
}

/**
 * Each waiting task's place in the server's queue, 1-based: queued tasks and
 * usage-limited ones whose wait is over, oldest first, as the server claims
 * them. Approximate, because the server skips a task whose chat is busy.
 */
function queuePositions(tasks: Iterable<PersonalTask>, nowMs: number): ReadonlyMap<string, number> {
  const waiting = [...tasks]
    .filter(
      (task) =>
        task.status === "queued" ||
        (task.status === "rate_limited" &&
          task.availableAt !== null &&
          ms(task.availableAt) <= nowMs),
    )
    .toSorted(
      (left, right) =>
        ms(left.createdAt) - ms(right.createdAt) ||
        (left.taskId < right.taskId ? -1 : left.taskId > right.taskId ? 1 : 0),
    );
  return new Map(waiting.map((task, index) => [task.taskId as string, index + 1] as const));
}

export interface GoalNowRow {
  readonly bar: WorkBar;
  readonly now: NowLine;
}

export interface RunningView {
  readonly rowsByProject: ReadonlyMap<string, ReadonlyArray<GoalNowRow>>;
  /** Live work outside every open goal, in today's "Running now" shape. */
  readonly loose: ReadonlyArray<WorkNowRow>;
  readonly looseHeader: string;
}

/**
 * The Work tab's live work, each bar under the goal its task serves, with the
 * line that says what it is doing now. Bars outside an open goal stay loose.
 */
export function buildRunningView(input: {
  readonly now: WorkNow;
  readonly tasks: ReadonlyMap<string, PersonalTask>;
  readonly summary: ProjectSummary;
  readonly notes: ReadonlyMap<string, string>;
  readonly chatTitles: ReadonlyMap<string, string>;
  readonly botName: (botId: string) => string;
  readonly nowMs: number;
  /** Replies arrive in one go ("Show replies as they're written" off). */
  readonly batched?: boolean;
}): RunningView {
  const { tasks, nowMs } = input;
  const openProjectIds = new Set(
    [...input.summary.cards, ...input.summary.more, ...input.summary.quiet].map(
      (card) => card.projectId,
    ),
  );
  const placed = placeRunning(input.now, tasks, openProjectIds);
  const queue = queuePositions(tasks.values(), nowMs);
  const rowsByProject = new Map<string, ReadonlyArray<GoalNowRow>>();
  for (const [projectId, bars] of placed.byProject) {
    rowsByProject.set(
      projectId,
      bars.flatMap((bar) => {
        const task = bar.taskId === null ? undefined : tasks.get(bar.taskId);
        if (task === undefined) return [];
        const helpers = taskHelpers(tasks.values(), task.taskId, input.botName);
        const now = taskNowLine({
          task,
          note: task.threadId === null ? undefined : input.notes.get(task.threadId),
          title: taskDisplayTitle(task, input.chatTitles),
          childBotNames: helpers.names,
          waitingSinceMs: helpers.sinceMs,
          queuePosition: queue.get(task.taskId) ?? null,
          nowMs,
          batched: input.batched === true,
        });
        return [{ bar, now }];
      }),
    );
  }
  const looseCount = placed.loose.reduce((count, row) => count + 1 + row.helpers.length, 0);
  return {
    rowsByProject,
    loose: placed.loose,
    looseHeader: workLooseHeader(input.summary.cards.length, looseCount),
  };
}
