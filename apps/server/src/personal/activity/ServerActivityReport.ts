/**
 * Tells the release runner whether this server is idle, in one small file:
 * `<state dir>/server-activity.json`. The runner may not open the live database,
 * so without this it guesses from processes and log times and needs over two
 * quiet minutes. The file is a hint: the runner ignores one that is old, from
 * another process or contradicted by the provider logs, and still does its own
 * process checks (scripts/personal/linux/hbots-release/lib/activity.mjs).
 *
 * @module personal/activity/ServerActivityReport
 */
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as KeepAwake from "../../background/KeepAwake.ts";
import { ServerConfig } from "../../config.ts";
import { forkParked } from "../../serverActivation.ts";

export const SERVER_ACTIVITY_FILE = "server-activity.json";
/** Rewritten this often even when nothing changes, so an old file means a stuck or dead server. */
export const SERVER_ACTIVITY_HEARTBEAT = "10 seconds";

export interface ServerActivity {
  /** A turn, awaited background work or a due server action would be cut off by a restart. */
  readonly busy: boolean;
  /** A turn is open but waits for a person; it can stay open for days. */
  readonly waiting: boolean;
}

/** One thing that keeps the server busy, for a person to read. Never used to decide anything. */
export interface BusyWith {
  readonly kind: "turn" | "background" | "subagent" | "server";
  readonly threadId: string | null;
  readonly bot: string | null;
  readonly title: string | null;
  readonly since: string | null;
  /** The bot's own short name for a background task or subagent. */
  readonly task: string | null;
}

const BUSY_WITH_MAX = 5;
const BUSY_TEXT_MAX_CHARS = 80;

/** Runs a restart would cut off. */
const holdingRuns = (sql: SqlClient.SqlClient) => sql`
          FROM orchestration_v2_projection_runs AS run
          -- The first line is the partial index's own WHERE term; SQLite needs it to pick the index.
          WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
            AND status != 'waiting'
            -- A held message waits until the queue resumes, one behind a question until the answer.
            AND NOT (status = 'queued' AND (
              (json_valid(payload_json) AND json_extract(payload_json, '$.queueHeld') IS 1)
              OR EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs AS open
                WHERE open.thread_id = run.thread_id AND open.status = 'waiting'
              )
            ))
`;

/** What a restart would interrupt right now, read from the server's own records. */
export const readServerActivity = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  const rows = yield* sql<{ readonly busy: number; readonly waiting: number }>`
    SELECT
      (
        EXISTS (
          SELECT 1 ${holdingRuns(sql)}
        )
        OR ${KeepAwake.backgroundWork(sql)}
        OR EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox
          WHERE status IN ('pending', 'running')
            AND (status = 'running' OR available_at <= ${now})
        )
      ) AS busy,
      EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs WHERE status = 'waiting'
      ) AS waiting
  `.pipe(NodeSqliteClient.readOnly);
  // No row would be a broken read, never an idle server.
  return { busy: rows[0]?.busy !== 0, waiting: rows[0]?.waiting !== 0 } satisfies ServerActivity;
});

const shortText = (value: unknown) => {
  if (typeof value !== "string") return null;
  const flat = value.replace(/[\s\p{Cc}]+/gu, " ").trim();
  if (flat === "") return null;
  return flat.length > BUSY_TEXT_MAX_CHARS ? `${flat.slice(0, BUSY_TEXT_MAX_CHARS - 1)}…` : flat;
};

/**
 * Names what `readServerActivity` counts: which bot, in which chat, with what and since when.
 * The rows follow the same rules, but only the answer above says whether the server is busy.
 */
