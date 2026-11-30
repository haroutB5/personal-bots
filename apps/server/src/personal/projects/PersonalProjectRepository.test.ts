import { PersonalBotId, PersonalProjectId, PersonalTaskId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

const thread = (id: string) => ThreadId.make(id);

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as PersonalProjectRepository from "./PersonalProjectRepository.ts";

const LEAD = PersonalBotId.make("bot-poteto");
const OTHER_LEAD = PersonalBotId.make("bot-cto");
const STEPS = [
  { label: "Build", state: "done" as const },
  { label: "Verify on emulator", state: "doing" as const },
];

const layer = PersonalProjectRepository.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const projectRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly name: string; readonly state: string }>`
    SELECT name, state FROM personal_projects ORDER BY created_at, name
  `;
});

describe("PersonalProjectRepository.update", () => {
  it.effect("a second call with the same name, in any case, updates the one row", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      const first = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Matchday optimisation",
        steps: STEPS,
      });
      const second = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "matchday OPTIMISATION",
        steps: [
          { label: "Build", state: "done" },
          { label: "Verify on emulator", state: "done" },
        ],
      });
      expect(second.projectId).toBe(first.projectId);
      expect(second.name).toBe("Matchday optimisation");
      expect(second.steps.map((step) => step.state)).toEqual(["done", "done"]);
      expect(yield* projectRows).toEqual([{ name: "Matchday optimisation", state: "open" }]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("two leads keep projects of the same name apart", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      const mine = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Kino",
        steps: STEPS,
      });
      const theirs = yield* projects.update({
        leadBotId: OTHER_LEAD,
        threadId: null,
        name: "Kino",
        steps: STEPS,
      });
      expect(theirs.projectId).not.toBe(mine.projectId);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses 9 steps, a create without steps and a close of nothing", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      const nine = Array.from({ length: 9 }, (_, index) => ({
        label: `Step ${index + 1}`,
        state: "todo" as const,
      }));
      const tooMany = yield* Effect.flip(
        projects.update({ leadBotId: LEAD, threadId: null, name: "Big", steps: nine }),
      );
      const noSteps = yield* Effect.flip(
        projects.update({ leadBotId: LEAD, threadId: null, name: "Bare" }),
      );
      const closeNothing = yield* Effect.flip(
        projects.update({ leadBotId: LEAD, threadId: null, name: "Ghost", close: "done" }),
      );
      expect(tooMany.message).toBe("Give 1 to 8 steps.");
      expect(noSteps.message).toBe('Give steps to create the project "Bare".');
      expect(closeNothing.message).toBe(
        'No open project is named "Ghost". This chat has no open projects.',
      );
      expect(yield* projectRows).toEqual([]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("minutesLeft 90 sets dueAt 90 minutes after the call; null clears; absent keeps", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      yield* TestClock.adjust("1 hour");
      const callAt = DateTime.toEpochMillis(yield* DateTime.now);
      const estimated = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "CalTrack Android port",
        steps: STEPS,
        minutesLeft: 90,
      });
      expect(estimated.estimate).not.toBeNull();
      expect(DateTime.toEpochMillis(estimated.estimate!.dueAt)).toBe(callAt + 90 * 60_000);
      expect(DateTime.toEpochMillis(estimated.estimate!.estimatedAt)).toBe(callAt);

      yield* TestClock.adjust("10 minutes");
      const kept = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "CalTrack Android port",
      });
      expect(kept.estimate).toEqual(estimated.estimate);

      const cleared = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "CalTrack Android port",
        minutesLeft: null,
      });
      expect(cleared.estimate).toBeNull();
    }).pipe(Effect.provide(layer)),
  );

  it.effect("close done sets closedAt, keeps it listed 30 days, and frees the name", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      yield* TestClock.adjust("1 day");
      const opened = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "hbots changes",
        steps: STEPS,
      });
      const closeAt = DateTime.toEpochMillis(yield* DateTime.now);
      const closed = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "hbots changes",
        close: "done",
      });
      expect(closed.state.kind).toBe("done");
      expect(closed.state.kind === "done" && DateTime.toEpochMillis(closed.state.closedAt)).toBe(
        closeAt,
      );

      const reopened = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "hbots changes",
        steps: STEPS,
      });
      expect(reopened.projectId).not.toBe(opened.projectId);
      expect((yield* projects.list()).map((project) => project.state.kind).toSorted()).toEqual([
        "done",
        "open",
      ]);

      yield* TestClock.adjust("31 days");
      expect((yield* projects.list()).map((project) => project.projectId)).toEqual([
        reopened.projectId,
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("removeForLead deletes that lead's projects only", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      yield* projects.update({ leadBotId: LEAD, threadId: null, name: "Mine", steps: STEPS });
      yield* projects.update({
        leadBotId: OTHER_LEAD,
        threadId: null,
        name: "Theirs",
        steps: STEPS,
      });
      yield* projects.removeForLead(LEAD);
      expect(yield* projectRows).toEqual([{ name: "Theirs", state: "open" }]);
    }).pipe(Effect.provide(layer)),
  );
});

