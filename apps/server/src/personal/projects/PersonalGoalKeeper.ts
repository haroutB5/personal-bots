/**
 * PersonalGoalKeeper - keeps open goals honest without the lead:
 *
 * - A linked task that ends settles its goal (goalWaits.settleSteps), so a
 *   one-task goal closes when its task completes.
 * - Every five minutes, and once at start, every open goal is settled (a task
 *   that ended while the server was down) and a step that has waited on the
 *   owner long enough earns its one "Waiting on you" reminder, recorded on the
 *   step. Never in quiet hours (00:00-07:00 London): the first sweep after
 *   07:00 sends it.
 * - Once at start, open goals whose chat is already archived are closed
 *   (archiving a chat closes its goals from 1.67.76; this catches the goals
 *   of chats archived before, or one whose close failed). Idempotent.
 * - The timer stays off with T3CODE_PERSONAL_SCHEDULERS=off; task endings are
 *   still settled.
 *
 * @module personal/projects/PersonalGoalKeeper
 */
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type {
  PersonalProject,
  PersonalProjectId,
  PersonalTask,
  PersonalTasksError,
} from "@t3tools/contracts";

import { withStallJob } from "../../observability/stallJobs.ts";
import { forkParked } from "../../serverActivation.ts";
import { quietWindowEnd } from "../claudeCodeReview/quietHours.ts";
import * as PersonalPushService from "../push/PersonalPushService.ts";
import { personalSchedulersOff } from "../schedulersSwitch.ts";
import * as PersonalTaskService from "../tasks/PersonalTaskService.ts";
import {
  goalRemindAfterMs,
  reminderDueMs,
  waitingStepIndex,
  type ReminderFor,
} from "./goalWaits.ts";
import * as PersonalProjectRepository from "./PersonalProjectRepository.ts";

export const GOAL_SWEEP_INTERVAL = Duration.minutes(5);

/** Statuses after which a task may have changed what its goal still needs. */
const ENDED = new Set<PersonalTask["status"]>(["completed", "failed", "cancelled", "interrupted"]);

export interface PersonalGoalKeeperDeps {
  /** Every task change, or null where tasks do not run (tests of other parts). */
  readonly taskChanges: Stream.Stream<PersonalTask> | null;
  readonly openGoals: () => Effect.Effect<ReadonlyArray<PersonalProject>, PersonalTasksError>;
  readonly settle: (
    projectId: PersonalProjectId,
  ) => Effect.Effect<PersonalProject | null, PersonalTasksError>;
  /** Records the reminder; false when the goal changed since the sweep read it (nothing sent). */
  readonly markReminded: (
    projectId: PersonalProjectId,
    decided: ReminderFor,
  ) => Effect.Effect<boolean, PersonalTasksError>;
  readonly notify: (input: {
    readonly project: PersonalProject;
    readonly stepLabel: string;
    readonly since: string;
  }) => Effect.Effect<void>;
  /** Minutes a step waits before its reminder, in ms; null sends none. */
  readonly remindAfterMs: number | null;
  readonly schedulersOff: () => boolean;
  /** Closes the open goals of archived chats; how many it closed. Absent: no start sweep. */
  readonly closeArchivedGoals?: () => Effect.Effect<number, PersonalTasksError>;
}

export interface PersonalGoalKeeperShape {
  /** Parks until server activation, then settles task endings and sweeps every five minutes. */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  /** One sweep now: settle every open goal and send the reminders that are due. */
  readonly sweep: Effect.Effect<void>;
  /** Closes the open goals whose chat is archived (run once at start). */
  readonly closeArchived: Effect.Effect<void>;
}

const logFailure = (message: string, extra: Record<string, unknown> = {}) =>
  Effect.catchCause((cause: Cause.Cause<unknown>) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.logWarning(message, { ...extra, cause: Cause.pretty(cause) }),
  );

