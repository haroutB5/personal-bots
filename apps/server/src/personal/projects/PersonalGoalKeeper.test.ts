import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  PersonalBotId,
  PersonalProjectId,
  PersonalTaskId,
  PersonalTasksError,
  ThreadId,
  type PersonalProject,
  type PersonalTask,
} from "@t3tools/contracts";

import { makeWith, type PersonalGoalKeeperDeps } from "./PersonalGoalKeeper.ts";
import { stepsReminded } from "./goalWaits.ts";

const HOUR = 60 * 60_000;
// 10:00 in London (GMT in November): outside quiet hours.
const DAY_MS = Date.parse("2026-11-29T10:00:00.000Z");
// 03:00 in London: inside quiet hours.
const NIGHT_MS = Date.parse("2026-11-29T03:00:00.000Z");

const goal = (
  id: string,
  steps: PersonalProject["steps"],
  state: PersonalProject["state"] = { kind: "open" },
): PersonalProject => ({
  projectId: PersonalProjectId.make(id),
  leadBotId: PersonalBotId.make("bot-lead"),
  threadId: ThreadId.make("thread-lead"),
  name: `Goal ${id}`,
  steps,
  estimate: null,
  state,
  lastActivityAt: DateTime.makeUnsafe(DAY_MS - HOUR),
  createdAt: DateTime.makeUnsafe(DAY_MS - 10 * HOUR),
  updatedAt: DateTime.makeUnsafe(DAY_MS - HOUR),
  chats: [],
});

const waitingFor = (hours: number, nowMs: number): PersonalProject["steps"] => [
  { label: "Build", state: "done" },
  {
    label: "Test on your phone",
    state: "doing",
    waitsOnOwner: true,
    waitingSince: DateTime.makeUnsafe(nowMs - hours * HOUR),
  },
];

interface World {
  goals: Map<string, PersonalProject>;
  readonly settled: Array<string>;
  readonly notified: Array<{
    readonly projectId: string;
    readonly step: string;
    readonly since: string;
  }>;
  failSettle: boolean;
  schedulersOff: boolean;
}

const newWorld = (goals: ReadonlyArray<PersonalProject>): World => ({
  goals: new Map(goals.map((entry) => [entry.projectId, entry])),
  settled: [],
  notified: [],
  failSettle: false,
  schedulersOff: false,
});

const depsFor = (
  world: World,
  extra: Partial<PersonalGoalKeeperDeps> = {},
): PersonalGoalKeeperDeps => ({
  taskChanges: null,
  openGoals: () =>
    Effect.sync(() => [...world.goals.values()].filter((entry) => entry.state.kind === "open")),
  settle: (projectId) =>
    Effect.suspend(() => {
      world.settled.push(projectId);
      return world.failSettle
        ? Effect.fail(new PersonalTasksError({ message: "database is locked" }))
        : Effect.succeed(null);
    }),
  markReminded: (projectId, decided) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const current = world.goals.get(projectId);
      if (current === undefined) return false;
      const steps = stepsReminded(current.steps, decided, now);
      if (steps === null) return false;
      world.goals.set(projectId, { ...current, steps: steps as PersonalProject["steps"] });
      return true;
    }),
  notify: (input) =>
    Effect.sync(() => {
      world.notified.push({
        projectId: input.project.projectId,
        step: input.stepLabel,
        since: input.since,
      });
    }),
  remindAfterMs: 4 * HOUR,
  schedulersOff: () => world.schedulersOff,
  ...extra,
});

const task = (overrides: Partial<PersonalTask>): PersonalTask =>
  ({
    taskId: PersonalTaskId.make("task-1"),
    status: "running",
    projectId: PersonalProjectId.make("g1"),
    ...overrides,
  }) as PersonalTask;

