import {
  EnvironmentId,
  PersonalBotId,
  PersonalTasksError,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";

import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import { PersonalEngine } from "../../../personal/engine/PersonalEngine.ts";
import { PersonalBotRepository } from "../../../personal/PersonalBotRepository.ts";
import { PersonalBrowser } from "../../../personal/browser/PersonalBrowser.ts";
import { PersonalGroupService } from "../../../personal/groups/PersonalGroupService.ts";
import { PersonalLeadBotService } from "../../../personal/leadBots/PersonalLeadBotService.ts";
import * as PersonalProjectRepository from "../../../personal/projects/PersonalProjectRepository.ts";
import { PersonalLoginRequestService } from "../../../personal/secrets/PersonalLoginRequestService.ts";
import { PersonalLoginService } from "../../../personal/secrets/PersonalLoginService.ts";
import { PersonalSecretService } from "../../../personal/secrets/PersonalSecretService.ts";
import {
  PersonalTaskService,
  type PersonalTaskDelegateInput,
} from "../../../personal/tasks/PersonalTaskService.ts";
import { mcpThreadScope } from "../../../personal/testing/mcpThreadScope.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";
import { BotsToolkitHandlersLive } from "./handlers.ts";
import { BotsToolkit } from "./tools.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const LEAD = PersonalBotId.make("bot-poteto");
const BUILDER = PersonalBotId.make("bot-builder");
const THREAD = ThreadId.make("thread-lead");

const STEPS = [
  { label: "Build", state: "done" as const },
  { label: "Verify on emulator", state: "doing" as const },
  { label: "Release", state: "todo" as const },
];

const SCOUT = PersonalBotId.make("bot-scout");

/** A task as the handler reads it from list/get: only the fields it uses. */
interface FakeTask {
  readonly taskId: string;
  readonly botId: PersonalBotId;
  readonly status: string;
  projectId: string | null;
}

function harness(input: {
  readonly lead: boolean;
  readonly requestProjectId?: string;
  readonly delegateFails?: boolean;
  readonly tasks?: ReadonlyArray<FakeTask>;
  /** The task the lead's own chat runs, as taskForThread finds it. */
  readonly leadTask?: string;
}) {
  const delegated: Array<PersonalTaskDelegateInput> = [];
  const store = new Map((input.tasks ?? []).map((task) => [task.taskId, task]));
  const linked: Array<{ readonly taskId: string; readonly replaceClosed: boolean }> = [];
  const terminal = new Set(["completed", "failed", "interrupted", "cancelled"]);
  // The request's goal as stored; the caller's snapshot of it is taken before any link.
  let requestProjectId: string | null = input.requestProjectId ?? null;
  const snapshot = requestProjectId;
  const bot = (botId: PersonalBotId, name: string, lead: boolean, team = "pstack") =>
    ({ botId, name, lead, enabled: true, team, deletedAt: null }) as never;
  const layer = BotsToolkitHandlersLive.pipe(
    Layer.provide(
      Layer.mock(PersonalTaskService)({
        resolveCallerTask: () =>
          Effect.succeed({ taskId: "task-lead", projectId: snapshot } as never),
        taskForThread: () =>
          Effect.succeed(
            input.leadTask === undefined
              ? Option.none()
              : Option.some({ taskId: input.leadTask } as never),
          ),
        get: ({ taskId }) => {
          const task = store.get(taskId);
          if (task !== undefined) return Effect.succeed({ task } as never);
          return input.tasks === undefined
            ? Effect.succeed({
                task: { taskId: "task-lead", projectId: requestProjectId },
              } as never)
            : Effect.fail(new PersonalTasksError({ message: "No such task." }));
        },
        list: () =>
          Effect.succeed({
            tasks: [...store.values()].filter((task) => !terminal.has(task.status)),
          } as never),
        linkProject: ({ taskId, projectId, replaceClosed }) =>
          Effect.sync(() => {
            linked.push({ taskId, replaceClosed: replaceClosed === true });
            const task = store.get(taskId);
            if (task !== undefined) task.projectId = projectId;
          }),
        delegate: (request) =>
          Effect.suspend(() => {
            if (input.delegateFails === true) {
              return Effect.fail(new PersonalTasksError({ message: "Builder was removed." }));
            }
            delegated.push(request);
            // As the task service does: a goal given links the request when it has none.
            if (request.projectId !== undefined && requestProjectId === null) {
              requestProjectId = request.projectId;
            }
            return Effect.succeed({ taskId: "task-child", status: "queued" } as never);
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(PersonalBotRepository)({
        getThreadLink: () => Effect.succeed(Option.some({ botId: LEAD } as never)),
        getBotById: () => Effect.succeed(Option.some(bot(LEAD, "Poteto", input.lead))),
        listBots: () =>
          Effect.succeed([
            bot(LEAD, "Poteto", input.lead),
            bot(BUILDER, "Builder", false),
            bot(SCOUT, "Scout", false, "other"),
          ]),
      }),
    ),
    Layer.provide(Layer.mock(PersonalSecretService)({})),
    Layer.provide(Layer.mock(PersonalLoginService)({})),
    Layer.provide(Layer.mock(PersonalLoginRequestService)({})),
    Layer.provide(
      Layer.mock(PersonalEngine)({
        getThread: () =>
          Effect.succeed(Option.some({ session: { activeTurnId: "turn" } } as never)),
        latestUserMessage: () => Effect.succeed(Option.none()),
      }),
    ),
    Layer.provide(Layer.mock(PersonalBrowser)({})),
    Layer.provide(
      Layer.mock(PersonalGroupService)({
        groupNameForMemberThread: () => Effect.succeed(Option.none()),
      }),
    ),
    Layer.provide(Layer.mock(PersonalLeadBotService)({})),
    Layer.provideMerge(PersonalProjectRepository.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );
  const call = (tool: "update_project" | "delegate_task", params: unknown) =>
    Effect.gen(function* () {
      const toolkit = yield* BotsToolkit;
      const results = yield* toolkit
        .handle(tool, params as never)
        .pipe(Stream.unwrap, Stream.runCollect);
      return encode(results);
    });
  const run = <A, E>(
    effect: Effect.Effect<A, E, Layer.Success<typeof layer> | McpInvocationContext>,
  ) =>
    effect.pipe(
      Effect.provide(layer),
      Effect.provideService(
        McpInvocationContext,
        mcpThreadScope({
          environmentId: EnvironmentId.make("env"),
          threadId: THREAD,
          providerSessionId: "session",
          providerInstanceId: ProviderInstanceId.make("codex"),
          capabilities: new Set(["bots" as const]),
          issuedAt: 1,
        }),
      ),
    );
  return { delegated, linked, store, run, call };
}

describe("update_project", () => {
  it.effect("refuses a bot that is not a team lead", () => {
    const { run, call } = harness({ lead: false });
    return run(
      Effect.gen(function* () {
        const refusal = yield* Effect.flip(
          call("update_project", { name: "Matchday optimisation", steps: STEPS }),
        );
        expect(refusal).toMatchObject({ reason: "Only a team lead keeps projects." });
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql`SELECT project_id FROM personal_projects`;
        expect(rows).toHaveLength(0);
      }),
    );
  });

  it.effect("the same call twice keeps one project", () => {
    const { run, call } = harness({ lead: true });
    return run(
      Effect.gen(function* () {
        const params = { name: "Matchday optimisation", steps: STEPS, minutesLeft: 120 };
        yield* call("update_project", params);
        const second = yield* call("update_project", params);
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly name: string }>`
          SELECT name FROM personal_projects WHERE lead_bot_id = ${LEAD}
        `;
        expect(rows).toEqual([{ name: "Matchday optimisation" }]);
        expect(second).toContain("Matchday optimisation: step 2 of 3 (Verify on emulator)");
        expect(second).toContain("about 2 h left");
      }),
    );
  });

  it.effect("why is stored, kept when left out and cleared by an empty string", () => {
    const { run, call } = harness({ lead: true });
    return run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const why = () =>
          sql<{ readonly why: string | null }>`
            SELECT why FROM personal_projects WHERE lead_bot_id = ${LEAD}
          `.pipe(Effect.map((rows) => rows[0]?.why ?? null));
        yield* call("update_project", { name: "Kino", steps: STEPS, why: "Why it matters" });
        expect(yield* why()).toBe("Why it matters");
        yield* call("update_project", { name: "Kino" });
        expect(yield* why()).toBe("Why it matters");
        yield* call("update_project", { name: "Kino", why: "" });
        expect(yield* why()).toBeNull();
      }),
    );
  });
});

describe("update_project and delegate_task name only this chat's goals (1.67.77)", () => {
  it.effect("openProjects and an unknown name's error leave out goals of other chats", () => {
    const { run, call } = harness({ lead: true });
    return run(
      Effect.gen(function* () {
        const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
        yield* projects.update({
          leadBotId: LEAD,
          threadId: ThreadId.make("thread-garmin"),
          name: "Garmin watch face",
          steps: STEPS,
        });
        yield* projects.update({ leadBotId: LEAD, threadId: null, name: "Tennis", steps: STEPS });
        yield* call("update_project", { name: "hbots release", steps: STEPS });
        const result = yield* call("update_project", { name: "hbots docs", steps: STEPS });
        const listed = /"openProjects":(\[[^\]]*\])/.exec(result)?.[1];
        expect((JSON.parse(listed ?? "null") as Array<string>).toSorted()).toEqual([
          "hbots docs",
          "hbots release",
        ]);
        expect(result).not.toContain("Garmin");
        expect(result).not.toContain("Tennis");
        const refusal = yield* Effect.flip(
          call("delegate_task", {
            targetBot: "Builder",
            objective: "Port the settings screen.",
            project: "Kino",
          }),
        );
        const reason = (refusal as { readonly reason: string }).reason;
        expect(reason).toContain("Open projects in this chat: ");
        expect(reason).toContain("hbots docs");
        expect(reason).toContain("hbots release");
        expect(reason).not.toContain("Garmin");
        expect(reason).not.toContain("Tennis");
        // A goal of another chat is still reachable by its name.
        const joined = yield* call("delegate_task", {
          targetBot: "Builder",
          objective: "Ship the face.",
          project: "Garmin watch face",
        });
        expect(joined).toContain("task-child");
      }),
    );
  });
});

describe("update_project close done (1.67.76)", () => {
  it.effect("the lead's own running task does not hold back done; another task does", () => {
    const { run, call } = harness({ lead: true, leadTask: "task-lead-chat" });
    return run(
      Effect.gen(function* () {
        yield* call("update_project", { name: "Kino", steps: STEPS });
        const sql = yield* SqlClient.SqlClient;
        const insert = (taskId: string, status: string) => sql`
          INSERT INTO personal_tasks (
            task_id, root_task_id, bot_id, thread_id, title, objective, status, source,
            idempotency_key, depth, max_depth, max_children, project_id, created_at, updated_at
          )
          SELECT ${taskId}, ${taskId}, 'bot-builder', ${`thread-${taskId}`}, 'Task', 'Do it.',
            ${status}, 'delegation', ${taskId}, 1, 3, 5, project_id,
            '2026-11-15T08:00:00.000Z', '2026-11-15T08:00:00.000Z'
          FROM personal_projects WHERE name = 'Kino'
        `;
        yield* insert("task-lead-chat", "running");
        yield* insert("task-builder", "running");
        const refused = yield* Effect.flip(call("update_project", { name: "Kino", close: "done" }));
        expect(JSON.stringify(refused)).toContain("still has 1 task running or queued: task-bui");
        yield* sql`UPDATE personal_tasks SET status = 'completed' WHERE task_id = 'task-builder'`;
        const done = yield* call("update_project", { name: "Kino", close: "done" });
        expect(done).not.toContain("still has");
        const rows = yield* sql<{ readonly state: string }>`
          SELECT state FROM personal_projects WHERE name = 'Kino'
        `;
        expect(rows).toEqual([{ state: "done" }]);
      }),
    );
  });
});

describe("update_project taskIds (1.67.76)", () => {
  const tasks = (): ReadonlyArray<FakeTask> => [
    { taskId: "task-other-chat", botId: BUILDER, status: "running", projectId: null },
    { taskId: "task-queued", botId: BUILDER, status: "queued", projectId: null },
    { taskId: "task-finished", botId: BUILDER, status: "completed", projectId: null },
    { taskId: "task-scout", botId: SCOUT, status: "running", projectId: null },
  ];
  const projectIdOf = (name: string) =>
    Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      return (yield* projects.findOpen({ leadBotId: LEAD, name }))?.projectId ?? null;
    });

  it.effect("links unfinished tasks of the lead's team from other chats", () => {
    const { run, call, linked, store } = harness({ lead: true, tasks: tasks() });
    return run(
      Effect.gen(function* () {
        yield* call("update_project", {
          name: "Matchday basketball",
          steps: STEPS,
          taskIds: ["task-other-chat", "task-queued", "task-other-chat"],
        });
        const goal = yield* projectIdOf("Matchday basketball");
        expect(linked).toEqual([
          { taskId: "task-other-chat", replaceClosed: true },
          { taskId: "task-queued", replaceClosed: true },
        ]);
        expect(store.get("task-other-chat")?.projectId).toBe(goal);
        // Naming them again on the same goal is fine.
        yield* call("update_project", { name: "matchday BASKETBALL", taskIds: ["task-queued"] });
        expect(linked).toHaveLength(3);
      }),
    );
  });

  it.effect(
    "refuses another team's task, a finished task and an unknown id, writing nothing",
    () => {
      const { run, call, linked } = harness({ lead: true, tasks: tasks() });
      return run(
        Effect.gen(function* () {
          const otherTeam = yield* Effect.flip(
            call("update_project", { name: "Goal A", steps: STEPS, taskIds: ["task-scout"] }),
          );
          expect(otherTeam).toMatchObject({
            reason:
              "Task task-scout is not an unfinished task of a bot on your team. Find your team's tasks with list_tasks.",
          });
          const finished = yield* Effect.flip(
            call("update_project", {
              name: "Goal A",
              steps: STEPS,
              taskIds: ["task-other-chat", "task-finished"],
            }),
          );
          expect(finished).toMatchObject({
            reason:
              "Task task-finished has already ended (completed). Only unfinished tasks join a goal.",
          });
          const unknown = yield* Effect.flip(
            call("update_project", { name: "Goal A", steps: STEPS, taskIds: ["task-nope"] }),
          );
          expect((unknown as { readonly reason: string }).reason).toContain(
            "Task task-nope is not an unfinished task",
          );
          expect(linked).toEqual([]);
          expect(yield* projectIdOf("Goal A")).toBeNull();
        }),
      );
    },
  );

  it.effect("refuses a task already in another open goal, and taskIds with a close", () => {
    const { run, call, linked } = harness({ lead: true, tasks: tasks() });
    return run(
      Effect.gen(function* () {
        yield* call("update_project", { name: "First", steps: STEPS, taskIds: ["task-queued"] });
        const moved = yield* Effect.flip(
          call("update_project", { name: "Second", steps: STEPS, taskIds: ["task-queued"] }),
        );
        expect(moved).toMatchObject({
          reason:
            'Task task-queued is already in your open goal "First". Close that goal first, or leave the task there.',
        });
        const closing = yield* Effect.flip(
          call("update_project", { name: "First", close: "dropped", taskIds: ["task-other-chat"] }),
        );
        expect(closing).toMatchObject({
          reason: "Attach tasks to an open goal: leave out taskIds when you close it.",
        });
        expect(linked.map((entry) => entry.taskId)).toEqual(["task-queued"]);
      }),
    );
  });

  it.effect("a task whose goal was closed moves into the new goal", () => {
    const { run, call, linked, store } = harness({ lead: true, tasks: tasks() });
    return run(
      Effect.gen(function* () {
        yield* call("update_project", { name: "Closed early", steps: STEPS });
        const closedGoal = yield* projectIdOf("Closed early");
        store.get("task-other-chat")!.projectId = closedGoal;
        yield* call("update_project", { name: "Closed early", close: "dropped" });
        yield* call("update_project", {
          name: "Matchday basketball",
          steps: STEPS,
          taskIds: ["task-other-chat"],
        });
        expect(linked).toEqual([{ taskId: "task-other-chat", replaceClosed: true }]);
        expect(store.get("task-other-chat")?.projectId).toBe(
          yield* projectIdOf("Matchday basketball"),
        );
      }),
    );
  });
});

