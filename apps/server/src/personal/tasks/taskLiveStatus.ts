// The live status line of each running task: what its bot is doing now, sent to the phone.
import { liveStatusLine } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { PersonalLiveToolStep } from "../engine/PersonalEngine.ts";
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

export const makeTaskLiveStatus = (core: TaskCore) => {
  const { engine, liveByTask, publish, repository } = core;
  let failedReads = 0;

  /**
   * One pass, under the service lock so a task read here is never older than one another
   * part publishes. Reads the running attempts' chats in one query, keeps the lines in
   * memory (the feed decorates tasks with them on the way out) and publishes an upsert
   * only for a task whose line appeared, changed or cleared.
   */
  const checkLiveStatus = Effect.fn("PersonalTaskService.checkLiveStatus")(function* () {
    const attempts = yield* repository.listActiveAttempts();
    if (attempts.length === 0 && liveByTask.size === 0) return;
    const steps =
      attempts.length === 0
        ? []
        : yield* engine.liveToolSteps(attempts.map((attempt) => attempt.providerThreadId)).pipe(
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
    // An unreadable engine says nothing new for a pass or two; after that a line it cannot
    // confirm is cleared, as if the step had ended.
    if (steps === null) {
      failedReads += 1;
      if (failedReads <= LIVE_STATUS_KEPT_THROUGH_FAILED_READS) return;
    } else {
      failedReads = 0;
    }
    const stepByThread = new Map((steps ?? []).map((step) => [step.threadId as string, step]));
    const next = new Map<string, string>();
    for (const attempt of attempts) {
      const line = liveStatusForStep(stepByThread.get(attempt.providerThreadId));
      if (line !== null) next.set(attempt.taskId, line);
    }
    const changedIds: Array<string> = [];
    for (const [taskId, line] of next) {
      if (liveByTask.get(taskId) !== line) changedIds.push(taskId);
    }
    for (const taskId of liveByTask.keys()) {
      if (!next.has(taskId)) changedIds.push(taskId);
    }
    if (changedIds.length === 0) return;
    liveByTask.clear();
    for (const [taskId, line] of next) liveByTask.set(taskId, line);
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
