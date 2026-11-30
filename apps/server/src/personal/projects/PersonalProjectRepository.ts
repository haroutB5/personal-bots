import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  PERSONAL_PROJECT_CHATS_MAX,
  PERSONAL_PROJECT_WHY_MAX,
  PERSONAL_TASK_TERMINAL_STATUSES,
  PersonalTaskId,
  PersonalTaskStatus,
  PersonalBotId,
  PersonalProjectId,
  PersonalProjectHistoryEntry,
  PersonalProjectStep,
  PersonalTasksError,
  ThreadId,
  type PersonalProject,
  type PersonalProjectOwnerAction,
  type PersonalProjectState,
} from "@t3tools/contracts";

import {
  carryStepWaits,
  type LinkedTask,
  ownerActionSteps,
  type ReminderFor,
  settleSteps,
  stepsReminded,
} from "./goalWaits.ts";

export const PROJECT_NAME_MAX = 48;
export const PROJECT_STEP_LABEL_MAX = 40;
export const PROJECT_STEPS_MAX = 8;
export const PROJECT_WHY_MAX = PERSONAL_PROJECT_WHY_MAX;
export const PROJECT_HISTORY_MAX = 40;
export const PROJECT_MINUTES_LEFT_MAX = 10_080;
export const PROJECT_CLOSED_LIST_DAYS = 30;

export type PersonalProjectClose = "done" | "dropped";

/** Task statuses that can still move: a goal with such a task linked is not done yet. */
const TASK_UNFINISHED_STATUSES = PersonalTaskStatus.literals.filter(
  (status) => !PERSONAL_TASK_TERMINAL_STATUSES.includes(status),
);

/** The same statuses as a SQL list; fixed literals, never input. */
const UNFINISHED_STATUS_LIST = TASK_UNFINISHED_STATUSES.map((status) => `'${status}'`).join(", ");

/** A goal closed because its chat was archived. */
export interface PersonalProjectClosedForArchive {
  readonly projectId: PersonalProjectId;
  readonly name: string;
  readonly state: PersonalProjectClose;
}

/** Why a goal with unfinished tasks cannot close as done. */
export const unfinishedTasksProblem = (
  name: string,
  tasks: ReadonlyArray<{ readonly taskId: string; readonly status: string }>,
): string => {
  const listed = tasks
    .slice(0, 5)
    .map((task) => `${task.taskId.slice(0, 8)} (${task.status.replaceAll("_", " ")})`)
    .join(", ");
  const more = tasks.length > 5 ? ` and ${tasks.length - 5} more` : "";
  const count = tasks.length === 1 ? "1 task" : `${tasks.length} tasks`;
  return `The goal "${name}" still has ${count} running or queued: ${listed}${more}. Close it as done once they finish, or close it as dropped.`;
};

export interface PersonalProjectUpdateInput {
  readonly leadBotId: PersonalBotId;
  readonly threadId: ThreadId | null;
  readonly name: string;
  readonly steps?: ReadonlyArray<PersonalProjectStep>;
  /** Minutes from now; null clears the estimate; absent keeps it. */
  readonly minutesLeft?: number | null;
  /** One plain line on why the goal matters; null or "" clears it; absent keeps it. */
  readonly why?: string | null;
  readonly close?: PersonalProjectClose;
  /** The caller's own running task: it does not hold back a close as done. */
  readonly exceptTaskId?: PersonalTaskId | null;
}

const ProjectDbRow = Schema.Struct({
  projectId: PersonalProjectId,
  leadBotId: PersonalBotId,
  threadId: Schema.NullOr(ThreadId),
  name: Schema.String,
  steps: Schema.fromJsonString(Schema.NonEmptyArray(PersonalProjectStep)),
  dueAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  estimatedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  state: Schema.Literals(["open", "done", "dropped"]),
  closedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  lastActivityAt: Schema.DateTimeUtcFromString,
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
  why: Schema.NullOr(Schema.String),
  history: Schema.fromJsonString(Schema.Array(PersonalProjectHistoryEntry)),
});
const decodeRow = Schema.decodeUnknownEffect(ProjectDbRow);

interface ProjectRecord {
  readonly project: PersonalProject;
  readonly history: ReadonlyArray<PersonalProjectHistoryEntry>;
}