describe("PersonalGoalKeeper", () => {
  it.effect("reminds once for a step waiting longer than the set time, and never again", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DAY_MS);
      const world = newWorld([
        goal("g1", waitingFor(5, DAY_MS)),
        goal("g2", waitingFor(1, DAY_MS)),
        goal("g3", [{ label: "Build", state: "doing" }]),
      ]);
      const keeper = yield* makeWith(depsFor(world));
      yield* keeper.sweep;
      expect(world.notified).toEqual([
        {
          projectId: "g1",
          step: "Test on your phone",
          since: DateTime.formatIso(DateTime.makeUnsafe(DAY_MS - 5 * HOUR)),
        },
      ]);
      expect(world.settled).toEqual(["g1", "g2", "g3"]);
      yield* keeper.sweep;
      expect(world.notified).toHaveLength(1);
    }),
  );

  it.effect("holds a due reminder through quiet hours and sends it after 07:00", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NIGHT_MS);
      const world = newWorld([goal("g1", waitingFor(6, NIGHT_MS))]);
      const keeper = yield* makeWith(depsFor(world));
      yield* keeper.sweep;
      expect(world.notified).toEqual([]);
      // Quiet hours still settle goals.
      expect(world.settled).toEqual(["g1"]);
      yield* TestClock.setTime(Date.parse("2026-11-29T07:00:00.000Z"));
      yield* keeper.sweep;
      expect(world.notified).toHaveLength(1);
    }),
  );

  it.effect("a snoozed step's reminder waits for the snooze's end and is a new event", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DAY_MS);
      const snoozedUntil = DateTime.makeUnsafe(DAY_MS + 2 * HOUR);
      const [built, waiting] = waitingFor(30, DAY_MS);
      const steps: PersonalProject["steps"] = [built, { ...waiting!, snoozedUntil }];
      const world = newWorld([goal("g1", steps)]);
      const keeper = yield* makeWith(depsFor(world));
      yield* keeper.sweep;
      expect(world.notified).toEqual([]);
      yield* TestClock.adjust(Duration.hours(2));
      yield* keeper.sweep;
      expect(world.notified.map((entry) => entry.since)).toEqual([
        DateTime.formatIso(snoozedUntil),
      ]);
    }),
  );

  it.effect("sends nothing with reminders off, and a failing settle does not stop the sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DAY_MS);
      const off = newWorld([goal("g1", waitingFor(9, DAY_MS))]);
      yield* (yield* makeWith(depsFor(off, { remindAfterMs: null }))).sweep;
      expect(off.notified).toEqual([]);

      const flaky = newWorld([
        goal("g1", waitingFor(9, DAY_MS)),
        goal("g2", waitingFor(9, DAY_MS)),
      ]);
      flaky.failSettle = true;
      yield* (yield* makeWith(depsFor(flaky))).sweep;
      expect(flaky.settled).toEqual(["g1", "g2"]);
      expect(flaky.notified.map((entry) => entry.projectId)).toEqual(["g1", "g2"]);
    }),
  );

  it.effect("a goal the sweep's settle closed is not reminded", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DAY_MS);
      const open = goal("g1", waitingFor(9, DAY_MS));
      const world = newWorld([open]);
      const keeper = yield* makeWith(
        depsFor(world, {
          settle: () =>
            Effect.succeed({
              ...open,
              state: { kind: "done", closedAt: DateTime.makeUnsafe(DAY_MS) },
            }),
        }),
      );
      yield* keeper.sweep;
      expect(world.notified).toEqual([]);
    }),
  );

  it.effect("a reminder whose record cannot be written is not sent", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DAY_MS);
      const world = newWorld([goal("g1", waitingFor(9, DAY_MS))]);
      const keeper = yield* makeWith(
        depsFor(world, {
          markReminded: () => Effect.fail(new PersonalTasksError({ message: "disk full" })),
        }),
      );
      yield* keeper.sweep;
      expect(world.notified).toEqual([]);
    }),
  );

  it.effect("a reminder the goal no longer wants when it is recorded is not sent", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DAY_MS);
      const open = goal("g1", waitingFor(9, DAY_MS));
      const world = newWorld([open]);
      const keeper = yield* makeWith(
        depsFor(world, {
          // The owner taps Snooze between the sweep's read and its write.
          markReminded: (projectId, decided) =>
            Effect.sync(() => {
              const current = world.goals.get(projectId)!;
              const snoozedUntil = DateTime.makeUnsafe(DAY_MS + 24 * HOUR);
              const [first, ...rest] = current.steps;
              const steps: PersonalProject["steps"] = [
                first,
                ...rest.map((entry) =>
                  entry.waitsOnOwner === true ? { ...entry, snoozedUntil } : entry,
                ),
              ];
              world.goals.set(projectId, { ...current, steps });
              return stepsReminded(steps, decided, DateTime.makeUnsafe(DAY_MS)) !== null;
            }),
        }),
      );
      yield* keeper.sweep;
      expect(world.notified).toEqual([]);
      expect(world.goals.get("g1")?.steps[1]?.remindedAt).toBeUndefined();
    }),
  );

  it.effect("settles a goal when one of its tasks ends, and only then", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(DAY_MS);
        const changes = yield* Queue.unbounded<PersonalTask>();
        const world = newWorld([]);
        world.schedulersOff = true;
        const keeper = yield* makeWith(depsFor(world, { taskChanges: Stream.fromQueue(changes) }));
        yield* keeper.start();
        for (const status of ["running", "waiting_for_user", "queued"] as const) {
          yield* Queue.offer(changes, task({ status }));
        }
        yield* Queue.offer(changes, task({ status: "completed", projectId: null }));
        yield* Queue.offer(changes, task({ status: "completed", projectId: undefined }));
        for (const status of ["completed", "failed", "cancelled", "interrupted"] as const) {
          yield* Queue.offer(changes, task({ status }));
        }
        for (let round = 0; round < 50 && world.settled.length < 4; round += 1) {
          yield* Effect.yieldNow;
        }
        expect(world.settled).toEqual(["g1", "g1", "g1", "g1"]);
      }),
    ),
  );

  it.effect("sweeps at start and every five minutes, and not at all with the schedulers off", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DAY_MS);
      const world = newWorld([goal("g1", [{ label: "Build", state: "doing" }])]);
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* makeWith(depsFor(world))).start();
          for (let round = 0; round < 50 && world.settled.length < 1; round += 1) {
            yield* Effect.yieldNow;
          }
          expect(world.settled).toHaveLength(1);
          yield* TestClock.adjust(Duration.minutes(4));
          expect(world.settled).toHaveLength(1);
          yield* TestClock.adjust(Duration.minutes(1));
          for (let round = 0; round < 50 && world.settled.length < 2; round += 1) {
            yield* Effect.yieldNow;
          }
          expect(world.settled).toHaveLength(2);
        }),
      );

      const quiet = newWorld([goal("g1", [{ label: "Build", state: "doing" }])]);
      quiet.schedulersOff = true;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* makeWith(depsFor(quiet))).start();
          yield* TestClock.adjust(Duration.minutes(11));
          expect(quiet.settled).toEqual([]);
        }),
      );
    }),
  );

  it.effect("closes the goals of archived chats once at start, even with the schedulers off", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DAY_MS);
      for (const schedulersOff of [false, true]) {
        const world = newWorld([]);
        world.schedulersOff = schedulersOff;
        const count = { runs: 0 };
        yield* Effect.scoped(
          Effect.gen(function* () {
            const keeper = yield* makeWith(
              depsFor(world, {
                closeArchivedGoals: () =>
                  Effect.sync(() => {
                    count.runs += 1;
                    return 2;
                  }),
              }),
            );
            yield* keeper.start();
            for (let round = 0; round < 50 && count.runs < 1; round += 1) {
              yield* Effect.yieldNow;
            }
            expect(count.runs).toBe(1);
            // Only at start: the five-minute sweep does not repeat it.
            yield* TestClock.adjust(Duration.minutes(11));
            expect(count.runs).toBe(1);
          }),
        );
      }
      // A failing close only logs; the keeper still starts.
      const failing = newWorld([]);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const keeper = yield* makeWith(
            depsFor(failing, {
              closeArchivedGoals: () => Effect.fail(new PersonalTasksError({ message: "db busy" })),
            }),
          );
          yield* keeper.start();
          yield* keeper.closeArchived;
        }),
      );
    }),
  );
});
