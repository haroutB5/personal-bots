import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

interface Template {
  readonly statements: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<{ table: string; values: ReadonlyArray<Record<string, unknown>> }>;
  readonly result: unknown;
}

// Survives between files in a reused (--no-isolate) worker.
const store = globalThis as typeof globalThis & { __hbotsMigrationTemplate?: Template };

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

const capture = (sql: SqlClient.SqlClient, result: unknown) =>
  Effect.gen(function* () {
    const schema = yield* sql<{ name: string; sql: string }>`
      SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid`;
    // Shadow tables of a virtual table are created, and seeded, by the virtual table itself.
    const kinds = yield* sql<{ name: string; type: string }>`
      SELECT name, type FROM pragma_table_list WHERE schema = 'main'`;
    const kindOf = new Map(kinds.map((row) => [row.name, row.type]));
    const statements = schema
      .filter((row) => kindOf.get(row.name) !== "shadow" && !row.name.startsWith("sqlite_"))
      .map((row) => row.sql);
    const rows: Array<Template["rows"][number]> = [];
    for (const table of kinds) {
      if (table.type !== "table" || table.name === "sqlite_schema") continue;
      const values = yield* sql.unsafe<Record<string, unknown>>(
        `SELECT * FROM ${quote(table.name)}`,
      );
      if (values.length > 0) rows.push({ table: table.name, values });
    }
    return { statements, rows, result } satisfies Template;
  });

const restore = (sql: SqlClient.SqlClient, template: Template) =>
  sql.withTransaction(
    Effect.gen(function* () {
      for (const statement of template.statements) yield* sql.unsafe(statement);
      for (const { table, values } of template.rows) {
        for (const row of values) {
          const columns = Object.keys(row);
          yield* sql.unsafe(
            `INSERT OR REPLACE INTO ${quote(table)} (${columns.map(quote).join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
            columns.map((column) => row[column]),
          );
        }
      }
    }),
  );

export const restoreOrBuild = <A, E, R>(
  sql: SqlClient.SqlClient,
  migrate: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const [found] = yield* sql<{ n: number }>`SELECT count(*) AS n FROM sqlite_master`;
    if (Number(found?.n) > 0) return yield* migrate;
    const template = store.__hbotsMigrationTemplate;
    if (template) {
      yield* restore(sql, template);
      return template.result as A;
    }
    const result = yield* migrate;
    store.__hbotsMigrationTemplate = yield* capture(sql, result);
    return result;
  });