const PROJECT_COLUMNS = `
  p.project_id AS "projectId",
  p.lead_bot_id AS "leadBotId",
  p.thread_id AS "threadId",
  p.name AS "name",
  p.steps_json AS "steps",
  p.due_at AS "dueAt",
  p.estimated_at AS "estimatedAt",
  p.state AS "state",
  p.closed_at AS "closedAt",
  MAX(
    p.updated_at,
    COALESCE(
      (SELECT MAX(t.updated_at) FROM personal_tasks t WHERE t.project_id = p.project_id),
      p.updated_at
    )
  ) AS "lastActivityAt",
  p.created_at AS "createdAt",
  p.updated_at AS "updatedAt",
  p.why AS "why",
  p.history_json AS "history"
`;

const toRecord = (row: typeof ProjectDbRow.Type): ProjectRecord => {
  const state: PersonalProjectState =
    row.state === "open" || row.closedAt === null
      ? { kind: "open" }
      : { kind: row.state, closedAt: row.closedAt };
  return {
    project: {
      projectId: row.projectId,
      leadBotId: row.leadBotId,
      threadId: row.threadId,
      name: row.name,
      steps: row.steps,
      estimate:
        row.dueAt === null || row.estimatedAt === null
          ? null
          : { dueAt: row.dueAt, estimatedAt: row.estimatedAt },
      state,
      lastActivityAt: row.lastActivityAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      why: row.why,
    },
    history: row.history,
  };
};

/**
 * The chats a goal tags: its own chat first, then the ones whose tasks moved
 * most recently, at most PERSONAL_PROJECT_CHATS_MAX.
 */
const chatListOf = (
  ownThreadId: ThreadId | null,
  rows: ReadonlyArray<{ readonly threadId: string; readonly at: string }>,
): ReadonlyArray<ThreadId> => {
  const seen = new Set<string>();
  const chats: Array<ThreadId> = [];
  const add = (threadId: string | null) => {
    if (threadId === null || seen.has(threadId)) return;
    if (chats.length >= PERSONAL_PROJECT_CHATS_MAX) return;
    seen.add(threadId);
    chats.push(ThreadId.make(threadId));
  };
  add(ownThreadId);
  const newestFirst = rows.toSorted(
    (left, right) => right.at.localeCompare(left.at) || left.threadId.localeCompare(right.threadId),
  );
  for (const row of newestFirst) add(row.threadId);
  return chats;
};

/**
 * What to append for one update: nothing when the steps are unchanged, one
 * entry per moved step, or a replan when the labels changed. Newest first.
 */
const historyAfterUpdate = (
  history: ReadonlyArray<PersonalProjectHistoryEntry>,
  before: ReadonlyArray<PersonalProjectStep>,
  after: ReadonlyArray<PersonalProjectStep> | undefined,
  at: string,
): ReadonlyArray<PersonalProjectHistoryEntry> => {
  if (after === undefined) return history;
  const sameLabels =
    before.length === after.length &&
    before.every((step, index) => step.label === after[index]?.label);
  if (!sameLabels) {
    const replanned: PersonalProjectHistoryEntry = {
      kind: "replanned",
      at: DateTime.makeUnsafe(at),
      steps: after.length,
    };
    return [replanned, ...history].slice(0, PROJECT_HISTORY_MAX);
  }
  const moved = after.flatMap((step, index) => {
    const previous = before[index];
    return previous !== undefined && previous.state !== step.state
      ? [
          {
            kind: "step" as const,
            at: DateTime.makeUnsafe(at),
            label: step.label,
            state: step.state,
          },
        ]
      : [];
  });
  return [...moved, ...history].slice(0, PROJECT_HISTORY_MAX);
};

const fail = (message: string) => new PersonalTasksError({ message });

const encodeSteps = Schema.encodeSync(Schema.Array(PersonalProjectStep));
/** steps_json: the steps with their times as ISO strings, as the row decodes them. */
const stepsJson = (steps: ReadonlyArray<PersonalProjectStep>) => JSON.stringify(encodeSteps(steps));
const encodeHistory = Schema.encodeSync(Schema.Array(PersonalProjectHistoryEntry));