describe("PersonalProjectRepository.listOpenForChat (1.67.77)", () => {
  it.effect("lists only the open goals of that chat; other chats and no-chat goals stay out", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      const save = (name: string, threadId: ThreadId | null, leadBotId = LEAD) =>
        projects.update({ leadBotId, threadId, name, steps: STEPS });
      yield* save("hbots release", thread("chat-a"));
      yield* save("hbots docs", thread("chat-a"));
      yield* save("Garmin watch face", thread("chat-b"));
      yield* save("Tennis poll", null);
      yield* save("Their goal", thread("chat-a"), OTHER_LEAD);
      yield* projects.update({
        leadBotId: LEAD,
        threadId: thread("chat-a"),
        name: "hbots docs",
        close: "dropped",
      });
      const names = (threadId: string) =>
        projects
          .listOpenForChat({ leadBotId: LEAD, threadId: thread(threadId) })
          .pipe(Effect.map((open) => open.map((project) => project.name)));
      expect(yield* names("chat-a")).toEqual(["hbots release"]);
      expect(yield* names("chat-b")).toEqual(["Garmin watch face"]);
      expect(yield* names("chat-c")).toEqual([]);
      const closeOther = yield* Effect.flip(
        projects.update({
          leadBotId: LEAD,
          threadId: thread("chat-b"),
          name: "Ghost",
          close: "done",
        }),
      );
      expect(closeOther.message).toBe(
        'No open project is named "Ghost". Open projects in this chat: Garmin watch face.',
      );
    }).pipe(Effect.provide(layer)),
  );
});

describe("PersonalProjectRepository history", () => {
  const historyOf = Effect.gen(function* () {
    const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
    const open = yield* projects.findOpen({ leadBotId: LEAD, name: "Kino" });
    if (open === null) return [];
    return yield* projects.history(open.projectId);
  });

  it.effect("a step change adds one entry per moved step and a repeat adds nothing", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Kino",
        steps: [
          { label: "Build", state: "doing" },
          { label: "Verify", state: "todo" },
        ],
      });
      yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Kino",
        steps: [
          { label: "Build", state: "done" },
          { label: "Verify", state: "doing" },
        ],
      });
      const moved = yield* historyOf;
      expect(
        moved.map((entry) => (entry.kind === "step" ? [entry.label, entry.state] : entry.kind)),
      ).toEqual([
        ["Build", "done"],
        ["Verify", "doing"],
      ]);

      yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Kino",
        steps: [
          { label: "Build", state: "done" },
          { label: "Verify", state: "doing" },
        ],
      });
      expect(yield* historyOf).toHaveLength(2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("changed labels add one replanned entry with the new step count", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Kino",
        steps: [
          { label: "Build", state: "doing" },
          { label: "Verify", state: "todo" },
        ],
      });
      yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Kino",
        steps: [
          { label: "Build", state: "doing" },
          { label: "Ship", state: "todo" },
          { label: "Close out", state: "todo" },
        ],
      });
      const history = yield* historyOf;
      expect(history).toHaveLength(1);
      expect(history[0]?.kind).toBe("replanned");
      expect(history[0]?.kind === "replanned" ? history[0].steps : 0).toBe(3);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("45 single-step changes keep the newest 40 entries", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Kino",
        steps: [
          { label: "Build", state: "todo" },
          { label: "Verify", state: "todo" },
        ],
      });
      yield* Effect.forEach(
        Array.from({ length: 45 }, (_, index) => index),
        (index) =>
          projects.update({
            leadBotId: LEAD,
            threadId: null,
            name: "Kino",
            steps: [
              { label: "Build", state: index % 2 === 0 ? "done" : "todo" },
              { label: "Verify", state: "todo" },
            ],
          }),
        { discard: true },
      );
      expect(yield* historyOf).toHaveLength(40);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "why is stored, kept by a later call without it, and cleared by an empty string",
    () => {
      const why = "Harout can't keep up across chats";
      return Effect.gen(function* () {
        const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
        const created = yield* projects.update({
          leadBotId: LEAD,
          threadId: null,
          name: "Kino",
          steps: STEPS,
          why,
        });
        expect(created.why).toBe(why);

        const kept = yield* projects.update({
          leadBotId: LEAD,
          threadId: null,
          name: "Kino",
        });
        expect(kept.why).toBe(why);

        const cleared = yield* projects.update({
          leadBotId: LEAD,
          threadId: null,
          name: "Kino",
          why: "",
        });
        expect(cleared.why).toBeNull();

        const tooLong = yield* Effect.flip(
          projects.update({
            leadBotId: LEAD,
            threadId: null,
            name: "Kino",
            why: "x".repeat(141),
          }),
        );
        expect(tooLong.message).toBe("Keep why to 140 characters.");
      }).pipe(Effect.provide(layer));
    },
  );
});