describe("delegate_task with a project", () => {
  it.effect("passes the open project's id to the child", () => {
    const { run, call, delegated } = harness({ lead: true });
    return run(
      Effect.gen(function* () {
        yield* call("update_project", { name: "CalTrack Android port", steps: STEPS });
        const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
        const project = yield* projects.findOpen({
          leadBotId: LEAD,
          name: "caltrack android port",
        });
        yield* call("delegate_task", {
          targetBot: "Builder",
          objective: "Port the settings screen.",
          project: "CALTRACK android PORT",
        });
        expect(delegated.map((entry) => entry.projectId)).toEqual([project?.projectId]);
      }),
    );
  });

  it.effect("an unknown name is an error that lists the open names", () => {
    const { run, call, delegated } = harness({ lead: true });
    return run(
      Effect.gen(function* () {
        yield* call("update_project", { name: "Matchday optimisation", steps: STEPS });
        yield* call("update_project", { name: "hbots changes", steps: STEPS });
        const refusal = yield* Effect.flip(
          call("delegate_task", {
            targetBot: "Builder",
            objective: "Port the settings screen.",
            project: "Kino",
          }),
        );
        const reason = (refusal as { readonly reason: string }).reason;
        expect(reason).toContain('No open project is named "Kino"');
        expect(reason).toContain("Matchday optimisation");
        expect(reason).toContain("hbots changes");
        expect(delegated).toHaveLength(0);
      }),
    );
  });
});

