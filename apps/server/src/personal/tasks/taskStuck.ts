// Noticing a running task that may be stuck, and telling someone who can act on it.
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import type { PersonalTask, PersonalTaskAttempt } from "@t3tools/contracts";
import type { PersonalActivitySignal } from "../engine/PersonalEngine.ts";
import { personalTaskSteerMessageId } from "../personalThreadTitles.ts";
import { PERSONAL_TASK_NOTICE_NOTE_PREFIX } from "./PersonalTaskRepository.ts";
import { backgroundAttemptKey } from "./taskBackgroundPolicy.ts";
import type { TaskCore } from "./taskCore.ts";
import type { Changed } from "./taskShared.ts";
import type { TaskSettling } from "./taskSettling.ts";
import { makeRunningTurnDelivery } from "./taskSteering.ts";
import {
  PERSONAL_TASK_STUCK_MINUTES_ENV,
  quietMinutes,
  stepStuck,
  stuckLeadAlertText,
  stuckThresholdMs,
} from "./taskStuckPolicy.ts";

/** A stuck alert no lead can hear; the push service tells Harout. */
export interface PersonalTaskStuckAlert {
  readonly task: PersonalTask;
  readonly attempt: number;
  /** 1-based, at most PERSONAL_TASK_STUCK_MAX_ALERTS. */
  readonly alert: number;
  readonly minutes: number;
}

/** How an alert reached a lead, or that it did not. */
type LeadDelivery = "steered" | "queued" | "woke" | null;