describe("PersonalProjectRepository.list", () => {
  it.effect("gives each goal its chats: its own chat first, then the newest, 10 at most", () => {
    const insertTask = (input: {
      readonly taskId: string;
      readonly projectId: string;
      readonly threadId: string;
      readonly updatedAt: string;
    }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
            INSERT INTO personal_tasks (
              task_id, root_task_id, bot_id, thread_id, title, objective, status, source,
              idempotency_key, depth, max_depth, max_children, project_id, created_at, updated_at
            )
            VALUES (
              ${input.taskId}, ${input.taskId}, 'bot-builder', ${input.threadId}, 'Task', 'Do it.',
              'running', 'delegation', ${input.taskId}, 1, 3, 5, ${input.projectId},
              '2026-11-15T08:00:00.000Z', ${input.updatedAt}
            )
          `;
      });
    return Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      const busy = yield* projects.update({
        leadBotId: LEAD,
        threadId: thread("thread-lead"),
        name: "Busy goal",
        steps: STEPS,
      });
      const quiet = yield* projects.update({
        leadBotId: LEAD,
        threadId: thread("thread-quiet"),
        name: "Quiet goal",
        steps: STEPS,
      });
      const detached = yield* projects.update({
        leadBotId: OTHER_LEAD,
        threadId: null,
        name: "No lead chat",
        steps: STEPS,
      });
      for (let index = 1; index <= 12; index += 1) {
        const minute = String(index).padStart(2, "0");
        yield* insertTask({
          taskId: `task-${minute}`,
          projectId: busy.projectId,
          threadId: `thread-${minute}`,
          updatedAt: `2026-11-15T10:${minute}:00.000Z`,
        });
      }
      // The lead's own chat also carries a task: it still comes first, once.
      yield* insertTask({
        taskId: "task-lead",
        projectId: busy.projectId,
        threadId: "thread-lead",
        updatedAt: "2026-11-15T09:00:00.000Z",
      });
      yield* insertTask({
        taskId: "task-detached",
        projectId: detached.projectId,
        threadId: "thread-helper",
        updatedAt: "2026-11-15T10:30:00.000Z",
      });

      const listed = yield* projects.list();
      const chatsOf = (projectId: string) =>
        listed.find((entry) => entry.projectId === projectId)?.chats;

      expect(chatsOf(busy.projectId)).toEqual([
        "thread-lead",
        "thread-12",
        "thread-11",
        "thread-10",
        "thread-09",
        "thread-08",
        "thread-07",
        "thread-06",
        "thread-05",
        "thread-04",
      ]);
      expect(chatsOf(quiet.projectId)).toEqual(["thread-quiet"]);
      expect(chatsOf(detached.projectId)).toEqual(["thread-helper"]);
    }).pipe(Effect.provide(layer));
  });
});

describe("PersonalProjectRepository goal waits", () => {
  const WAITING = [
    { label: "Build", state: "done" as const },
    { label: "Test on your phone", state: "doing" as const, waitsOnOwner: true },
    { label: "Ship", state: "todo" as const },
  ];

  const insertTask = (taskId: string, projectId: string, status: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO personal_tasks (
          task_id, root_task_id, bot_id, thread_id, title, objective, status, source,
          idempotency_key, depth, max_depth, max_children, project_id, created_at, updated_at
        )
        VALUES (
          ${taskId}, ${taskId}, 'bot-builder', ${`thread-${taskId}`}, 'Task', 'Do it.',
          ${status}, 'delegation', ${taskId}, 1, 3, 5, ${projectId},
          '2026-11-15T08:00:00.000Z', '2026-11-15T08:00:00.000Z'
        )
      `;
    });

  const setStatus = (taskId: string, status: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE personal_tasks SET status = ${status} WHERE task_id = ${taskId}`;
    });

  const storedRow = (projectId: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly stepsJson: string; readonly updatedAt: string }>`
        SELECT steps_json AS "stepsJson", updated_at AS "updatedAt"
        FROM personal_projects WHERE project_id = ${projectId}
      `;
      return rows[0]!;
    });

  it.effect("keeps when a wait began across the lead's rewrites, and forgets it once done", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      yield* TestClock.adjust("1 hour");
      const began = yield* DateTime.now;
      const created = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "hbots 1.67.70",
        steps: WAITING,
      });
      expect(created.steps[1]).toEqual({
        label: "Test on your phone",
        state: "doing",
        waitsOnOwner: true,
        waitingSince: began,
      });
      // Stored with its time as an ISO string, as the row decodes it.
      expect(JSON.parse((yield* storedRow(created.projectId)).stepsJson)[1]).toEqual({
        label: "Test on your phone",
        state: "doing",
        waitsOnOwner: true,
        waitingSince: DateTime.formatIso(began),
      });

      yield* TestClock.adjust("2 hours");
      const rewritten = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "hbots 1.67.70",
        steps: WAITING,
      });
      expect(rewritten.steps[1]?.waitingSince).toEqual(began);

      const done = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "hbots 1.67.70",
        steps: [WAITING[0]!, { ...WAITING[1]!, state: "done" }, { ...WAITING[2]!, state: "doing" }],
      });
      expect(done.steps[1]).toEqual({ label: "Test on your phone", state: "done" });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("Done finishes the waiting step and Snooze holds the reminder a day", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      yield* TestClock.adjust("1 hour");
      const goal = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Waiting goal",
        steps: WAITING,
      });
      const decided = {
        stepLabel: "Test on your phone",
        waitingSince: goal.steps[1]!.waitingSince!,
      };
      expect(yield* projects.markReminded(goal.projectId, decided)).toBe(true);
      const reminded = yield* projects.get(goal.projectId);
      expect(reminded?.steps[1]?.remindedAt).toBeDefined();

      const snoozed = yield* projects.ownerAction({ projectId: goal.projectId, action: "snooze" });
      const now = yield* DateTime.now;
      expect(snoozed.state.kind).toBe("open");
      expect(snoozed.steps[1]?.snoozedUntil).toEqual(DateTime.add(now, { hours: 24 }));
      expect(snoozed.steps[1]?.remindedAt).toBeUndefined();

      const done = yield* projects.ownerAction({ projectId: goal.projectId, action: "done" });
      expect(done.state.kind).toBe("open");
      expect(done.steps.map((step) => step.state)).toEqual(["done", "done", "todo"]);
      expect(done.steps[1]).toEqual({ label: "Test on your phone", state: "done" });
      const history = yield* projects.history(goal.projectId);
      expect(history[0]).toMatchObject({
        kind: "step",
        label: "Test on your phone",
        state: "done",
      });

      const refused = yield* projects
        .ownerAction({ projectId: goal.projectId, action: "snooze" })
        .pipe(Effect.flip);
      expect(refused.message).toBe("Nothing in this goal waits on you.");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a repeated Done for the same step changes nothing more", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      const goal = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Repeated done",
        steps: WAITING,
      });
      const input = {
        projectId: goal.projectId,
        action: "done" as const,
        stepLabel: "Test on your phone",
      };
      const first = yield* projects.ownerAction(input);
      expect(first.steps.map((step) => step.state)).toEqual(["done", "done", "todo"]);
      const historyAfterFirst = yield* projects.history(goal.projectId);
      // The retry of a tap that already went through: the goal as it is, Ship untouched.
      const again = yield* projects.ownerAction(input);
      expect(again.state.kind).toBe("open");
      expect(again.steps).toEqual(first.steps);
      expect(yield* projects.history(goal.projectId)).toEqual(historyAfterFirst);
      const snoozeLate = yield* projects.ownerAction({ ...input, action: "snooze" });
      expect(snoozeLate.steps).toEqual(first.steps);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("Drop closes the goal, and a closed or missing goal refuses the owner", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      const goal = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Dropped goal",
        steps: WAITING,
      });
      const dropped = yield* projects.ownerAction({ projectId: goal.projectId, action: "drop" });
      expect(dropped.state.kind).toBe("dropped");
      expect(yield* projects.findOpen({ leadBotId: LEAD, name: "Dropped goal" })).toBeNull();

      const again = yield* projects
        .ownerAction({ projectId: goal.projectId, action: "done" })
        .pipe(Effect.flip);
      expect(again.message).toBe('The goal "Dropped goal" is already closed.');
      const gone = yield* projects
        .ownerAction({
          projectId: PersonalProjectId.make("missing"),
          action: "drop",
        })
        .pipe(Effect.flip);
      expect(gone.message).toBe("That goal is gone.");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a reminder is recorded without counting as activity on the goal", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      const goal = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Quiet reminder",
        steps: WAITING,
      });
      const before = (yield* storedRow(goal.projectId)).updatedAt;
      yield* TestClock.adjust("5 hours");
      const decided = {
        stepLabel: "Test on your phone",
        waitingSince: goal.steps[1]!.waitingSince!,
      };
      expect(yield* projects.markReminded(goal.projectId, decided)).toBe(true);
      const after = yield* storedRow(goal.projectId);
      expect(after.updatedAt).toBe(before);
      expect(JSON.parse(after.stepsJson)[1].remindedAt).toBe(
        DateTime.formatIso(yield* DateTime.now),
      );
      // One reminder per wait: a second record is refused.
      expect(yield* projects.markReminded(goal.projectId, decided)).toBe(false);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a Snooze tapped after the sweep decided a reminder wins: nothing is recorded", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      const goal = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Snooze race",
        steps: WAITING,
      });
      yield* TestClock.adjust("5 hours");
      // The sweep read the goal and decided to remind; the owner snoozes before it writes.
      const decided = {
        stepLabel: "Test on your phone",
        waitingSince: goal.steps[1]!.waitingSince!,
      };
      const snoozed = yield* projects.ownerAction({ projectId: goal.projectId, action: "snooze" });
      expect(yield* projects.markReminded(goal.projectId, decided)).toBe(false);
      const stored = yield* projects.get(goal.projectId);
      expect(stored?.steps[1]?.remindedAt).toBeUndefined();
      expect(stored?.steps[1]?.snoozedUntil).toEqual(snoozed.steps[1]?.snoozedUntil);
      // Done meanwhile: the wait is over, so there is nothing to remind about.
      yield* projects.ownerAction({ projectId: goal.projectId, action: "done" });
      expect(yield* projects.markReminded(goal.projectId, decided)).toBe(false);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("settle closes a one-task goal once the request and its helpers finish", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      const goal = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Build the APK",
        steps: [{ label: "Build the APK", state: "doing", taskId: "task-root" }],
      });
      yield* insertTask("task-root", goal.projectId, "running");
      yield* insertTask("task-child", goal.projectId, "running");
      expect(yield* projects.settle(goal.projectId)).toBeNull();

      yield* setStatus("task-root", "completed");
      const ticked = yield* projects.settle(goal.projectId);
      expect(ticked?.state.kind).toBe("open");
      expect(ticked?.steps[0]).toEqual({
        label: "Build the APK",
        state: "done",
        taskId: "task-root",
      });

      yield* setStatus("task-child", "completed");
      const closed = yield* projects.settle(goal.projectId);
      expect(closed?.state.kind).toBe("done");
      // A closed goal is left alone.
      expect(yield* projects.settle(goal.projectId)).toBeNull();
    }).pipe(Effect.provide(layer)),
  );

  it.effect("settle leaves a goal the lead planned open, and a missing goal is nothing", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      const goal = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Planned goal",
        steps: [{ label: "Build", state: "done" }],
      });
      yield* insertTask("task-planned", goal.projectId, "completed");
      expect(yield* projects.settle(goal.projectId)).toBeNull();
      expect((yield* projects.get(goal.projectId))?.state.kind).toBe("open");
      expect(yield* projects.settle(PersonalProjectId.make("missing"))).toBeNull();
    }).pipe(Effect.provide(layer)),
  );
});

describe("PersonalProjectRepository closing rules (1.67.76)", () => {
  const insertTask = (taskId: string, projectId: string | null, status: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO personal_tasks (
          task_id, root_task_id, bot_id, thread_id, title, objective, status, source,
          idempotency_key, depth, max_depth, max_children, project_id, created_at, updated_at
        )
        VALUES (
          ${taskId}, ${taskId}, 'bot-builder', ${`thread-${taskId}`}, 'Task', 'Do it.',
          ${status}, 'delegation', ${taskId}, 1, 3, 5, ${projectId},
          '2026-11-15T08:00:00.000Z', '2026-11-15T08:00:00.000Z'
        )
      `;
    });

  const setStatus = (taskId: string, status: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE personal_tasks SET status = ${status} WHERE task_id = ${taskId}`;
    });

  const chat = (
    threadId: string,
    archivedAt: string | null,
    autoArchivedAt: string | null = null,
  ) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT OR IGNORE INTO personal_bots (
          bot_id, name, description, instructions, avatar_shape, avatar_color,
          model_selection_json, enabled, sort_order, created_at, updated_at
        )
        VALUES (
          ${LEAD}, 'Lead', '', '', 'blob', '#000000', '{}', 1, 0,
          '2026-11-15T08:00:00.000Z', '2026-11-15T08:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO personal_bot_threads (
          thread_id, bot_id, created_at, archived_at, auto_archived_at
        )
        VALUES (${threadId}, ${LEAD}, '2026-11-15T08:00:00.000Z', ${archivedAt}, ${autoArchivedAt})
      `;
    });

  it.effect("close done is refused while a linked task is running or queued; dropped is not", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      const goal = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Matchday basketball",
        steps: [{ label: "Build", state: "done" }],
      });
      yield* insertTask("9cfc0c8f-running", goal.projectId, "running");
      yield* insertTask("queued-task", goal.projectId, "queued");
      yield* insertTask("done-task", goal.projectId, "completed");

      const refused = yield* Effect.flip(
        projects.update({
          leadBotId: LEAD,
          threadId: null,
          name: "Matchday basketball",
          close: "done",
        }),
      );
      expect(refused.message).toBe(
        'The goal "Matchday basketball" still has 2 tasks running or queued: 9cfc0c8f (running), queued-t (queued). Close it as done once they finish, or close it as dropped.',
      );
      expect((yield* projects.get(goal.projectId))?.state.kind).toBe("open");

      // Waiting on the user still counts as unfinished.
      yield* setStatus("9cfc0c8f-running", "waiting_for_user");
      yield* setStatus("queued-task", "completed");
      const stillRefused = yield* Effect.flip(
        projects.update({
          leadBotId: LEAD,
          threadId: null,
          name: "matchday basketball",
          close: "done",
        }),
      );
      expect(stillRefused.message).toContain(
        "still has 1 task running or queued: 9cfc0c8f (waiting for user)",
      );

      // The caller's own running task (the lead's chat) does not hold it back.
      const ownTask = yield* Effect.flip(
        projects.update({
          leadBotId: LEAD,
          threadId: null,
          name: "Matchday basketball",
          close: "done",
          exceptTaskId: PersonalTaskId.make("queued-task"),
        }),
      );
      expect(ownTask.message).toContain("9cfc0c8f (waiting for user)");
      yield* setStatus("9cfc0c8f-running", "completed");
      yield* setStatus("queued-task", "running");
      expect((yield* projects.get(goal.projectId))?.state.kind).toBe("open");
      const done = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Matchday basketball",
        close: "done",
        exceptTaskId: PersonalTaskId.make("queued-task"),
      });
      expect(done.state.kind).toBe("done");

      const other = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Stopped goal",
        steps: [{ label: "Build", state: "doing" }],
      });
      yield* insertTask("still-running", other.projectId, "running");
      const dropped = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "Stopped goal",
        close: "dropped",
      });
      expect(dropped.state.kind).toBe("dropped");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("the start sweep closes open goals of archived chats only, and is idempotent", () =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      yield* chat("thread-archived", "2026-11-29T10:00:00.000Z");
      yield* chat("thread-open", null);
      yield* chat("thread-auto", "2026-11-29T10:00:00.000Z", "2026-11-29T10:00:00.000Z");
      const finished = yield* projects.update({
        leadBotId: LEAD,
        threadId: thread("thread-archived"),
        name: "Finished",
        steps: [{ label: "Ship", state: "done" }],
      });
      const overdue = yield* projects.update({
        leadBotId: LEAD,
        threadId: thread("thread-archived"),
        name: "Garmin UK Transit Nav",
        steps: [{ label: "Build", state: "doing" }],
        minutesLeft: 5,
      });
      const doneButRunning = yield* projects.update({
        leadBotId: LEAD,
        threadId: thread("thread-archived"),
        name: "Steps done, task runs",
        steps: [{ label: "Ship", state: "done" }],
      });
      yield* insertTask("late-task", doneButRunning.projectId, "running");
      const live = yield* projects.update({
        leadBotId: LEAD,
        threadId: thread("thread-open"),
        name: "Live chat goal",
        steps: [{ label: "Build", state: "doing" }],
      });
      // A task chat the sweep auto-archived: the lead may have moved on, the goal stays.
      const onTaskChat = yield* projects.update({
        leadBotId: LEAD,
        threadId: thread("thread-auto"),
        name: "Last updated from a task chat",
        steps: [{ label: "Build", state: "doing" }],
      });
      const noChat = yield* projects.update({
        leadBotId: LEAD,
        threadId: null,
        name: "No chat goal",
        steps: [{ label: "Build", state: "doing" }],
      });

      const closed = yield* projects.closeForArchivedChats();
      expect(closed.map((goal) => `${goal.name}:${goal.state}`).toSorted()).toEqual([
        "Finished:done",
        "Garmin UK Transit Nav:dropped",
        "Steps done, task runs:dropped",
      ]);
      const stateOf = (projectId: PersonalProjectId) =>
        projects.get(projectId).pipe(Effect.map((goal) => goal?.state.kind));
      expect(yield* stateOf(finished.projectId)).toBe("done");
      expect(yield* stateOf(overdue.projectId)).toBe("dropped");
      expect(yield* stateOf(doneButRunning.projectId)).toBe("dropped");
      expect(yield* stateOf(live.projectId)).toBe("open");
      expect(yield* stateOf(noChat.projectId)).toBe("open");
      expect(yield* stateOf(onTaskChat.projectId)).toBe("open");

      // A second run (the next start) finds nothing and changes nothing.
      const before = yield* projects.get(overdue.projectId);
      expect(yield* projects.closeForArchivedChats()).toEqual([]);
      expect(yield* projects.get(overdue.projectId)).toEqual(before);
      // Auto-archived once, unarchived by hand (auto_archived_at stays), then archived by hand:
      // that chat's own close still closes its goal.
      expect(
        (yield* projects.closeForArchivedChats({ threadId: thread("thread-auto") })).map(
          (goal) => goal.name,
        ),
      ).toEqual(["Last updated from a task chat"]);
      // One chat only: another archived chat's goals are left for the sweep.
      expect(yield* projects.closeForArchivedChats({ threadId: thread("thread-open") })).toEqual(
        [],
      );
    }).pipe(Effect.provide(layer)),
  );
});