/** Why the input cannot be stored, or null. Checked before any write. */
export const projectInputProblem = (input: PersonalProjectUpdateInput): string | null => {
  const name = input.name.trim();
  if (name.length === 0) return "Give the project a name.";
  if (name.length > PROJECT_NAME_MAX) {
    return `Keep the project name to ${PROJECT_NAME_MAX} characters.`;
  }
  if (input.steps !== undefined) {
    if (input.steps.length === 0 || input.steps.length > PROJECT_STEPS_MAX) {
      return `Give 1 to ${PROJECT_STEPS_MAX} steps.`;
    }
    const long = input.steps.find((step) => step.label.trim().length > PROJECT_STEP_LABEL_MAX);
    if (long !== undefined) {
      return `Keep each step label to ${PROJECT_STEP_LABEL_MAX} characters: "${long.label}".`;
    }
  }
  if (input.why !== undefined && input.why !== null && input.why.trim().length > PROJECT_WHY_MAX) {
    return `Keep why to ${PROJECT_WHY_MAX} characters.`;
  }
  if (
    input.minutesLeft !== undefined &&
    input.minutesLeft !== null &&
    (!Number.isInteger(input.minutesLeft) ||
      input.minutesLeft < 1 ||
      input.minutesLeft > PROJECT_MINUTES_LEFT_MAX)
  ) {
    return `minutesLeft is a whole number from 1 to ${PROJECT_MINUTES_LEFT_MAX}, or null to clear it.`;
  }
  return null;
};

export class PersonalProjectRepository extends Context.Service<
  PersonalProjectRepository,
  {
    /**
     * Finds the lead's open project by name, case-insensitively, and updates
     * it, or creates it when none is open. A repeated call converges on one row.
     */
    readonly update: (
      input: PersonalProjectUpdateInput,
    ) => Effect.Effect<PersonalProject, PersonalTasksError>;
    readonly get: (
      projectId: PersonalProjectId,
    ) => Effect.Effect<PersonalProject | null, PersonalTasksError>;
    readonly findOpen: (input: {
      readonly leadBotId: PersonalBotId;
      readonly name: string;
    }) => Effect.Effect<PersonalProject | null, PersonalTasksError>;
    /** The lead's open projects, most recent activity first. */
    readonly listOpenForLead: (
      leadBotId: PersonalBotId,
    ) => Effect.Effect<ReadonlyArray<PersonalProject>, PersonalTasksError>;
    /**
     * The lead's open projects that belong to one chat (their thread_id),
     * most recent activity first. What a lead is told in that chat: each chat
     * sees only its own goals (Harout, 30 Nov 2026).
     */
    readonly listOpenForChat: (input: {
      readonly leadBotId: PersonalBotId;
      readonly threadId: ThreadId;
    }) => Effect.Effect<ReadonlyArray<PersonalProject>, PersonalTasksError>;
    /** Every open project, plus those closed in the last 30 days. */
    readonly list: () => Effect.Effect<ReadonlyArray<PersonalProject>, PersonalTasksError>;
    /**
     * Closes the open goals whose own chat is archived (its bot link has
     * archived_at): as done when every step is done and no linked task can
     * still move, else as dropped. With a thread id, only that chat's goals.
     * The start sweep skips a chat the task sweep auto-archived: a goal follows
     * the chat it was last updated from, often a task chat the lead moved on
     * from. A chat archived by hand (threadId) closes its goals either way.
     * Idempotent: a closed goal is never touched again.
     */
    readonly closeForArchivedChats: (input?: {
      readonly threadId?: ThreadId;
    }) => Effect.Effect<ReadonlyArray<PersonalProjectClosedForArchive>, PersonalTasksError>;
    /** One project's recorded plan changes, newest first. Empty when it is missing. */
    readonly history: (
      projectId: PersonalProjectId,
    ) => Effect.Effect<ReadonlyArray<PersonalProjectHistoryEntry>, PersonalTasksError>;
    readonly removeForLead: (leadBotId: PersonalBotId) => Effect.Effect<void, PersonalTasksError>;
    /** The owner's Done, Snooze 1 day or Drop on an open goal (see goalWaits.ownerActionSteps). */
    readonly ownerAction: (input: {
      readonly projectId: PersonalProjectId;
      readonly action: PersonalProjectOwnerAction;
      /** The waiting step the owner acted on; once another holds the goal, Done and Snooze change nothing. */
      readonly stepLabel?: string | undefined;
    }) => Effect.Effect<PersonalProject, PersonalTasksError>;
    /**
     * Brings an open goal up to date with its linked tasks (goalWaits.settleSteps):
     * steps tied to a completed task are done, and a goal the server made
     * closes once its work is over. Null when nothing changed.
     */
    readonly settle: (
      projectId: PersonalProjectId,
    ) => Effect.Effect<PersonalProject | null, PersonalTasksError>;
    /**
     * Records that the waiting step's one reminder goes out, when that wait is
     * still as the sweep read it; false (nothing written) when the goal changed
     * meanwhile, so the reminder is not sent.
     */
    readonly markReminded: (
      projectId: PersonalProjectId,
      decided: ReminderFor,
    ) => Effect.Effect<boolean, PersonalTasksError>;
  }
