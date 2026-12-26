// hbots: run the real migrations once per Vitest worker, then copy the resulting schema and seed
// rows into every later EMPTY database. A fresh migration run costs about 0.7 s of CPU, and many
// suites build one database per test. Only an empty database with no target migration takes the
// copy; persistence/ (the migration tests) always runs the real chain.
// SERVER_TEST_MIGRATION_TEMPLATE=0 turns it off.
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, vi } from "vite-plus/test";

import type * as Migrations from "../persistence/Migrations.ts";

vi.mock("../persistence/Migrations.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof Migrations>();
  const template = await import("./migrationTemplate.ts");
  const runMigrations = (options: Migrations.RunMigrationsOptions = {}) =>
    Effect.gen(function* () {
      const skip =
        process.env.SERVER_TEST_MIGRATION_TEMPLATE === "0" ||
        options.toMigrationInclusive !== undefined ||
        /[\\/]src[\\/]persistence[\\/]/.test(expect.getState().testPath ?? "");
      if (skip) return yield* actual.runMigrations(options);
      const sql = yield* SqlClient.SqlClient;
      return yield* template.restoreOrBuild(sql, actual.runMigrations(options));
    });
  return { ...actual, runMigrations };
});