export const makeWith = (deps: PersonalGoalKeeperDeps): Effect.Effect<PersonalGoalKeeperShape> =>
  Effect.gen(function* () {
    const lock = yield* Semaphore.make(1);

    const remind = (project: PersonalProject, nowMs: number) =>
      Effect.gen(function* () {
        const dueMs = reminderDueMs(project.steps, deps.remindAfterMs);
        if (dueMs === null || dueMs > nowMs) return;
        const step = project.steps[waitingStepIndex(project.steps)];
        if (step === undefined || step.waitingSince === undefined) return;
        // A snooze makes the reminder after it a new one.
        const since = DateTime.formatIso(step.snoozedUntil ?? step.waitingSince);
        // Recorded first: a failed write never repeats a reminder that went out, and
        // a goal that changed since this sweep read it (a Snooze just tapped) is skipped.
        const recorded = yield* deps.markReminded(project.projectId, {
          stepLabel: step.label,
          waitingSince: step.waitingSince,
        });
        if (!recorded) return;
        yield* deps.notify({ project, stepLabel: step.label, since });
      }).pipe(logFailure("goal reminder could not be sent", { projectId: project.projectId }));

    const sweep: PersonalGoalKeeperShape["sweep"] = lock.withPermits(1)(
      Effect.gen(function* () {
        const goals = yield* deps.openGoals();
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const quiet = quietWindowEnd(nowMs) !== null;
        for (const goal of goals) {
          const settled = yield* deps.settle(goal.projectId).pipe(Effect.orElseSucceed(() => null));
          const current = settled ?? goal;
          if (current.state.kind !== "open" || quiet) continue;
          yield* remind(current, nowMs);
        }
      }).pipe(logFailure("goal sweep could not finish"), withStallJob("job:goal-keeper")),
    );

    const onTask = (task: PersonalTask) => {
      const projectId = task.projectId ?? null;
      return projectId === null || !ENDED.has(task.status)
        ? Effect.void
        : deps
            .settle(projectId)
            .pipe(
              Effect.asVoid,
              logFailure("goal could not follow a finished task", { taskId: task.taskId }),
            );
    };

    const closeArchived: PersonalGoalKeeperShape["closeArchived"] = lock.withPermits(1)(
      Effect.gen(function* () {
        if (deps.closeArchivedGoals === undefined) return;
        const closed = yield* deps.closeArchivedGoals();
        yield* Effect.logInfo("goals of archived chats closed at start", { closed });
      }).pipe(logFailure("goals of archived chats could not be closed")),
    );

    const start: PersonalGoalKeeperShape["start"] = () =>
      Effect.gen(function* () {
        yield* forkParked(closeArchived);
        if (deps.taskChanges !== null) {
          yield* forkParked(Stream.runForEach(deps.taskChanges, onTask));
        }
        if (!deps.schedulersOff()) {
          yield* forkParked(sweep.pipe(Effect.repeat(Schedule.spaced(GOAL_SWEEP_INTERVAL))));
        }
      });

    return { start, sweep, closeArchived };
  });

export class PersonalGoalKeeper extends Context.Service<
  PersonalGoalKeeper,
  PersonalGoalKeeperShape
>()("t3/personal/projects/PersonalGoalKeeper") {}

export const make = Effect.gen(function* () {
  const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
  const push = yield* PersonalPushService.PersonalPushService;
  const tasks = yield* Effect.serviceOption(PersonalTaskService.PersonalTaskService);
  return yield* makeWith({
    taskChanges: Option.isSome(tasks) ? tasks.value.changes : null,
    openGoals: () =>
      projects
        .list()
        .pipe(Effect.map((goals) => goals.filter((goal) => goal.state.kind === "open"))),
    settle: projects.settle,
    markReminded: projects.markReminded,
    notify: push.notifyGoalWaiting,
    remindAfterMs: goalRemindAfterMs(process.env.T3CODE_PERSONAL_GOAL_REMIND_MINUTES),
    schedulersOff: () => personalSchedulersOff(),
    closeArchivedGoals: () =>
      projects.closeForArchivedChats().pipe(Effect.map((closed) => closed.length)),
  });
});

export const layer = Layer.effect(PersonalGoalKeeper, make);
