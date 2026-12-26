import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { createSqliteWalProbe, sqliteWorkerEnabled } from "@t3tools/shared/nodeSqliteWorker";

import {
  BUILD_MIGRATION_HEAD,
  checkMigrations,
  checkDatabaseFile,
  isDatabaseBusy,
  runMigrations,
} from "./Migrations.ts";
import { missingDatabaseError } from "./databaseMigrationHead.ts";
import { initializeV2Database } from "./initializeV2Database.ts";
import {
  sqliteCheckpointWorkerEnabled,
  startSqliteCheckpointWorker,
} from "./sqliteCheckpointWorker.ts";
import * as ServerConfig from "../config.ts";
import * as ServerOwnership from "../serverOwnership.ts";

export const WAL_SIZE_LIMIT_BYTES = 128 * 1024 * 1024;

/** FULL fsyncs every commit on the main thread, so a busy disk blocks it; NORMAL fsyncs at checkpoints and a power cut can lose only post-checkpoint commits. `T3CODE_SQLITE_SYNCHRONOUS=full` restores FULL. */
export const sqliteSynchronousFromEnv = (value: string | undefined): "NORMAL" | "FULL" => {
  const normalized = value?.trim().toLowerCase();
  return normalized === "full" || normalized === "2" || normalized === "extra" ? "FULL" : "NORMAL";
};

export const SQLITE_CACHE_DEFAULT_MB = 64;
const SQLITE_CACHE_MAX_MB = 1024;

/** 64 MiB of page cache keeps the big UUID index leaves in memory, where the default 2 MiB reads them from disk on every command. `T3CODE_SQLITE_CACHE_MB=off` keeps SQLite's default and a size from 1 to 1024 sets it. */
export const sqliteCacheMbFromEnv = (value: string | undefined): number | null => {
  const normalized = value?.trim().toLowerCase();
  if (normalized === undefined || normalized === "") return SQLITE_CACHE_DEFAULT_MB;
  if (["off", "0", "false", "no", "default"].includes(normalized)) return null;
  const mb = Number(normalized);
  return Number.isInteger(mb) && mb >= 1 && mb <= SQLITE_CACHE_MAX_MB
    ? mb
    : SQLITE_CACHE_DEFAULT_MB;
};
export const SqliteClientLayer = Context.Reference<typeof NodeSqliteClient.layer>(
  "t3/persistence/Sqlite/SqliteClientLayer",
  { defaultValue: () => NodeSqliteClient.layer },
);

export class ServerOwnsDatabaseError extends Schema.TaggedError<ServerOwnsDatabaseError>()(
  "ServerOwnsDatabaseError",
  { stateDir: Schema.String },
) {
  override get message(): string {
    return `Another T3 Code process, usually a running server, owns ${this.stateDir}, and this CLI would change its database schema. Use the \`t3\` that matches the running server, or stop that server, then retry. The database was not changed.`;
  }
}

// SQLITE_CORRUPT and SQLITE_NOTADB; node:sqlite reports extended codes whose low byte is the primary code.
const DAMAGED_SQLITE_CODES = new Set([11, 26]);

const isDamagedDatabase = (error: SqlError.SqlError): boolean => {
  const seen = new Set<unknown>();
  let cause: unknown = error.cause;
  while (Predicate.isObject(cause) && !seen.has(cause)) {
    seen.add(cause);
    if (typeof cause.errcode === "number" && DAMAGED_SQLITE_CODES.has(cause.errcode & 0xff)) {
      return true;
    }
    cause = cause.cause;
  }
  return false;
};

// Keeps the SqlError type so callers' error channels do not change; the original stays as the cause.
const damagedDatabaseError = (dbPath: string, cause: SqlError.SqlError) =>
  new SqlError.SqlError({
    reason: new SqlError.UnknownError({
      cause,
      operation: "open",
      message: `The T3 Code database at ${dbPath} is damaged or is not a SQLite database, so T3 Code cannot start. To recover, quit T3 Code, then move that file and any -wal and -shm files next to it out of the folder, or replace them with a backup. T3 Code creates a new database on the next start.`,
    }),
  });

// CLI commands open the server's database from another process; migrating behind its owner changes the schema it runs on.
const runMigrationsAsOwner = Effect.fn("SqlitePersistence.runMigrationsAsOwner")(function* () {
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  yield* ServerOwnership.holdServerOwnershipLock(serverRuntimeStatePath).pipe(
    Effect.catchTags({
      ServerAlreadyRunningError: ({ stateDir }) =>
        Effect.fail(new ServerOwnsDatabaseError({ stateDir })),
    }),
  );
  const sql = yield* SqlClient.SqlClient;
  // Existing databases need doctor's offline VACUUM to add pointer maps for this mode.
  const tables = yield* sql<{
    readonly count: number;
  }>`SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'`;
  if (tables[0]?.count === 0) yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
  yield* sql`PRAGMA journal_mode = WAL;`;
  yield* runMigrations();
}, Effect.scoped);

