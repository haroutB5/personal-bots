import {
  PersonalBotId,
  PersonalProjectId,
  PersonalTaskId,
  type PersonalTask,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as PersonalProjectRepository from "../projects/PersonalProjectRepository.ts";
import * as PersonalTaskRepository from "./PersonalTaskRepository.ts";

const layer = Layer.mergeAll(PersonalTaskRepository.layer, PersonalProjectRepository.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const LEAD = PersonalBotId.make("bot-lead");

const insert = (id: string) =>
  Effect.gen(function* () {
    const repository = yield* PersonalTaskRepository.PersonalTaskRepository;
    const now = yield* DateTime.now;
    const taskId = PersonalTaskId.make(id);
    yield* repository.insertTask({
      taskId,
      rootTaskId: taskId,
      parentTaskId: null,
      botId: PersonalBotId.make("bot-builder"),
      threadId: null,
      title: "Task",
      objective: "Do it.",
      acceptanceCriteria: "",
      expectedOutput: "",
      status: "running",
      source: "delegation",
      idempotencyKey: id,
      depth: 1,
      maxDepth: 3,
      maxChildren: 5,
      result: null,
      errorCategory: null,
      errorMessage: null,
      availableAt: null,
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      completedAt: null,
    } satisfies PersonalTask);
    return taskId;
  });

const projectOf = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly projectId: string | null }>`
      SELECT project_id AS "projectId" FROM personal_tasks WHERE task_id = ${taskId}
    `;
    return rows[0]?.projectId ?? null;
  });

it.effect("linkProject keeps a task's goal; replaceClosed moves it only out of a closed goal", () =>
  Effect.gen(function* () {
    const tasks = yield* PersonalTaskRepository.PersonalTaskRepository;
    const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
    const now = yield* DateTime.now;
    const steps = [{ label: "Build", state: "doing" as const }];
    const first = yield* projects.update({ leadBotId: LEAD, threadId: null, name: "First", steps });
    const second = yield* projects.update({
      leadBotId: LEAD,
      threadId: null,
      name: "Second",
      steps,
    });
    const third = yield* projects.update({ leadBotId: LEAD, threadId: null, name: "Third", steps });
    const taskId = yield* insert("task-a");

    expect(yield* tasks.linkProject({ taskId, projectId: first.projectId, now })).toBe(true);
    // An open goal keeps its task, with or without replaceClosed.
    expect(yield* tasks.linkProject({ taskId, projectId: second.projectId, now })).toBe(false);
    expect(
      yield* tasks.linkProject({ taskId, projectId: second.projectId, now, replaceClosed: true }),
    ).toBe(false);
    expect(yield* projectOf(taskId)).toBe(first.projectId);

    yield* projects.update({ leadBotId: LEAD, threadId: null, name: "First", close: "dropped" });
    // Closed: only replaceClosed moves it.
    expect(yield* tasks.linkProject({ taskId, projectId: second.projectId, now })).toBe(false);
    expect(
      yield* tasks.linkProject({ taskId, projectId: second.projectId, now, replaceClosed: true }),
    ).toBe(true);
    expect(yield* projectOf(taskId)).toBe(second.projectId);
    expect(
      yield* tasks.linkProject({ taskId, projectId: third.projectId, now, replaceClosed: true }),
    ).toBe(false);

    // A goal that is gone counts as closed.
    const orphan = yield* insert("task-b");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE personal_tasks SET project_id = 'gone' WHERE task_id = ${orphan}`;
    expect(
      yield* tasks.linkProject({
        taskId: orphan,
        projectId: PersonalProjectId.make(third.projectId),
        now,
        replaceClosed: true,
      }),
    ).toBe(true);
  }).pipe(Effect.provide(layer)),
);
