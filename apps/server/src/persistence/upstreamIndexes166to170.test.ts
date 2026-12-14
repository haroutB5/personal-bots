import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  DEFERRED_COMMAND_MESSAGE_CONDITION,
  JAVASCRIPT_TRIM_WHITESPACE,
} from "../orchestration-v2/deferredCommandMessage.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";
import { UPSTREAM_MIGRATION_IDS } from "./upstreamMigrationIds.ts";

// hbots 1.67.88 takes five upstream index migrations (093, 094, 098, 100, 132) at fork ids
// 166-170, for the seek plans of the ported upstream perf reads. They are additive indexes, except
// 170, which drops one redundant index. Rows are never rewritten and no table is rebuilt.
const PORTED = [
  [166, "093_ProviderTurnAttemptIndex"],
  [167, "094_TurnItemMessageOrdinalIndex"],
  [168, "098_ActiveShellIndexIndexes"],
  [169, "100_TurnStartReadIndexes"],
  [170, "132_DropCommandReceiptSequenceIndex"],
] as const;

const NEW_INDEXES = [
  "orchestration_v2_projection_provider_turns_attempt_idx",
  "orchestration_v2_projection_turn_items_message_ordinal_idx",
  "orchestration_v2_projection_threads_active_shell_idx",
  "orchestration_v2_projection_provider_threads_pending_tasks_idx",
  "orchestration_v2_projection_messages_deferred_command_idx",
  "orchestration_v2_projection_subagents_routable_idx",
  "orchestration_v2_projection_context_transfers_fork_idx",
] as const;

const NOW = "2026-12-07T00:00:00.000Z";

const indexNames = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'index'
  `;
  return new Set(rows.map((row) => row.name));
});

const tableSql = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly name: string; readonly sql: string }>`
    SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name
  `;
});

// Turn items whose payload is not JSON: the new indexes may not fail on them, now or later. (User
// message items and messages cannot hold one: the fork's queued-input index and message-search
// triggers parse every such payload on write.)
const insertMalformedRows = (suffix: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
      ) VALUES (
        ${`item:${suffix}`}, 'thread:malformed', NULL, 1, 'assistant_message', 'completed', ${NOW},
        '{not json'
      )
    `;
  });

it.effect("registers the five upstream index migrations at 166-170", () =>
  Effect.sync(() => {
    for (const [id, file] of PORTED) {
      assert.strictEqual(UPSTREAM_MIGRATION_IDS[file], id, file);
      const entry = migrationManifest.find(([migrationId]) => migrationId === id);
      assert.deepEqual(entry === undefined ? undefined : [entry[0], String(entry[1])], [
        id,
        file.slice(4),
      ]);
    }
    // 171 (upstream 133) followed in 1.67.91; Migrations.registry.test.ts keeps the ids contiguous.
    assert.isAtLeast(Math.max(...migrationManifest.map(([id]) => id)), 170);
  }),
);