// Unset or unreadable settings fall back to each flag's default.
const readEnv = (name: string) =>
  Config.String(name).pipe(
    Config.option,
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );

/**
 * The last database setup in this process: file check, open, pragmas and migrations. Full
 * telemetry reports it with the startup event.
 */
export const lastSetup: { durationMs?: number; migrated?: boolean } = {};
// Set when a database file starts to open, so the setup time includes the file check and the open.
let openStartedAtMs: number | undefined;

const makeLayerSetup = <E, R>(
  migrate: Effect.Effect<unknown, E, R>,
  options?: {
    readonly cli?: boolean;
    readonly dbPath?: string;
    readonly walProbe?: SharedArrayBuffer | undefined;
  },
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cli = options?.cli === true;
      const dbPath = options?.dbPath;
      const startedAtMs = openStartedAtMs ?? (yield* Clock.currentTimeMillis);
      openStartedAtMs = undefined;
      // CLI and server write from separate processes; wait rather than fail with SQLITE_BUSY.
      yield* sql`PRAGMA busy_timeout = 5000;`;
      const { latest } = yield* checkMigrations();
      yield* sql`PRAGMA foreign_keys = ON;`;
      const synchronousEnv = yield* readEnv("T3CODE_SQLITE_SYNCHRONOUS");
      // FULL fsyncs every event commit; NORMAL syncs only at WAL checkpoints.
      // App crashes lose nothing; OS crashes or power loss can roll back post-checkpoint commits without corruption.
      yield* sql.unsafe(`PRAGMA synchronous = ${sqliteSynchronousFromEnv(synchronousEnv)};`);
      const cacheMb = sqliteCacheMbFromEnv(yield* readEnv("T3CODE_SQLITE_CACHE_MB"));
      if (cacheMb !== null) {
        // Negative = KiB, so the size does not depend on the page size.
        yield* sql.unsafe(`PRAGMA cache_size = -${cacheMb * 1024};`);
      }
      // Upstream 335a33ed708: skip the migrator when the database is already at or past this
      // build (hbots keeps unknown later ids as a warning, see Migrations.ts).
      if (cli) {
        if (latest < BUILD_MIGRATION_HEAD) {
          yield* sql`PRAGMA temp_store = FILE;`;
          yield* migrate;
        } else {
          // A running server owns WAL checkpointing; avoid synchronous checkpoints on a large WAL.
          yield* sql`PRAGMA wal_autocheckpoint = 0;`;
        }
        yield* sql`PRAGMA temp_store = MEMORY;`;
      } else {
        // Existing databases need doctor's offline VACUUM to add pointer maps for this mode.
        const tables = yield* sql<{
          readonly count: number;
        }>`SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'`;
        if (tables[0]?.count === 0) yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
        yield* sql`PRAGMA journal_mode = WAL;`;
        // macOS fsync misses drive caches; F_FULLFSYNC flushes them at checkpoints and is ignored elsewhere.
        yield* sql`PRAGMA checkpoint_fullfsync = ON;`;
        // PASSIVE checkpoints retain peak WAL size until the last connection closes.
        yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);
        if (latest < BUILD_MIGRATION_HEAD) {
          // Index builds sort the entire history. Let SQLite spill to disk on the writer worker.
          yield* sql`PRAGMA temp_store = FILE;`;
          yield* migrate;
        }
        yield* sql`PRAGMA temp_store = MEMORY;`;
        if (
          dbPath !== undefined &&
          sqliteCheckpointWorkerEnabled(yield* readEnv("T3CODE_SQLITE_CHECKPOINT_WORKER"))
        ) {
          const restore = sql`PRAGMA wal_autocheckpoint = 1000`.pipe(
            Effect.tap(() =>
              Effect.logWarning(
                "SQLite checkpoint worker unavailable; restored main-thread auto-checkpoints",
              ),
            ),
            Effect.catchCause((cause) =>
              Effect.logError("Failed to restore SQLite auto-checkpoints", cause),
            ),
          );
          const runFork = Effect.runForkWith(yield* Effect.context<never>());
          const checkpoint = yield* Effect.acquireRelease(
            Effect.promise(() =>
              startSqliteCheckpointWorker({
                filename: dbPath,
                walProbe: options?.walProbe,
                synchronous: sqliteSynchronousFromEnv(synchronousEnv),
                onFailure: () => {
                  runFork(restore);
                },
                onWarning: (message) => {
                  runFork(Effect.logWarning(message));
                },
                onCheckpoint: (result) => {
                  if (result.ms >= 1000)
                    runFork(Effect.logWarning("SQLite background checkpoint", result));
                },
              }),
            ),
            (handle) => Effect.promise(() => handle.stop()),
          );
          if (checkpoint.active) {
            yield* sql`PRAGMA wal_autocheckpoint = 0`;
            // Failure can race startup; never leave the writer without a checkpointer.
            if (!checkpoint.active) yield* restore;
          }
        }
        // Collecting stats scans every page, and stale small-table stats cause scans after growth; use indexes by default.
        // Connections cache stats; reload after deleting them.
        const statTables = yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'`;
        if (statTables.length > 0) {
          yield* sql`DELETE FROM sqlite_stat1;`;
          yield* sql`ANALYZE sqlite_schema;`;
        }
      }
      lastSetup.durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedAtMs);
      lastSetup.migrated = latest < BUILD_MIGRATION_HEAD;
    }).pipe(Effect.withSpan("Sqlite.setup")),
  );

