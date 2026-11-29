// The live status line of each running task: what its bot is doing now, sent to the phone.
import { liveReplyLine, liveStatusLine } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { PersonalLiveReplyText, PersonalLiveToolStep } from "../engine/PersonalEngine.ts";
import type { TaskCore } from "./taskCore.ts";
import type { Changed } from "./taskShared.ts";

/**
 * How often the lines are read. A task's line reaches the phone at most once per check,
 * and only when it changed, so a bot's row moves at most every 5 s however busy it is.
 */
export const LIVE_STATUS_INTERVAL = "5 seconds";

/**
 * Failed engine reads in a row that keep the lines as they were: a blip of up to ~10 s. On the
 * next failed read the lines clear, so a step that ended while the engine could not be read
 * does not stay "Running" on the phone.
 */
export const LIVE_STATUS_KEPT_THROUGH_FAILED_READS = 2;

/** The line for a chat's current step: the shared, redacting builder; never the command. */
export const liveStatusForStep = (step: PersonalLiveToolStep | undefined): string | null =>
  step === undefined ? null : liveStatusLine(step);

/**
 * The reply line (`liveReplyLine`) of a live chat: its in-between text until a tool after it
 * finishes, else its step, else "Writing reply…". Null when the chat's run is not live.
 */
export const replyLineFor = (
  said: PersonalLiveReplyText | undefined,
  step: PersonalLiveToolStep | undefined,
): string | null =>
  said === undefined
    ? null
    : liveReplyLine({
        text: said.text,
        toolSettledAfterText: said.toolSettledAfterText,
        step: step ?? null,
      });

export const makeTaskLiveStatus = (core: TaskCore) => {
  const { engine, liveByTask, publish, replyByTask, repository } = core;
  let failedReads = 0;

  /**
   * One pass, under the service lock so a task read here is never older than one another
   * part publishes. Reads the running attempts' chats in one query, keeps the lines in
   * memory (the feed decorates tasks with them on the way out) and publishes an upsert
   * only for a task whose line appeared, changed or cleared.
   */
  const checkLiveStatus = Effect.fn("PersonalTaskService.checkLiveStatus")(function* () {
    const attempts = yield* repository.listActiveAttempts();
    if (attempts.length === 0 && liveByTask.size === 0 && replyByTask.size === 0) return;
    const threadIds = attempts.map((attempt) => attempt.providerThreadId);
    const readOrNull = <A>(read: Effect.Effect<ReadonlyArray<A>, unknown>) =>
      read.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.as(
                Effect.logWarning("personal tasks could not read the live steps", {
                  cause: Cause.pretty(cause).slice(0, 1_000),
                }),
                null,
              ),
        ),
      );
    const steps = attempts.length === 0 ? [] : yield* readOrNull(engine.liveToolSteps(threadIds));
    const said =
      attempts.length === 0 || steps === null
        ? []
        : yield* readOrNull(engine.liveReplyTexts(threadIds));
    // An unreadable engine says nothing new for a pass or two; after that a line it cannot
    // confirm is cleared, as if the step had ended.
    if (steps === null || said === null) {
      failedReads += 1;
      if (failedReads <= LIVE_STATUS_KEPT_THROUGH_FAILED_READS) return;
    } else {
      failedReads = 0;
    }
    const stepByThread = new Map((steps ?? []).map((step) => [step.threadId as string, step]));
    const saidByThread = new Map((said ?? []).map((row) => [row.threadId as string, row]));
    const next = new Map<string, string>();
    const nextReply = new Map<string, string>();
    for (const attempt of attempts) {
      const step = stepByThread.get(attempt.providerThreadId);
      const line = liveStatusForStep(step);
      if (line !== null) next.set(attempt.taskId, line);
      const reply = replyLineFor(saidByThread.get(attempt.providerThreadId), step);
      if (reply !== null) nextReply.set(attempt.taskId, reply);
    }
    const changedIds = new Set<string>();
    for (const [lines, previous] of [
      [next, liveByTask],
      [nextReply, replyByTask],
    ] as const) {
      for (const [taskId, line] of lines) {
        if (previous.get(taskId) !== line) changedIds.add(taskId);
      }
      for (const taskId of previous.keys()) {
        if (!lines.has(taskId)) changedIds.add(taskId);
      }
    }
    if (changedIds.size === 0) return;
    liveByTask.clear();
    for (const [taskId, line] of next) liveByTask.set(taskId, line);
    replyByTask.clear();
    for (const [taskId, line] of nextReply) replyByTask.set(taskId, line);
    // A task that stopped running already went out without a line (forClient drops it), so
    // only running tasks need the upsert: no extra frame when a task ends.
    const changed: Changed = [];
    for (const taskId of changedIds) {
      const task = yield* repository.getTask(taskId as Changed[number]["taskId"]);
      if (Option.isSome(task) && task.value.status === "running") changed.push(task.value);
    }
    if (changed.length > 0) yield* publish(changed);
  });

  return { checkLiveStatus };
};
