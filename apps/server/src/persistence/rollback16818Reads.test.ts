import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "./Migrations.ts";
import { UPSTREAM_MIGRATION_IDS } from "./upstreamMigrationIds.ts";

// hbots 1.68.19 takes upstream 182-185 at fork ids 258-261. A rollback to 1.68.18 (schema 257)
// opens this newer database and never migrates back, so what 1.68.18 reads and writes must still
// work. The SQL below is copied from release 8fdad96f402d, not from today's sources.
const RELEASE_16818_HEAD = 257;
const RELEASE_16819_HEAD = 261;

const indexSql = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string; readonly sql: string }>`
    SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL
  `;
  return new Map(rows.map((row) => [row.name, row.sql]));
});

const plan = (query: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`);
    return rows.map((row) => row.detail).join("\n");
  });

// ThreadFind.ts:428 in 1.68.18.
const newestEventOfThread = (threadId: string) => `
  WITH RECURSIVE source_threads(thread_id) AS (
    SELECT '${threadId}'
    UNION
    SELECT json_extract(source.payload_json, '$.forkedFrom.threadId')
    FROM orchestration_v2_projection_threads source
    JOIN source_threads s ON s.thread_id = source.thread_id
    WHERE json_extract(source.payload_json, '$.forkedFrom.type') = 'run'
  )
  SELECT COALESCE(MAX(sequence), 0) AS sequence FROM orchestration_events
  INDEXED BY idx_orch_events_stream_sequence
  WHERE application_event_version = 2 AND aggregate_kind = 'thread'
    AND stream_id IN (SELECT thread_id FROM source_threads)`;

// OrchestrationEventStore.ts:600 in 1.68.18, the read behind a repeated command.
const eventsOfCommand = (commandId: string) => `
  SELECT sequence, event_id FROM orchestration_events
  INDEXED BY idx_orch_events_command_id
  WHERE sequence > 0 AND sequence <= 9007199254740991
    AND (aggregate_kind = 'project'
         OR (application_event_version = 2 AND aggregate_kind = 'thread'))
    AND command_id = ${commandId}
  ORDER BY sequence ASC LIMIT 100`;

// Migration 066 in 1.68.18 names the index too.
const settlementEvents = `
  SELECT sequence FROM orchestration_events INDEXED BY idx_orch_events_stream_sequence
  WHERE aggregate_kind = 'thread' AND stream_id = 'thread:a'
  ORDER BY sequence ASC`;

// Every column 1.68.18 names when it appends an event.
const appendEvent = (input: {
  readonly id: string;
  readonly version: number;
  readonly commandId: string | null;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, command_id,
        causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
        application_event_version
      ) VALUES (
        ${input.id}, 'thread', 'thread:a', ${input.version}, 'message.updated',
        '2026-12-26T00:00:00.000Z', ${input.commandId}, NULL, NULL, 'client', '{}', '{}', 2
      )
    `;
  });

const migrated = Effect.gen(function* () {
  yield* runMigrations({ toMigrationInclusive: RELEASE_16818_HEAD });
  yield* appendEvent({ id: "event:1", version: 0, commandId: "command:a" });
  yield* appendEvent({ id: "event:2", version: 1, commandId: null });
  const before = yield* indexSql;
  yield* runMigrations({ toMigrationInclusive: RELEASE_16819_HEAD });
  return { before, after: yield* indexSql };
});

const layer = Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }));

it("runs upstream 182-185 as fork migrations 258-261", () => {
  assert.deepStrictEqual(
    [
      "182_WorkflowStepMessage",
      "183_DeletedThreadCleanupClaims",
      "184_LatestAuthoredMessageIndex",
      "185_FewerEventIndexWrites",
    ].map((name) => UPSTREAM_MIGRATION_IDS[name]),
    [258, 259, 260, RELEASE_16819_HEAD],
  );
});

it.effect("keeps every index 1.68.18 has, and changes only the command index", () =>
  Effect.gen(function* () {
    const { before, after } = yield* migrated;
    const changed = [...before].filter(([name, text]) => after.get(name) !== text);
    assert.deepStrictEqual(
      changed.map(([name]) => name),
      ["idx_orch_events_command_id"],
    );
    assert.include(after.get("idx_orch_events_command_id"), "WHERE command_id IS NOT NULL");
  }).pipe(layer),
);

it.effect("answers the 1.68.18 reads that name an index", () =>
  Effect.gen(function* () {
    yield* migrated;
    const sql = yield* SqlClient.SqlClient;
    // The server that was rolled back to keeps writing.
    yield* appendEvent({ id: "event:3", version: 2, commandId: "command:a" });
    yield* appendEvent({ id: "event:4", version: 3, commandId: null });

    assert.include(yield* plan(newestEventOfThread("thread:a")), "idx_orch_events_stream_sequence");
    assert.deepStrictEqual(yield* sql.unsafe(newestEventOfThread("thread:a")), [{ sequence: 4 }]);
    assert.deepStrictEqual(yield* sql.unsafe(newestEventOfThread("thread:none")), [
      { sequence: 0 },
    ]);
    assert.deepStrictEqual(yield* sql.unsafe(settlementEvents), [
      { sequence: 1 },
      { sequence: 2 },
      { sequence: 3 },
      { sequence: 4 },
    ]);

    // SQLite refuses INDEXED BY on a partial index unless the WHERE clause implies its predicate.
    // `command_id = ?` does, also as a bound value, which is how the server sends it.
    assert.include(
      yield* plan(eventsOfCommand("'command:a'")),
      "SEARCH orchestration_events USING INDEX idx_orch_events_command_id",
    );
    assert.deepStrictEqual(yield* sql.unsafe(eventsOfCommand("?"), ["command:a"]), [
      { sequence: 1, event_id: "event:1" },
      { sequence: 3, event_id: "event:3" },
    ]);
  }).pipe(layer),
);