const makeLayerFromPath = <E, R>(
  makeSetup: (dbPath: string, walProbe: SharedArrayBuffer) => Layer.Layer<never, E, R>,
  options?: { readonly workers?: boolean },
) =>
  Effect.fn("makeSqlitePersistenceLive")(function* (dbPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sqliteClientLayer = yield* SqliteClientLayer;
    const workers = options?.workers ?? true;
    openStartedAtMs = yield* Clock.currentTimeMillis;
    yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
    // Read once at startup: one serialized worker owns the writer unless the
    // kill switch is set, and `off` restores the in-thread bridge exactly.
    const worker = workers && sqliteWorkerEnabled(yield* readEnv("T3CODE_SQLITE_WORKER"));
    yield* Effect.logInfo(
      `SQLite connection mode: ${worker ? "worker" : "inline"} (${path.basename(dbPath)})`,
    );

    const openError = <A>(error: A) =>
      SqlError.isSqlError(error) && isDamagedDatabase(error)
        ? damagedDatabaseError(dbPath, error)
        : error;
    const resolved = yield* fs.realPath(dbPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (resolved === undefined) {
      const error = missingDatabaseError(dbPath);
      if (error) return yield* error;
    } else if (yield* fs.exists(`${resolved}-wal`)) {
      yield* checkDatabaseFile(dbPath, { sqliteClientLayer }).pipe(
        // On contention the worker waits up to five seconds without blocking the event loop.
        Effect.catchIf(isDatabaseBusy, () =>
          checkDatabaseFile(dbPath, { writerWorker: true, sqliteClientLayer }),
        ),
        Effect.mapError(openError),
      );
    }
    // The checkpoint worker tells the writer what it sees, for the slow-COMMIT log.
    const walProbe = createSqliteWalProbe();
    return Layer.provideMerge(
      makeSetup(dbPath, walProbe),
      sqliteClientLayer({
        filename: dbPath,
        walProbe,
        // A CLI command opens the database beside the server, so it gets no worker of ours either.
        worker,
        // hbots hold sqlite-writer-worker: upstream passes `writerWorker: true` (its own writer
        // thread plus built-in checkpoint worker). hbots keeps its serialized worker
        // (T3CODE_SQLITE_WORKER) and sqliteCheckpointWorker; both writers at once would double the
        // checkpointers. Flip this to `writerWorker: true` (and drop our checkpoint block) to adopt.
        writerWorker: false,
        readerWorker: workers,
        spanAttributes: {
          "db.name": path.basename(dbPath),
          "service.name": "t3code-server",
        },
      }),
    ).pipe(
      Layer.catchTag("SqlError", (error) =>
        Layer.effect(SqlClient.SqlClient, Effect.fail(openError(error))),
      ),
    );
  }, Layer.unwrap);

// The server's writer already runs on its own worker, so its migrations stay off the main thread.
export const layerFromPath = makeLayerFromPath((dbPath, walProbe) =>
  makeLayerSetup(runMigrations(), { dbPath, walProbe }),
);

export const layerMemory = Layer.provideMerge(
  makeLayerSetup(runMigrations()),
  NodeSqliteClient.layer({ filename: ":memory:", worker: false }),
);

const makeLayerConfig = <E, R>(
  fromPath: (dbPath: string) => Layer.Layer<SqlClient.SqlClient, E, R>,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      yield* initializeV2Database(dbPath);
      return fromPath(dbPath);
    }),
  );

export const layerConfig = makeLayerConfig(layerFromPath);

/** For CLI commands: pending migrations run only while no server owns the T3 home. */
export const layerCliConfig = makeLayerConfig(
  makeLayerFromPath(() => makeLayerSetup(runMigrationsAsOwner(), { cli: true }), {
    workers: false,
  }),
);