>()("t3/personal/projects/PersonalProjectRepository") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const sqlFailure = (operation: string) => (cause: unknown) =>
    new PersonalTasksError({ message: `Could not ${operation} projects; try again.`, cause });

  const decodeAll = (rows: ReadonlyArray<unknown>) =>
    Effect.forEach(rows, (row) =>
      decodeRow(row).pipe(
        Effect.map(toRecord),
        Effect.mapError(
          (cause) => new PersonalTasksError({ message: "A project row is invalid.", cause }),
        ),
      ),
    );

  const projectsOf = (records: ReadonlyArray<ProjectRecord>) =>
    records.map((record) => record.project);

  const selectOpen = (leadBotId: PersonalBotId, name: string) =>
    sql`
      SELECT ${sql.literal(PROJECT_COLUMNS)} FROM personal_projects p
      WHERE p.lead_bot_id = ${leadBotId} AND p.state = 'open' AND lower(p.name) = lower(${name})
    `.pipe(Effect.mapError(sqlFailure("read")), Effect.flatMap(decodeAll));

  const selectById = (projectId: PersonalProjectId) =>
    sql`
      SELECT ${sql.literal(PROJECT_COLUMNS)} FROM personal_projects p
      WHERE p.project_id = ${projectId}
    `.pipe(Effect.mapError(sqlFailure("read")), Effect.flatMap(decodeAll));

  const listOpenForLead: PersonalProjectRepository["Service"]["listOpenForLead"] = (leadBotId) =>
    sql`
      SELECT ${sql.literal(PROJECT_COLUMNS)} FROM personal_projects p
      WHERE p.lead_bot_id = ${leadBotId} AND p.state = 'open'
      ORDER BY "lastActivityAt" DESC, p.created_at DESC
    `.pipe(Effect.mapError(sqlFailure("read")), Effect.flatMap(decodeAll), Effect.map(projectsOf));

  const listOpenForChat: PersonalProjectRepository["Service"]["listOpenForChat"] = (input) =>
    sql`
      SELECT ${sql.literal(PROJECT_COLUMNS)} FROM personal_projects p
      WHERE p.lead_bot_id = ${input.leadBotId} AND p.state = 'open'
        AND p.thread_id = ${input.threadId}
      ORDER BY "lastActivityAt" DESC, p.created_at DESC
    `.pipe(Effect.mapError(sqlFailure("read")), Effect.flatMap(decodeAll), Effect.map(projectsOf));

  const get: PersonalProjectRepository["Service"]["get"] = (projectId) =>
    selectById(projectId).pipe(Effect.map((rows) => rows[0]?.project ?? null));

  const findOpen: PersonalProjectRepository["Service"]["findOpen"] = (input) =>
    selectOpen(input.leadBotId, input.name.trim()).pipe(
      Effect.map((rows) => rows[0]?.project ?? null),
    );

  const history: PersonalProjectRepository["Service"]["history"] = (projectId) =>
    selectById(projectId).pipe(Effect.map((rows) => rows[0]?.history ?? []));

  const unfinishedLinkedTasks = (projectId: PersonalProjectId, exceptTaskId: string | null) =>
    sql<{ readonly taskId: string; readonly status: string }>`
      SELECT task_id AS "taskId", status AS "status"
      FROM personal_tasks
      WHERE project_id = ${projectId} AND ${sql.in("status", TASK_UNFINISHED_STATUSES)}
        AND (${exceptTaskId} IS NULL OR task_id IS NOT ${exceptTaskId})
      ORDER BY created_at, task_id
    `.pipe(Effect.mapError(sqlFailure("read")));

  /** The open goal names of the chat the call came from; other chats' goals are not named. */
  const openNames = (leadBotId: PersonalBotId, threadId: ThreadId | null) =>
    (threadId === null ? Effect.succeed([]) : listOpenForChat({ leadBotId, threadId })).pipe(
      Effect.map((projects) =>
        projects.length === 0
          ? "This chat has no open projects."
          : `Open projects in this chat: ${projects.map((project) => project.name).join(", ")}.`,
      ),
    );

  const update: PersonalProjectRepository["Service"]["update"] = (input) =>
    Effect.gen(function* () {
      const problem = projectInputProblem(input);
      if (problem !== null) return yield* fail(problem);
      const name = input.name.trim();
      const steps = input.steps?.map((step): PersonalProjectStep => ({
        label: step.label.trim(),
        state: step.state,
        ...(step.waitsOnOwner === true ? { waitsOnOwner: true } : {}),
        ...(step.taskId === undefined ? {} : { taskId: step.taskId }),
      }));
      const why =
        input.why === undefined
          ? undefined
          : input.why === null || input.why.trim().length === 0
            ? null
            : input.why.trim();
      const now = yield* DateTime.now;
      const at = DateTime.formatIso(now);
      const estimate =
        input.minutesLeft === undefined
          ? undefined
          : input.minutesLeft === null
            ? { dueAt: null, estimatedAt: null }
            : {
                dueAt: DateTime.formatIso(DateTime.add(now, { minutes: input.minutesLeft })),
                estimatedAt: at,
              };
      const projectId = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = (yield* selectOpen(input.leadBotId, name))[0];
            if (existing === undefined) {
              if (input.close !== undefined) {
                return yield* fail(
                  `No open project is named "${name}". ${yield* openNames(input.leadBotId, input.threadId)}`,
                );
              }
              if (steps === undefined) {
                return yield* fail(`Give steps to create the project "${name}".`);
              }
              const created = PersonalProjectId.make(NodeCrypto.randomUUID());
              yield* sql`
                INSERT INTO personal_projects (
                  project_id, lead_bot_id, thread_id, name, steps_json, due_at, estimated_at,
                  state, closed_at, created_at, updated_at, why, history_json
                )
                VALUES (
                  ${created}, ${input.leadBotId}, ${input.threadId}, ${name},
                  ${stepsJson(carryStepWaits([], steps, now))}, ${estimate?.dueAt ?? null},
                  ${estimate?.estimatedAt ?? null}, 'open', NULL, ${at}, ${at},
                  ${why ?? null}, '[]'
                )
              `.pipe(Effect.mapError(sqlFailure("save")));
              return created;
            }
            if (input.close === "done") {
              const unfinished = yield* unfinishedLinkedTasks(
                existing.project.projectId,
                input.exceptTaskId ?? null,
              );
              if (unfinished.length > 0) {
                return yield* fail(unfinishedTasksProblem(existing.project.name, unfinished));
              }
            }
            const nextSteps =
              steps === undefined ? undefined : carryStepWaits(existing.project.steps, steps, now);
            const nextHistory = historyAfterUpdate(
              existing.history,
              existing.project.steps,
              nextSteps,
              at,
            );
            yield* sql`
              UPDATE personal_projects
              SET thread_id = COALESCE(${input.threadId}, thread_id),
                  steps_json = ${nextSteps === undefined ? sql`steps_json` : stepsJson(nextSteps)},
                  due_at = ${estimate === undefined ? sql`due_at` : estimate.dueAt},
                  estimated_at = ${estimate === undefined ? sql`estimated_at` : estimate.estimatedAt},
                  state = ${input.close ?? "open"},
                  closed_at = ${input.close === undefined ? null : at},
                  updated_at = ${at},
                  why = ${why === undefined ? sql`why` : why},
                  history_json = ${JSON.stringify(encodeHistory(nextHistory))}
              WHERE project_id = ${existing.project.projectId}
            `.pipe(Effect.mapError(sqlFailure("save")));
            return existing.project.projectId;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "PersonalTasksError" ? error : sqlFailure("save")(error),
          ),
        );
      const stored = (yield* selectById(projectId))[0];
      if (stored === undefined) return yield* fail("The project could not be read after saving.");
      return stored.project;
    });

  /** Which chats work on each goal, from its linked tasks' last update. */
  const chatsByProject = (projects: ReadonlyArray<PersonalProject>) =>
    Effect.gen(function* () {
      if (projects.length === 0) return new Map<string, ReadonlyArray<ThreadId>>();
      const rows = yield* sql<{
        readonly projectId: string;
        readonly threadId: string;
        readonly at: string;
      }>`
        SELECT project_id AS "projectId", thread_id AS "threadId", MAX(updated_at) AS "at"
        FROM personal_tasks
        WHERE ${sql.in(
          "project_id",
          projects.map((project) => project.projectId),
        )}
          AND thread_id IS NOT NULL
        GROUP BY project_id, thread_id
      `.pipe(Effect.mapError(sqlFailure("read")));
      const grouped = new Map<string, Array<{ readonly threadId: string; readonly at: string }>>();
      for (const row of rows) {
        const rowsOfProject = grouped.get(row.projectId) ?? [];
        rowsOfProject.push({ threadId: row.threadId, at: row.at });
        grouped.set(row.projectId, rowsOfProject);
      }
      return new Map(
        projects.map((project) => [
          project.projectId,
          chatListOf(project.threadId, grouped.get(project.projectId) ?? []),
        ]),
      );
    });

  const list: PersonalProjectRepository["Service"]["list"] = () =>
    Effect.gen(function* () {
      const since = DateTime.formatIso(
        DateTime.subtract(yield* DateTime.now, { days: PROJECT_CLOSED_LIST_DAYS }),
      );
      const projects = yield* sql`
        SELECT ${sql.literal(PROJECT_COLUMNS)} FROM personal_projects p
        WHERE p.state = 'open' OR p.closed_at >= ${since}
        ORDER BY "lastActivityAt" DESC, p.created_at DESC
      `.pipe(
        Effect.mapError(sqlFailure("read")),
        Effect.flatMap(decodeAll),
        Effect.map(projectsOf),
      );
      const chats = yield* chatsByProject(projects);
      return projects.map((project) => ({
        ...project,
        chats: chats.get(project.projectId) ?? [],
      }));
    });

  const closeForArchivedChats: PersonalProjectRepository["Service"]["closeForArchivedChats"] = (
    input,
  ) =>
    Effect.gen(function* () {
      const at = DateTime.formatIso(yield* DateTime.now);
      const threadId = input?.threadId ?? null;
      const rows = yield* sql<{
        readonly projectId: string;
        readonly name: string;
        readonly state: string;
      }>`
        UPDATE personal_projects AS p
        SET state = CASE
              WHEN NOT EXISTS (
                SELECT 1 FROM json_each(p.steps_json) AS s
                WHERE json_extract(s.value, '$.state') IS NOT 'done'
              )
              AND NOT EXISTS (
                SELECT 1 FROM personal_tasks t
                WHERE t.project_id = p.project_id
                  AND t.status IN (${sql.literal(UNFINISHED_STATUS_LIST)})
              )
              THEN 'done'
              ELSE 'dropped'
            END,
            closed_at = ${at},
            updated_at = ${at}
        WHERE p.state = 'open'
          AND p.thread_id IS NOT NULL
          AND (${threadId} IS NULL OR p.thread_id = ${threadId})
          AND p.thread_id IN (
            SELECT b.thread_id FROM personal_bot_threads b
            WHERE b.archived_at IS NOT NULL
              AND (${threadId} IS NOT NULL OR b.auto_archived_at IS NULL)
          )
        RETURNING project_id AS "projectId", name AS "name", state AS "state"
      `.pipe(Effect.mapError(sqlFailure("close")));
      return rows.map((row): PersonalProjectClosedForArchive => ({
        projectId: PersonalProjectId.make(row.projectId),
        name: row.name,
        state: row.state === "done" ? "done" : "dropped",
      }));
    });

  const removeForLead: PersonalProjectRepository["Service"]["removeForLead"] = (leadBotId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE personal_tasks SET project_id = NULL
            WHERE project_id IN (
              SELECT project_id FROM personal_projects WHERE lead_bot_id = ${leadBotId}
            )
          `;
          yield* sql`DELETE FROM personal_projects WHERE lead_bot_id = ${leadBotId}`;
        }),
      )
      .pipe(Effect.mapError(sqlFailure("remove")));

  /**
   * Writes new steps (and a close) to an open goal in one transaction, from
   * what `change` makes of its current record. Null from `change` writes
   * nothing. A missing or closed goal fails when `owner` asked, else is null.
   * `touch` false keeps the goal's activity time (a reminder is not activity).
   */
  const rewriteOpen = (
    projectId: PersonalProjectId,
    mode: { readonly owner: boolean; readonly touch: boolean },
    change: (
      record: ProjectRecord,
      now: DateTime.Utc,
    ) => Effect.Effect<
      {
        readonly steps: ReadonlyArray<PersonalProjectStep>;
        readonly close: PersonalProjectClose | null;
      } | null,
      PersonalTasksError
    >,
  ) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const at = DateTime.formatIso(now);
      const written = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const record = (yield* selectById(projectId))[0];
            if (record === undefined || record.project.state.kind !== "open") {
              if (!mode.owner) return false;
              return yield* fail(
                record === undefined
                  ? "That goal is gone."
                  : `The goal "${record.project.name}" is already closed.`,
              );
            }
            const next = yield* change(record, now);
            if (next === null) return false;
            const history = historyAfterUpdate(
              record.history,
              record.project.steps,
              next.steps,
              at,
            );
            yield* sql`
              UPDATE personal_projects
              SET steps_json = ${stepsJson(next.steps)},
                  state = ${next.close ?? "open"},
                  closed_at = ${next.close === null ? null : at},
                  updated_at = ${mode.touch ? at : sql`updated_at`},
                  history_json = ${JSON.stringify(encodeHistory(history))}
              WHERE project_id = ${projectId} AND state = 'open'
            `;
            return true;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "PersonalTasksError" ? error : sqlFailure("save")(error),
          ),
        );
      if (!written) return null;
      const stored = (yield* selectById(projectId))[0];
      if (stored === undefined) return yield* fail("The goal could not be read after saving.");
      return stored.project;
    });

  const ownerAction: PersonalProjectRepository["Service"]["ownerAction"] = (input) =>
    rewriteOpen(input.projectId, { owner: true, touch: true }, (record, now) => {
      const outcome = ownerActionSteps(record.project.steps, input.action, now, input.stepLabel);
      switch (outcome._tag) {
        case "Refused":
          return Effect.fail(fail(outcome.message));
        case "Unchanged":
          return Effect.succeed(null);
        case "Changed":
          return Effect.succeed({ steps: outcome.steps, close: outcome.close });
      }
    }).pipe(
      // Unchanged (the step the owner acted on no longer holds the goal): the goal as it is.
      Effect.flatMap((project) =>
        project !== null
          ? Effect.succeed(project)
          : get(input.projectId).pipe(
              Effect.flatMap((current) =>
                current === null
                  ? Effect.fail(fail("That goal is gone."))
                  : Effect.succeed(current),
              ),
            ),
      ),
    );

  const linkedTasks = (projectId: PersonalProjectId) =>
    sql<LinkedTask>`
      SELECT task_id AS "taskId", status AS "status"
      FROM personal_tasks WHERE project_id = ${projectId}
    `.pipe(Effect.mapError(sqlFailure("read")));

  const settle: PersonalProjectRepository["Service"]["settle"] = (projectId) =>
    rewriteOpen(projectId, { owner: false, touch: true }, (record, now) =>
      linkedTasks(projectId).pipe(
        Effect.map((tasks) => settleSteps(record.project.steps, tasks, now)),
      ),
    );

  const markReminded: PersonalProjectRepository["Service"]["markReminded"] = (projectId, decided) =>
    rewriteOpen(projectId, { owner: false, touch: false }, (record, now) => {
      const steps = stepsReminded(record.project.steps, decided, now);
      return Effect.succeed(steps === null ? null : { steps, close: null });
    }).pipe(Effect.map((project) => project !== null));

  return {
    update,
    get,
    findOpen,
    listOpenForLead,
    listOpenForChat,
    list,
    history,
    closeForArchivedChats,
    removeForLead,
    ownerAction,
    settle,
    markReminded,
  } satisfies PersonalProjectRepository["Service"];
});

export const layer = Layer.effect(PersonalProjectRepository, make);