it.effect(
  "migrates 165 to 170 over malformed payloads, adds only indexes, and drops the receipt index",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 165 });
      yield* insertMalformedRows("before");
      const before = yield* indexNames;
      const tablesBefore = yield* tableSql;
      assert.isTrue(before.has("idx_orch_command_receipts_sequence"));
      for (const name of NEW_INDEXES) assert.isFalse(before.has(name), name);

      assert.deepEqual(
        (yield* runMigrations({ toMigrationInclusive: 170 })).map(([id]) => id),
        [166, 167, 168, 169, 170],
      );

      const after = yield* indexNames;
      for (const name of NEW_INDEXES) assert.isTrue(after.has(name), name);
      assert.isFalse(after.has("idx_orch_command_receipts_sequence"));
      // No table was created, rebuilt or altered.
      assert.deepEqual(yield* tableSql, tablesBefore);
      // Later writes of malformed payloads still succeed, and the reads the indexes serve skip them.
      yield* insertMalformedRows("after");
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items SET payload_json = '{still not json'
        WHERE turn_item_id = 'item:before'
      `;
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 170 }), []);
      // 171 (upstream 133) and the later upstream migrations run over the malformed rows too.
      const later = (yield* runMigrations()).map(([id]) => id);
      assert.strictEqual(later[0], 171);
      assert.strictEqual(later.at(-1), BUILD_MIGRATION_HEAD);
      // The read forces the slash-command index, so its predicate must be the one it spells once
      // every migration ran (185, upstream 107, builds it with the current predicate).
      const [slashIndex] = yield* sql<{ readonly sql: string }>`
        SELECT sql FROM sqlite_master
        WHERE name = 'orchestration_v2_projection_messages_slash_command_idx'
      `;
      assert.isTrue(
        slashIndex?.sql.trimEnd().endsWith(`WHERE ${DEFERRED_COMMAND_MESSAGE_CONDITION}`),
      );

      const integrity = yield* sql<{ readonly integrity_check: string }>`PRAGMA integrity_check`;
      assert.deepEqual(integrity, [{ integrity_check: "ok" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

// hbots hold rollback-index-names: 1.67.95 (schema 171) forces two indexes by name that upstream
// 092 and 107 rebuild with predicates its reads do not spell. SQLite then refuses the read ("no
// query solution"), so 1.67.95 on a 215 database would fail its shell counts and turn starts.
// The upstream rebuilds take their own names instead, and both releases' forced reads still plan.
const PREVIOUS_RELEASE_TEXT = `json_extract(payload_json, '$.text')`;
const PREVIOUS_RELEASE_DEFERRED_CONDITION = `role = 'user' AND CASE WHEN json_valid(payload_json) THEN (
  lower(trim(${PREVIOUS_RELEASE_TEXT}, '${JAVASCRIPT_TRIM_WHITESPACE}')) = '/compact'
  OR trim(${PREVIOUS_RELEASE_TEXT}, '${JAVASCRIPT_TRIM_WHITESPACE}') GLOB '/goal*'
) ELSE 0 END`;

it.effect("keeps the indexes 1.67.95 forces, so a rollback onto the new schema still reads", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 171 });
    // A database 1.67.95 made: migration 154 (upstream 086) shipped without the json_valid guard.
    yield* sql`DROP INDEX orchestration_v2_projection_turn_items_queued_input_idx`;
    yield* sql`
      CREATE INDEX orchestration_v2_projection_turn_items_queued_input_idx
      ON orchestration_v2_projection_turn_items(run_id)
      WHERE type = 'user_message' AND json_extract(payload_json, '$.inputIntent') = 'queued_turn'
    `;
    const before = yield* sql<{ readonly name: string; readonly sql: string }>`
      SELECT name, sql FROM sqlite_master WHERE name IN (
        'orchestration_v2_projection_turn_items_queued_input_idx',
        'orchestration_v2_projection_messages_deferred_command_idx'
      ) ORDER BY name
    `;
    assert.strictEqual(before.length, 2);
    const later = (yield* runMigrations()).map(([id]) => id);
    assert.strictEqual(later.at(-1), BUILD_MIGRATION_HEAD);
    const after = yield* sql<{ readonly name: string; readonly sql: string }>`
      SELECT name, sql FROM sqlite_master WHERE name IN (
        'orchestration_v2_projection_turn_items_queued_input_idx',
        'orchestration_v2_projection_messages_deferred_command_idx'
      ) ORDER BY name
    `;
    assert.deepEqual(after, before);

    const plan = (statement: string) =>
      sql
        .unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`)
        .pipe(Effect.map((rows) => rows.map((row) => row.detail).join("\n")));
    // 1.67.95's reads, as it spells them.
    assert.include(
      yield* plan(`
        SELECT payload_json FROM orchestration_v2_projection_messages
          INDEXED BY orchestration_v2_projection_messages_deferred_command_idx
        WHERE thread_id = 'thread:a' AND ${PREVIOUS_RELEASE_DEFERRED_CONDITION}
      `),
      "orchestration_v2_projection_messages_deferred_command_idx",
    );
    assert.include(
      yield* plan(`
        SELECT COUNT(*) FROM orchestration_v2_projection_turn_items AS held
          INDEXED BY orchestration_v2_projection_turn_items_queued_input_idx
        WHERE held.run_id = 'run:a' AND held.type = 'user_message'
          AND json_extract(held.payload_json, '$.inputIntent') = 'queued_turn'
      `),
      "orchestration_v2_projection_turn_items_queued_input_idx",
    );
    // This release's reads, on the indexes upstream 107 and 092 build.
    assert.include(
      yield* plan(`
        SELECT payload_json FROM orchestration_v2_projection_messages
          INDEXED BY orchestration_v2_projection_messages_slash_command_idx
        WHERE thread_id = 'thread:a' AND ${DEFERRED_COMMAND_MESSAGE_CONDITION}
      `),
      "orchestration_v2_projection_messages_slash_command_idx",
    );
    assert.include(
      yield* plan(`
        SELECT COUNT(*) FROM orchestration_v2_projection_turn_items AS held
          INDEXED BY orchestration_v2_projection_turn_items_queued_input_valid_idx
        WHERE held.run_id = 'run:a' AND held.type = 'user_message'
          AND json_valid(held.payload_json)
          AND json_extract(held.payload_json, '$.inputIntent') = 'queued_turn'
      `),
      "orchestration_v2_projection_turn_items_queued_input_valid_idx",
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
