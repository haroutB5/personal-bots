// hbots: the real migrations run once per Vitest worker (about 0.7 s of CPU); later EMPTY databases
// get a copy of the schema and seed rows. A database with a target migration, persistence/ folders and
// *Migration* test files always run the real chain. SERVER_TEST_MIGRATION_TEMPLATE=0 turns it off.
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, vi } from "vite-plus/test";

import type * as Migrations from "../persistence/Migrations.ts";

vi.mock("../persistence/Migrations.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof Migrations>();
  const template = await import("./migrationTemplate.ts");
  const runMigrations = Effect.fn("migrationTemplate.runMigrations")(function* (
    options: Migrations.RunMigrationsOptions = {},
  ) {
    const skip =
      process.env.SERVER_TEST_MIGRATION_TEMPLATE === "0" ||
      options.toMigrationInclusive !== undefined ||
      /[\\/]persistence[\\/]|Migration[^\\/]*\.test\.ts$/.test(expect.getState().testPath ?? "");
    if (skip) return yield* actual.runMigrations(options);
    const sql = yield* SqlClient.SqlClient;
    return yield* template.restoreOrBuild(sql, actual.runMigrations(options));
  });
  return { ...actual, runMigrations };
});
