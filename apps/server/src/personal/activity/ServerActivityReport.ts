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

/** What a restart would interrupt right now, read from the server's own records. */
export const readServerActivity = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  const rows = yield* sql<{ readonly busy: number; readonly waiting: number }>`
    SELECT
      (
        EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS run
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
        )
        OR ${KeepAwake.pendingBackgroundWork(sql)}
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
    const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
    const report = {
      schema: 1,
      pid: process.pid,
      at: iso(at),
      busy,
      waiting,
      idleSince: idleSince === null ? null : iso(idleSince),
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