export const makeTaskStuck = (
  core: TaskCore,
  settling: TaskSettling,
  options: { readonly readThreshold?: () => number | null } = {},
) =>
  Effect.gen(function* () {
    const { engine, publish, repository, stuckByTask, withStuckBadge, writeTask } = core;
    const { waitingOnBackground } = settling;
    const deliverToRunningTurn = makeRunningTurnDelivery(core, settling);
    const readThreshold =
      options.readThreshold ??
      (() => stuckThresholdMs(process.env[PERSONAL_TASK_STUCK_MINUTES_ENV]));
    const alerts = yield* PubSub.unbounded<PersonalTaskStuckAlert>();

    /**
     * Puts the alert in front of the delegating lead so it is actually read:
     * into its running turn, as the first thing its next turn sees, or by
     * waking a lead that is parked waiting on its children (it would otherwise
     * only wake when a child returns, which a stuck child never does). A lead
     * parked on the owner, the browser or a usage limit, or one that has
     * ended, cannot act on it; null sends the alert to Harout instead.
     */
    const tellLead = Effect.fn("PersonalTaskService.tellLeadStuck")(function* (
      changed: Changed,
      lead: PersonalTask,
      input: { readonly noteId: string; readonly steerId: string; readonly text: string },
    ) {
      const now = yield* DateTime.now;
      const note = {
        noteId: input.noteId,
        taskId: lead.taskId,
        text: input.text,
        restartSession: false,
        createdAt: now,
      };
      switch (lead.status) {
        case "running": {
          const delivered = yield* deliverToRunningTurn(lead, {
            messageId: personalTaskSteerMessageId(input.steerId),
            text: input.text,
          });
          if (delivered === null) return null;
          yield* repository.insertResumeNote({ ...note, deliveredAt: now });
          return "steered" as const;
        }
        case "queued":
          // Its next turn opens with the note.
          yield* repository.insertResumeNote(note);
          return "queued" as const;
        case "waiting_for_agent": {
          yield* repository.insertResumeNote(note);
          const woken = yield* writeTask(changed, lead, { status: "queued" });
          return woken === null ? null : ("woke" as const);
        }
        default:
          return null;
      }
    });

    const sendAlert = Effect.fn("PersonalTaskService.sendStuckAlert")(function* (
      changed: Changed,
      task: PersonalTask,
      attempt: PersonalTaskAttempt,
      alert: number,
      minutes: number,
      thresholdMs: number,
    ) {
      // One id per task, attempt and alert: a sweep that runs twice cannot
      // send the same alert twice (resume notes ignore a repeated id).
      const key = `${task.taskId}:${attempt.attempt}:${alert}`;
      const text = stuckLeadAlertText({
        title: task.title,
        taskId: task.taskId,
        minutes,
        activity: waitingOnBackground(attempt) ? "background" : "turn",
        alert,
        repeatMinutes: Math.max(1, Math.round(thresholdMs / 60_000)),
      });
      const handoff = yield* repository.getHandoffByChild(task.taskId);
      let delivery: LeadDelivery = null;
      if (Option.isSome(handoff)) {
        const lead = yield* repository.getTask(handoff.value.parentTaskId);
        if (Option.isSome(lead)) {
          delivery = yield* tellLead(changed, lead.value, {
            noteId: `${PERSONAL_TASK_NOTICE_NOTE_PREFIX}stuck:${key}`,
            steerId: `stuck${key.replace(/[^A-Za-z0-9]/g, "")}`,
            text,
          }).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.as(
                    Effect.logWarning("personal task could not tell its lead it may be stuck", {
                      taskId: task.taskId,
                      leadTaskId: lead.value.taskId,
                      cause: Cause.pretty(cause),
                    }),
                    null,
                  ),
            ),
          );
        }
      }
      if (delivery === null) {
        yield* PubSub.publish(alerts, {
          task: withStuckBadge(task),
          attempt: attempt.attempt,
          alert,
          minutes,
        });
      }
      yield* Effect.logWarning("personal task may be stuck", {
        taskId: task.taskId,
        threadId: attempt.providerThreadId,
        attempt: attempt.attempt,
        alert,
        quietMinutes: minutes,
        told:
          delivery === null
            ? "owner by push"
            : delivery === "woke"
              ? "lead (woken)"
              : `lead (${delivery})`,
        leadTaskId: Option.isSome(handoff) ? handoff.value.parentTaskId : null,
      });
      return delivery === "woke";
    });

    /**
     * One pass over the running tasks, from the sweep (under the service lock,
     * after the sweep has settled what ended). A task quiet for a reason that
     * is not being stuck (an approval or question for the owner, a blocking
     * wait on another chat) has its spell restart at every check, so the
     * badge and the alerts only count real silence. Returns whether a lead
     * was woken, so the caller pumps.
     */
    let prunedSinceStart = false;
    const checkStuck = Effect.fn("PersonalTaskService.checkStuck")(function* () {
      const thresholdMs = readThreshold();
      const changedIds = new Set<string>();
      const changed: Changed = [];
      let woke = false;
      const live = new Set<string>();
      if (thresholdMs !== null) {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const running: Array<{
          readonly task: PersonalTask;
          readonly attempt: PersonalTaskAttempt;
        }> = [];
        for (const attempt of yield* repository.listActiveAttempts()) {
          const task = yield* repository.getTask(attempt.taskId);
          if (Option.isSome(task) && task.value.status === "running") {
            running.push({ task: task.value, attempt });
          }
        }
        const signals =
          running.length === 0
            ? new Map<string, PersonalActivitySignal>()
            : yield* engine
                .activitySignals(running.map((entry) => entry.attempt.providerThreadId))
                .pipe(
                  Effect.map((rows) => new Map(rows.map((row) => [row.threadId as string, row]))),
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.failCause(cause)
                      : Effect.as(
                          Effect.logWarning("personal tasks could not read chat activity", {
                            cause: Cause.pretty(cause),
                          }),
                          null,
                        ),
                  ),
                );
        // An unreadable engine says nothing about silence: keep every spell as it is.
        if (signals === null) return false;
        for (const { task, attempt } of running) {
          live.add(task.taskId);
          const signal = signals.get(attempt.providerThreadId);
          let previous = stuckByTask.get(task.taskId);
          // A restart starts with no spells in memory: a stuck task's alerts are read back,
          // and its badge (not on the phone yet) is published again.
          if (previous === undefined) {
            const stored = yield* repository.getStuckState(task.taskId).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.as(
                      Effect.logWarning("personal task could not read its stuck alerts", {
                        taskId: task.taskId,
                        cause: Cause.pretty(cause),
                      }),
                      Option.none(),
                    ),
              ),
            );
            if (Option.isSome(stored)) previous = { state: stored.value, stuck: false };
          }
          // The provider's own retry loop is a wait, not silence, until it should have resumed.
          const retryUntilMs =
            signal?.providerRetryUntil == null ? Number.NaN : Date.parse(signal.providerRetryUntil);
          const legitimatelyQuiet =
            signal === undefined ||
            signal.waitingOnOwner ||
            signal.waitingOnChat ||
            (Number.isFinite(retryUntilMs) && nowMs < retryUntilMs);
          const outputMs =
            signal?.lastOutputAt == null ? Number.NaN : Date.parse(signal.lastOutputAt);
          const lastOutputMs = legitimatelyQuiet
            ? nowMs
            : Math.max(
                DateTime.toEpochMillis(attempt.startedAt),
                Number.isFinite(outputMs) ? outputMs : 0,
              );
          const step = stepStuck(previous?.state, {
            attemptKey: backgroundAttemptKey(attempt),
            lastOutputMs,
            nowMs,
            thresholdMs,
          });
          if (step.alert !== null) {
            // Saved before it is sent (and before memory, so a failed save retries next
            // check): a restart may miss an alert, never send one twice. A failed save
            // skips only this task: the other running tasks are still checked.
            const saved = yield* repository.writeStuckState(task.taskId, step.state).pipe(
              Effect.as(true),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.as(
                      Effect.logWarning("personal task could not save its stuck alert", {
                        taskId: task.taskId,
                        cause: Cause.pretty(cause),
                      }),
                      false,
                    ),
              ),
            );
            if (!saved) continue;
          }
          stuckByTask.set(task.taskId, { state: step.state, stuck: step.stuck });
          const wasStuck = previous?.stuck === true;
          if (
            step.stuck !== wasStuck ||
            (step.stuck && previous?.state.quietSinceMs !== step.state.quietSinceMs)
          ) {
            changedIds.add(task.taskId);
          }
          if (step.alert !== null) {
            const minutes = quietMinutes(step.state, nowMs);
            // Already saved, so a failure here loses this alert (never sends it twice) and
            // leaves the other tasks' alerts alone.
            const wokeLead = yield* sendAlert(
              changed,
              task,
              attempt,
              step.alert,
              minutes,
              thresholdMs,
            ).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.as(
                      Effect.logWarning("personal task could not send its stuck alert", {
                        taskId: task.taskId,
                        alert: step.alert,
                        cause: Cause.pretty(cause),
                      }),
                      false,
                    ),
              ),
            );
            woke = wokeLead || woke;
          }
        }
      }
      // Tasks that stopped running (or every task, with alerts off) lose their spell.
      let ended = false;
      for (const [taskId, entry] of stuckByTask) {
        if (live.has(taskId)) continue;
        stuckByTask.delete(taskId);
        ended = true;
        if (entry.stuck) changedIds.add(taskId);
      }
      // Their saved alerts too: at the first check (a task may have ended while the
      // server was down) and whenever one leaves.
      if (ended || !prunedSinceStart) {
        yield* repository.pruneStuckStates([...live]).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              prunedSinceStart = true;
            }),
          ),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning("personal tasks could not drop stuck alerts of ended tasks", {
                  cause: Cause.pretty(cause),
                }),
          ),
        );
      }
      // A badge that appeared or cleared reaches the phone as an ordinary
      // upsert of the task (decorated on the way out by withStuckBadge).
      for (const taskId of changedIds) {
        if (changed.some((task) => task.taskId === taskId)) continue;
        const task = yield* repository.getTask(taskId as PersonalTask["taskId"]);
        if (Option.isSome(task)) changed.push(task.value);
      }
      yield* publish(changed);
      return woke;
    });

    const stuckAlerts: Stream.Stream<PersonalTaskStuckAlert> = Stream.unwrap(
      Effect.map(PubSub.subscribe(alerts), (subscription) => Stream.fromSubscription(subscription)),
    );

    return { checkStuck, stuckAlerts };
  });

export type TaskStuck = Effect.Success<ReturnType<typeof makeTaskStuck>>;