export const readBusyWith = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  const rows = yield* sql<BusyWith>`
    WITH busy AS (
      SELECT * FROM (
        SELECT 'turn' AS kind, run.thread_id AS thread_id, run.requested_at AS since, NULL AS task
        ${holdingRuns(sql)}
        ORDER BY run.requested_at LIMIT ${BUSY_WITH_MAX}
      )
      UNION ALL
      SELECT * FROM (
        SELECT
          CASE json_extract(task.value, '$.kind') WHEN 'subagent' THEN 'subagent' ELSE 'background' END,
          provider_thread.thread_id,
          (
            SELECT CASE WHEN json_valid(item.payload_json)
                   THEN json_extract(item.payload_json, '$.startedAt') END
            FROM orchestration_v2_projection_turn_items AS item
            WHERE item.turn_item_id = COALESCE(
              json_extract(task.value, '$.itemId'),
              'turn-item:provider:' || provider_thread.driver || ':native-item:'
                || json_extract(task.value, '$.nativeItemId')
            )
          ),
          -- A command nobody described is listed under its own text, which could carry a secret.
          CASE WHEN json_extract(task.value, '$.kind') = 'command' AND (
              json_extract(task.value, '$.command') IS NULL
              OR substr(json_extract(task.value, '$.command'), 1, 20)
                = substr(json_extract(task.value, '$.description'), 1, 20)
            ) THEN NULL
            ELSE json_extract(task.value, '$.description') END
        FROM orchestration_v2_projection_provider_threads AS provider_thread
          INDEXED BY orchestration_v2_projection_provider_threads_pending_tasks_idx
        JOIN json_each(
          CASE WHEN json_valid(provider_thread.payload_json)
          THEN provider_thread.payload_json ELSE '{}' END,
          '$.pendingBackgroundTasks'
        ) AS task
        WHERE (CASE WHEN json_valid(provider_thread.payload_json)
               THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
               ELSE 0 END)
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads AS owner
            WHERE owner.thread_id = provider_thread.thread_id AND owner.deleted_at IS NOT NULL
          )
          AND (json_extract(task.value, '$.awaited') = 1
            OR json_extract(task.value, '$.kind') IN ('subagent', 'background_task'))
        LIMIT ${BUSY_WITH_MAX}
      )
      UNION ALL
      SELECT * FROM (
        SELECT 'subagent', agent.thread_id,
          CASE WHEN json_valid(agent.payload_json)
            THEN json_extract(agent.payload_json, '$.startedAt') END,
          CASE WHEN json_valid(agent.payload_json)
            THEN json_extract(agent.payload_json, '$.title') END
        FROM orchestration_v2_projection_subagents AS agent
          INDEXED BY orchestration_v2_projection_subagents_running_native_idx
        JOIN orchestration_v2_projection_threads AS owner ON owner.thread_id = agent.thread_id
        WHERE agent.origin = 'provider_native' AND agent.status = 'running'
          AND owner.deleted_at IS NULL AND owner.archived_at IS NULL
        LIMIT ${BUSY_WITH_MAX}
      )
      UNION ALL
      SELECT * FROM (
        SELECT 'server', thread_id, created_at, effect_type FROM orchestration_v2_effect_outbox
        WHERE status IN ('pending', 'running')
          AND (status = 'running' OR available_at <= ${now})
        LIMIT ${BUSY_WITH_MAX}
      )
    )
    SELECT busy.kind AS "kind", busy.thread_id AS "threadId", bot.name AS "bot",
      thread.title AS "title", busy.since AS "since", busy.task AS "task"
    FROM busy
    LEFT JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = busy.thread_id
    LEFT JOIN personal_bot_threads AS link ON link.thread_id = busy.thread_id
    LEFT JOIN personal_bots AS bot ON bot.bot_id = link.bot_id
  `.pipe(NodeSqliteClient.readOnly);
  const seen = new Set<string>();
  return rows
    .map((row): BusyWith => ({
      kind: row.kind,
      threadId: shortText(row.threadId),
      bot: shortText(row.bot),
      title: shortText(row.title),
      since: shortText(row.since),
      task: shortText(row.task),
    }))
    .filter((entry) => {
      // A native subagent is in both lists.
      const key = `${entry.kind} ${entry.threadId} ${entry.task}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, BUSY_WITH_MAX);
});

/** Reads the activity and writes the file; one at a time, so an older read never lands last. */
export const makeServerActivityReporter = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig;
  const file = path.join(stateDir, SERVER_ACTIVITY_FILE);
  const lock = yield* Semaphore.make(1);
  let idleSince: number | null = null;

  return Effect.gen(function* () {
    // The time before the read: work that starts during it makes this report look older, not newer.
    const at = yield* Clock.currentTimeMillis;
    const { busy, waiting } = yield* readServerActivity;
    if (busy || waiting) idleSince = null;
    else idleSince ??= at;
    // Names only: without them the report still says busy.
    const busyWith = busy
      ? yield* readBusyWith.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("server activity report could not name the busy chats", {
              cause,
            }).pipe(Effect.as([] as ReadonlyArray<BusyWith>)),
          ),
        )
      : [];
    const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
    const report = {
      schema: 1,
      pid: process.pid,
      at: iso(at),
      busy,
      waiting,
      idleSince: idleSince === null ? null : iso(idleSince),
      ...(busyWith.length === 0 ? {} : { busyWith }),
    };
    // No fsync: after a crash the file is ignored anyway, its pid is gone.
    yield* fs.writeFileString(`${file}.tmp`, `${JSON.stringify(report)}\n`);
    yield* fs.rename(`${file}.tmp`, file);
    return busy;
  }).pipe(lock.withPermits(1));
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const report = yield* makeServerActivityReporter;
    // A failed read or write leaves the old file; it goes stale and the runner falls back.
    const attempt = report.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("server activity report failed", { cause }).pipe(Effect.as(true)),
      ),
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    const changes = yield* KeepAwake.activeWork(attempt);
    yield* forkParked(Stream.runDrain(changes));
    yield* forkParked(Effect.repeat(attempt, Schedule.spaced(SERVER_ACTIVITY_HEARTBEAT)));
  }),
);