describe("delegate_task without a project", () => {
  const goals = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      readonly projectId: string;
      readonly name: string;
      readonly state: string;
      readonly stepsJson: string;
    }>`
      SELECT project_id AS "projectId", name, state, steps_json AS "stepsJson"
      FROM personal_projects ORDER BY created_at, name
    `;
    return rows.map((row) => ({ ...row, steps: JSON.parse(row.stepsJson) as unknown }));
  });

  it.effect("a lead's delegation makes a one-task goal named after the task", () => {
    const { run, call, delegated } = harness({ lead: true });
    return run(
      Effect.gen(function* () {
        yield* call("delegate_task", {
          targetBot: "Builder",
          title: "Build the 1.67.70 APK",
          objective: "Build and stage the APK.",
        });
        const [goal, ...others] = yield* goals;
        expect(others).toEqual([]);
        expect(goal).toMatchObject({
          name: "Build the 1.67.70 APK",
          state: "open",
          steps: [{ label: "Build the 1.67.70 APK", state: "doing", taskId: "task-lead" }],
        });
        expect(delegated.map((entry) => entry.projectId)).toEqual([goal?.projectId]);
      }),
    );
  });

  it.effect("more delegations of the same request join its goal, side by side too", () => {
    const { run, call, delegated } = harness({ lead: true });
    return run(
      Effect.gen(function* () {
        yield* Effect.all(
          [
            call("delegate_task", { targetBot: "Builder", objective: "Build the APK." }),
            call("delegate_task", { targetBot: "Builder", objective: "Write the handoff." }),
          ],
          { concurrency: 2 },
        );
        const rows = yield* goals;
        expect(rows).toHaveLength(1);
        // The second inherits the goal from the request it was handed out from.
        expect(delegated.map((entry) => entry.projectId)).toEqual([rows[0]?.projectId, undefined]);
      }),
    );
  });

  it.effect("joins the lead's open goal of that name without changing its steps", () => {
    const { run, call, delegated } = harness({ lead: true });
    return run(
      Effect.gen(function* () {
        yield* call("update_project", { name: "Port the settings screen", steps: STEPS });
        yield* call("delegate_task", {
          targetBot: "Builder",
          objective: "Port the settings screen\nKeep the layout.",
        });
        const rows = yield* goals;
        expect(rows).toHaveLength(1);
        expect(rows[0]?.steps).toEqual(STEPS);
        expect(delegated.map((entry) => entry.projectId)).toEqual([rows[0]?.projectId]);
      }),
    );
  });

  // A row in personal_tasks, as the task service stores a task linked to a goal.
  const linkedTask = (taskId: string, projectId: string, status: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO personal_tasks (
          task_id, root_task_id, bot_id, thread_id, title, objective, status, source,
          idempotency_key, depth, max_depth, max_children, project_id, created_at, updated_at
        )
        VALUES (
          ${taskId}, ${taskId}, 'bot-poteto', ${`thread-${taskId}`}, 'Build it.', 'Build it.',
          ${status}, 'user', ${taskId}, 0, 3, 5, ${projectId},
          '2026-11-29T08:00:00.000Z', '2026-11-29T08:00:00.000Z'
        )
      `;
    });

  it.effect("a later request's delegation of that title skips a goal whose work is over", () => {
    const { run, call, delegated } = harness({ lead: true });
    return run(
      Effect.gen(function* () {
        const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
        // An earlier request's auto-goal: its request failed and its helper was cancelled.
        const stale = yield* projects.update({
          leadBotId: LEAD,
          threadId: THREAD,
          name: "Build it.",
          steps: [{ label: "Build it.", state: "doing", taskId: "task-old" }],
        });
        yield* linkedTask("task-old", stale.projectId, "failed");
        yield* linkedTask("task-old-child", stale.projectId, "cancelled");
        yield* call("delegate_task", { targetBot: "Builder", objective: "Build it." });
        const rows = yield* goals;
        expect(rows.map((row) => [row.projectId === stale.projectId, row.state])).toEqual([
          [true, "dropped"],
          [false, "open"],
        ]);
        expect(rows[1]?.steps).toEqual([
          { label: "Build it.", state: "doing", taskId: "task-lead" },
        ]);
        expect(delegated.map((entry) => entry.projectId)).toEqual([rows[1]?.projectId]);
      }),
    );
  });

  it.effect("a later request's delegation of that title joins a goal whose work still runs", () => {
    const { run, call, delegated } = harness({ lead: true });
    return run(
      Effect.gen(function* () {
        const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
        const live = yield* projects.update({
          leadBotId: LEAD,
          threadId: THREAD,
          name: "Build it.",
          steps: [{ label: "Build it.", state: "doing", taskId: "task-old" }],
        });
        yield* linkedTask("task-old", live.projectId, "running");
        yield* call("delegate_task", { targetBot: "Builder", objective: "Build it." });
        const rows = yield* goals;
        expect(rows.map((row) => row.state)).toEqual(["open"]);
        expect(delegated.map((entry) => entry.projectId)).toEqual([live.projectId]);
      }),
    );
  });

  it.effect("makes none for a non-lead or a request that already has a goal", () =>
    Effect.gen(function* () {
      const member = harness({ lead: false });
      yield* member.run(
        Effect.gen(function* () {
          yield* member.call("delegate_task", { targetBot: "Builder", objective: "Build it." });
          expect(yield* goals).toEqual([]);
          expect(member.delegated.map((entry) => entry.projectId)).toEqual([undefined]);
        }),
      );
      const linked = harness({ lead: true, requestProjectId: "project-existing" });
      yield* linked.run(
        Effect.gen(function* () {
          yield* linked.call("delegate_task", { targetBot: "Builder", objective: "Build it." });
          expect(yield* goals).toEqual([]);
          expect(linked.delegated.map((entry) => entry.projectId)).toEqual([undefined]);
        }),
      );
    }),
  );

  it.effect("a delegation that fails drops the goal it made", () => {
    const { run, call } = harness({ lead: true, delegateFails: true });
    return run(
      Effect.gen(function* () {
        const refusal = yield* Effect.flip(
          call("delegate_task", { targetBot: "Builder", objective: "Build it." }),
        );
        expect(refusal).toMatchObject({ reason: "Builder was removed." });
        expect((yield* goals).map((row) => [row.name, row.state])).toEqual([
          ["Build it.", "dropped"],
        ]);
      }),
    );
  });
});

describe("update_project waitsOnYou", () => {
  it.effect("marks the step as waiting on the user, from the call's time", () => {
    const { run, call } = harness({ lead: true });
    return run(
      Effect.gen(function* () {
        const result = yield* call("update_project", {
          name: "hbots 1.67.70",
          steps: [
            { label: "Build", state: "done" },
            { label: "Test on your phone", state: "doing", waitsOnYou: true },
          ],
        });
        expect(result).toContain('"Test on your phone\\" waits on the user');
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly stepsJson: string }>`
          SELECT steps_json AS "stepsJson" FROM personal_projects
        `;
        const steps = JSON.parse(rows[0]!.stepsJson) as ReadonlyArray<Record<string, unknown>>;
        expect(steps[0]).toEqual({ label: "Build", state: "done" });
        expect(steps[1]).toMatchObject({
          label: "Test on your phone",
          state: "doing",
          waitsOnOwner: true,
        });
        expect(typeof steps[1]?.waitingSince).toBe("string");
      }),
    );
  });
});
