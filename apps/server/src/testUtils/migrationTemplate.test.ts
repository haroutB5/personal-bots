import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import * as SqlitePersistence from "../persistence/Sqlite.ts";

const dump = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const schema = yield* sql<{ type: string; name: string; tbl_name: string; sql: string | null }>`
    SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name`;
  const rows: Record<string, unknown> = {};
  for (const object of schema.filter((row) => row.type === "table")) {
    const all = yield* sql.unsafe<Record<string, unknown>>(`SELECT * FROM "${object.name}"`);
    // Wall-clock stamps of the migration run itself: a restored copy keeps the template's.
    rows[object.name] = all.map(
      ({ created_at: _createdAt, updated_at: _updatedAt, ...rest }) => rest,
    );
  }
  const pragmas: Record<string, unknown> = {};
  for (const name of [
    "auto_vacuum",
    "foreign_keys",
    "journal_mode",
    "legacy_alter_table",
    "recursive_triggers",
    "user_version",
  ])
    pragmas[name] = yield* sql.unsafe(`PRAGMA ${name}`);
  return { schema, rows, pragmas };
});

const freshDatabase = dump.pipe(Effect.provide(SqlitePersistence.layerMemory, { local: true }));

it.live("a database restored from the template equals a really migrated one", () =>
  Effect.gen(function* () {
    vi.stubEnv("SERVER_TEST_MIGRATION_TEMPLATE", "0");
    const migrated = yield* freshDatabase;
    vi.stubEnv("SERVER_TEST_MIGRATION_TEMPLATE", "1");
    yield* freshDatabase; // builds the template if this worker has none yet
    const restored = yield* freshDatabase;
    vi.unstubAllEnvs();
    assert.isAbove(migrated.schema.length, 100);
    assert.deepStrictEqual(restored, migrated);
  }),
);
