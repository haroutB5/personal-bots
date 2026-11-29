/**
 * Whether a running task may be stuck: no new output (a tool step, a reply,
 * reasoning, background command output) for longer than the threshold. Pure
 * functions; the task service keeps one {@link StuckState} per running task
 * in memory and feeds it what the engine says the chat last did.
 *
 * It never closes or interrupts a task (Harout's rule of 25 Oct: a task ends
 * when its bot finishes or fails, or the orchestrator stops or steers it). It
 * tells someone: the delegating lead when it can actually hear it, else Harout
 * by push. Alerts repeat at most once per threshold and stop after
 * {@link PERSONAL_TASK_STUCK_MAX_ALERTS} per attempt, so a long quiet wait
 * cannot turn into a stream of notifications.
 */

/** Minutes of quiet before a running task counts as maybe stuck, when nothing overrides it. */
export const PERSONAL_TASK_STUCK_DEFAULT_MINUTES = 20;

/** The setting that overrides the threshold: minutes (decimals allowed), or "off". */
export const PERSONAL_TASK_STUCK_MINUTES_ENV = "T3CODE_PERSONAL_STUCK_TASK_MINUTES";

/** Alerts for one attempt, at most; the badge stays while the quiet lasts. */
export const PERSONAL_TASK_STUCK_MAX_ALERTS = 3;

/** A threshold below this is a typo, not a setting (and would alert every sweep). */
const MIN_THRESHOLD_MS = 6_000;
/** A week: anything longer is the same as off, but spelled as a number. */
const MAX_THRESHOLD_MS = 7 * 24 * 60 * 60_000;

const OFF_WORDS = new Set(["off", "0", "false", "no", "none", "disabled", "never"]);

/**
 * The threshold in milliseconds, or null when stuck alerts are off. Unset,
 * blank or unreadable values use the default, so a typo never silently turns
 * the alerts off.
 */
export const stuckThresholdMs = (raw: string | undefined): number | null => {
  const value = raw?.trim().toLowerCase() ?? "";
  if (value.length === 0) return PERSONAL_TASK_STUCK_DEFAULT_MINUTES * 60_000;
  if (OFF_WORDS.has(value)) return null;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    return PERSONAL_TASK_STUCK_DEFAULT_MINUTES * 60_000;
  }
  return Math.min(MAX_THRESHOLD_MS, Math.max(MIN_THRESHOLD_MS, Math.round(minutes * 60_000)));
};

export interface StuckState {
  /** The attempt this state belongs to (`backgroundAttemptKey`); a new attempt starts fresh. */
  readonly attemptKey: string;
  /** When the current quiet spell began: the newest output seen so far. */
  readonly quietSinceMs: number;
  /** Alerts already sent for this attempt. */
  readonly alerts: number;
  readonly lastAlertAtMs: number | null;
}

export interface StuckInput {
  readonly attemptKey: string;
  /** The newest output the engine saw for the task's chat (and its background work). */
  readonly lastOutputMs: number;
  readonly nowMs: number;
  readonly thresholdMs: number;
}

export interface StuckStep {
  readonly state: StuckState;
  /** Quiet for at least the threshold right now: the task shows "Maybe stuck". */
  readonly stuck: boolean;
  /** The alert to send now (1-based), or null. */
  readonly alert: number | null;
}

/**
 * Advances one task's state by one check. Output only ever moves the quiet
 * spell forward (an older timestamp read later changes nothing), and a time
 * ahead of the clock counts as now. An alert is due once the spell reaches
 * the threshold, again only after another full threshold since the last one,
 * and never past the cap.
 */
export const stepStuck = (previous: StuckState | undefined, input: StuckInput): StuckStep => {
  const { nowMs, thresholdMs } = input;
  const seenMs = Math.min(input.lastOutputMs, nowMs);
  const base: StuckState =
    previous !== undefined && previous.attemptKey === input.attemptKey
      ? previous
      : { attemptKey: input.attemptKey, quietSinceMs: seenMs, alerts: 0, lastAlertAtMs: null };
  const quietSinceMs = Math.max(base.quietSinceMs, seenMs);
  const stuck = nowMs - quietSinceMs >= thresholdMs;
  const due =
    stuck &&
    base.alerts < PERSONAL_TASK_STUCK_MAX_ALERTS &&
    (base.lastAlertAtMs === null || nowMs - base.lastAlertAtMs >= thresholdMs);
  const alerts = due ? base.alerts + 1 : base.alerts;
  return {
    state: {
      attemptKey: base.attemptKey,
      quietSinceMs,
      alerts,
      lastAlertAtMs: due ? nowMs : base.lastAlertAtMs,
    },
    stuck,
    alert: due ? alerts : null,
  };
};

/** Whole minutes of quiet, at least one. */
export const quietMinutes = (state: Pick<StuckState, "quietSinceMs">, nowMs: number): number =>
  Math.max(1, Math.floor((nowMs - state.quietSinceMs) / 60_000));

const minutesWords = (minutes: number) => (minutes === 1 ? "1 minute" : `${minutes} minutes`);

/** What the task was doing while it went quiet, as the alert names it. */
export type StuckActivity = "background" | "turn";

/**
 * The alert a delegating lead receives. It names the task and what to do, and
 * says plainly that nothing was closed: deciding is the lead's job.
 */
export const stuckLeadAlertText = (input: {
  readonly title: string;
  readonly taskId: string;
  readonly minutes: number;
  readonly activity: StuckActivity;
  readonly alert: number;
  readonly repeatMinutes: number;
}) => {
  const doing =
    input.activity === "background"
      ? "while it waits on background work"
      : "while its turn is running";
  const next =
    input.alert >= PERSONAL_TASK_STUCK_MAX_ALERTS
      ? "This is the last alert for it."
      : `If it stays quiet you will hear again in ${minutesWords(input.repeatMinutes)}.`;
  return `Task runner: task "${input.title}" (${input.taskId}) may be stuck. It has shown no new output for ${minutesWords(input.minutes)} ${doing}. It has not been closed and keeps its slot. Check it with get_task, nudge it with steer_task, or stop it with stop_task if it is stuck. (Alert ${input.alert} of ${PERSONAL_TASK_STUCK_MAX_ALERTS}. ${next})`;
};

/** The push Harout gets when no lead can hear the alert. Never any of the task's output. */
export const stuckPushText = (input: {
  readonly botName: string;
  readonly title: string;
  readonly minutes: number;
}) => {
  const title = input.title.length > 100 ? `${input.title.slice(0, 97)}...` : input.title;
  return {
    title: `${input.botName} may be stuck`,
    body: `"${title}" has shown no new output for ${input.minutes} min.`,
  };
};
