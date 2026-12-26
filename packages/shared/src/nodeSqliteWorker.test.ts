import * as NodeTimersPromises from "node:timers/promises";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqliteClient from "./nodeSqliteClient.ts";
import {
  createSqliteWalProbe,
  SQLITE_WORKER_ENV,
  type SqliteSlowCommit,
  type SqliteWorkerConnectOptions,
  SqliteWorkerClient,
  SqliteWorkerFailure,
  sqliteWorkerEnabled,
} from "./nodeSqliteWorker.ts";

const SLOW_SELECT = `
  WITH RECURSIVE cnt(x) AS (
    SELECT 1
    UNION ALL
    SELECT x + 1 FROM cnt WHERE x < 400000
  )
  SELECT sum(x) FROM cnt
`;

// oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- the timer is the probe for main-thread freedom; the abandoned-failure case has no Effect event.
const realSleep = (ms: number) => Effect.promise(() => NodeTimersPromises.setTimeout(ms));

const tempDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-worker-" });
  return path.join(directory, "state.sqlite");
});

const startClient = (filename: string, extra: Partial<SqliteWorkerConnectOptions> = {}) =>
  Effect.acquireRelease(
    Effect.promise(() =>
      SqliteWorkerClient.start({
        filename,
        readonly: false,
        allowExtension: false,
        prepareCacheSize: 200,
        prepareCacheTtlMs: 10 * 60_000,
        ...extra,
      }),
    ),
    (client) => Effect.promise(() => client.close()),
  );

const sendRows = (client: SqliteWorkerClient, sql: string, params: ReadonlyArray<unknown> = []) =>
  client.send({ sql, params, mode: "rows", safeIntegers: false, unprepared: false })
    .promise as Promise<ReadonlyArray<Record<string, unknown>>>;

it.effect("treats the documented off words as the kill switch", () =>
  Effect.sync(() => {
    for (const value of ["off", "0", "false", "no", "disabled", " OFF "]) {
      assert.equal(sqliteWorkerEnabled(value), false, value);
    }
    for (const value of [undefined, "", "on", "1", "true", "yes"]) {
      assert.equal(sqliteWorkerEnabled(value), true, String(value));
    }
  }),
);

it.effect("runs statements in the order they were sent", () =>
  Effect.gen(function* () {
    const filename = yield* tempDatabase;
    const client = yield* startClient(filename);
    yield* Effect.promise(() =>
      sendRows(
        client,
        "CREATE TABLE ordered(id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL)",
      ),
    );

    // Sent synchronously, before any response is awaited: this is the bridge's FIFO.
    const inserts = Array.from(
      { length: 40 },
      (_, index) =>
        client.send({
          sql: "INSERT INTO ordered(value) VALUES (?)",
          params: [`v${index}`],
          mode: "rows",
          safeIntegers: false,
          unprepared: false,
        }).promise,
    );
    yield* Effect.promise(() => Promise.all(inserts));

    const rows = yield* Effect.promise(() =>
      sendRows(client, "SELECT value FROM ordered ORDER BY id"),
    );
    assert.deepEqual(
      rows.map((row) => row.value),
      Array.from({ length: 40 }, (_, index) => `v${index}`),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps the queue usable after an interrupted response is abandoned", () =>
  Effect.gen(function* () {
    const filename = yield* tempDatabase;
    const client = yield* startClient(filename);
    yield* Effect.promise(() => sendRows(client, "CREATE TABLE abandoned(value INTEGER NOT NULL)"));

    const slow = client.send({
      sql: SLOW_SELECT,
      params: [],
      mode: "rows",
      safeIntegers: false,
      unprepared: false,
    });
    // The caller no longer waits, as an interrupted Effect fiber would.
    client.abandon(slow.id);
    const insert = client.send({
      sql: "INSERT INTO abandoned(value) VALUES (42)",
      params: [],
      mode: "rows",
      safeIntegers: false,
      unprepared: false,
    });
    yield* Effect.promise(() => insert.promise);
    const rows = yield* Effect.promise(() => sendRows(client, "SELECT value FROM abandoned"));
    assert.deepEqual(rows, [{ value: 42 }]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a failure from an abandoned request does not fail the worker", () =>
  Effect.gen(function* () {
    const filename = yield* tempDatabase;
    const client = yield* startClient(filename);
    yield* Effect.promise(() =>
      sendRows(client, "CREATE TABLE abandoned_failure(value TEXT NOT NULL UNIQUE)"),
    );
    yield* Effect.promise(() =>
      sendRows(client, "INSERT INTO abandoned_failure(value) VALUES ('taken')"),
    );
    const duplicate = client.send({
      sql: "INSERT INTO abandoned_failure(value) VALUES ('taken')",
      params: [],
      mode: "rows",
      safeIntegers: false,
      unprepared: false,
    });
    client.abandon(duplicate.id);
    // Let the worker report the constraint failure it no longer owes anyone.
    yield* realSleep(20);
    const rows = yield* Effect.promise(() =>
      sendRows(client, "SELECT count(*) AS count FROM abandoned_failure"),
    );
    assert.deepEqual(rows, [{ count: 1 }]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("fails visibly once the worker is gone instead of retrying", () =>
  Effect.gen(function* () {
    const filename = yield* tempDatabase;
    const client = yield* Effect.promise(() =>
      SqliteWorkerClient.start({
        filename,
        readonly: false,
        allowExtension: false,
        prepareCacheSize: 200,
        prepareCacheTtlMs: 10 * 60_000,
      }),
    );
    client.dispose();
    const error = yield* Effect.promise(() =>
      client
        .send({
          sql: "SELECT 1",
          params: [],
          mode: "rows",
          safeIntegers: false,
          unprepared: false,
        })
        .promise.then(
          () => undefined,
          (cause: unknown) => cause,
        ),
    );
    assert.instanceOf(error, SqliteWorkerFailure);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps a transaction whole against a concurrent write", () =>
  Effect.gen(function* () {
    const filename = yield* tempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE audit(id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL)`;

      const inserted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const transaction = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO audit(value) VALUES ('a')`;
            yield* Deferred.succeed(inserted, undefined);
            yield* Deferred.await(release);
            yield* sql`INSERT INTO audit(value) VALUES ('b')`;
          }),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));

      yield* Deferred.await(inserted);
      // This write has to queue behind the open transaction, not land inside it.
      const outside = yield* sql`INSERT INTO audit(value) VALUES ('c')`.pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* realSleep(50);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(transaction);
      yield* Fiber.join(outside);

      const values = yield* sql<{ readonly value: string }>`
        SELECT value FROM audit ORDER BY id
      `.pipe(Effect.map((rows) => rows.map((row) => row.value)));
      assert.deepEqual(values, ["a", "b", "c"]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rolls back an interrupted transaction before the connection is reused", () =>
  Effect.gen(function* () {
    const filename = yield* tempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE audit(value TEXT NOT NULL)`;
      const inserted = yield* Deferred.make<void>();
      const transaction = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO audit(value) VALUES ('partial')`;
            yield* Deferred.succeed(inserted, undefined);
            yield* sql.unsafe(SLOW_SELECT);
          }),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));

      yield* Deferred.await(inserted);
      yield* realSleep(20);
      yield* Fiber.interrupt(transaction);

      assert.deepEqual(yield* sql`SELECT value FROM audit`, []);
      // A ROLLBACK left open would make this begin fail or nest.
      yield* sql.withTransaction(sql`INSERT INTO audit(value) VALUES ('after')`);
      const values = yield* sql<{ readonly value: string }>`SELECT value FROM audit`.pipe(
        Effect.map((rows) => rows.map((row) => row.value)),
      );
      assert.deepEqual(values, ["after"]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps constraint and BigInt behaviour through the worker", () =>
  Effect.gen(function* () {
    const filename = yield* tempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE constrained(name TEXT NOT NULL UNIQUE)`;
      yield* sql`INSERT INTO constrained VALUES ('taken')`;
      const duplicate = yield* sql`INSERT INTO constrained VALUES ('taken')`.pipe(Effect.flip);
      assert(duplicate.reason._tag === "UniqueViolation");
      assert.equal(duplicate.reason.constraint, "constrained.name");

      const big = yield* sql<{ readonly value: bigint }>`SELECT 9007199254740993 AS value`.pipe(
        Effect.provideService(SqlClient.SafeIntegers, true),
      );
      assert.equal(big[0]?.value, 9007199254740993n);
    }).pipe(Effect.provide(SqliteClient.layer({ filename })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("T3CODE_SQLITE_WORKER=off builds the in-thread path", () => {
  const previous = process.env[SQLITE_WORKER_ENV];
  process.env[SQLITE_WORKER_ENV] = "off";
  return Effect.gen(function* () {
    const filename = yield* tempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE offpath(value TEXT NOT NULL)`;
      yield* sql`INSERT INTO offpath VALUES ('inline')`;
      assert.deepEqual(yield* sql`SELECT value FROM offpath`, [{ value: "inline" }]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename })));
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.ensuring(
      Effect.sync(() => {
        if (previous === undefined) delete process.env[SQLITE_WORKER_ENV];
        else process.env[SQLITE_WORKER_ENV] = previous;
      }),
    ),
  );
});

// A write that cannot finish inside a 50 ms main-thread timer. Inline it holds
// the event loop, so the timer cannot win; on the worker the loop stays free.
const BLOCKING_WRITE = `
  INSERT INTO timer_probe(value)
  WITH RECURSIVE cnt(x) AS (
    SELECT 1
    UNION ALL
    SELECT x + 1 FROM cnt WHERE x < 2000000
  )
  SELECT x FROM cnt
`;

const writeRace = (worker: boolean) =>
  Effect.gen(function* () {
    const filename = yield* tempDatabase;
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE timer_probe(value INTEGER)`;
      const winner = yield* sql
        .unsafe(BLOCKING_WRITE)
        .pipe(
          Effect.as("write" as const),
          Effect.race(realSleep(50).pipe(Effect.as("timer" as const))),
        );
      return winner;
    }).pipe(Effect.provide(SqliteClient.layer({ filename, worker })));
  }).pipe(Effect.provide(NodeServices.layer));

it.effect("keeps the main thread free while the worker runs a blocking write", () =>
  Effect.gen(function* () {
    assert.equal(yield* writeRace(true), "timer");
  }),
);

it.effect("blocks the main thread while the inline path runs the same write", () =>
  Effect.gen(function* () {
    assert.equal(yield* writeRace(false), "write");
  }),
);

it.effect("classifies SQLITE_BUSY through the worker as a lock timeout", () =>
  Effect.gen(function* () {
    const filename = yield* tempDatabase;
    const other = new NodeSqlite.DatabaseSync(filename);
    yield* Effect.addFinalizer(() => Effect.sync(() => other.close()));
    other.exec("PRAGMA journal_mode = WAL");
    other.exec("CREATE TABLE locked(value TEXT NOT NULL)");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 0`;
      other.exec("BEGIN IMMEDIATE");
      const error = yield* sql`INSERT INTO locked VALUES ('blocked')`.pipe(Effect.flip);
      assert.equal(error.reason._tag, "LockTimeoutError");
      other.exec("COMMIT");
      yield* sql`INSERT INTO locked VALUES ('after')`;
      assert.deepEqual(yield* sql`SELECT value FROM locked`, [{ value: "after" }]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, worker: true })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

// `slowCommitMs: 0` makes every COMMIT count as slow, so no test has to wait for a slow disk.
const commitReports = (extra: Partial<SqliteWorkerConnectOptions>) =>
  Effect.gen(function* () {
    const filename = yield* tempDatabase;
    const reports: Array<SqliteSlowCommit> = [];
    const client = yield* startClient(filename, {
      ...extra,
      onSlowCommit: (report) => reports.push(report),
    });
    const run = (sql: string) => Effect.promise(() => sendRows(client, sql));
    yield* run("PRAGMA journal_mode = WAL");
    yield* run("CREATE TABLE notes(value TEXT NOT NULL)");
    return { client, reports, run };
  });

it.effect("reports a slow COMMIT with its WAL frames and the machine's pressure", () =>
  Effect.gen(function* () {
    const walProbe = createSqliteWalProbe();
    const { reports, run } = yield* commitReports({ slowCommitMs: 0, walProbe });
    // As the checkpoint worker leaves it: 7 frames at its last look, checkpointing now.
    Atomics.store(new Int32Array(walProbe), 0, 7);
    Atomics.store(new Int32Array(walProbe), 1, 1);

    yield* run("BEGIN");
    yield* run("INSERT INTO notes VALUES ('one')");
    assert.equal(reports.length, 0);
    yield* run("COMMIT");
    yield* run("SELECT 1");

    assert.equal(reports.length, 1);
    const report = reports[0]!;
    assert.isFalse(report.failed);
    assert.isAtLeast(report.durationMs, 0);
    assert.equal(report.walFramesBefore, 7);
    assert.isAbove(report.walFramesAfter!, 0);
    assert.isAtLeast(report.walFramesBackfilled!, 0);
    assert.isTrue(report.checkpointRunning);
    if (yield* (yield* FileSystem.FileSystem).exists("/proc/pressure/io")) {
      assert.isNumber(report.ioPressure?.someAvg10);
      assert.isNumber(report.memoryPressure?.someAvg10);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("leaves the checkpoint fields empty when no checkpointer has reported", () =>
  Effect.gen(function* () {
    const { reports, run } = yield* commitReports({
      slowCommitMs: 0,
      walProbe: createSqliteWalProbe(),
    });
    yield* run("BEGIN");
    yield* run("INSERT INTO notes VALUES ('one')");
    yield* run("COMMIT");
    yield* run("SELECT 1");
    assert.isNull(reports[0]!.walFramesBefore);
    assert.isFalse(reports[0]!.checkpointRunning);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reports a slow COMMIT that failed", () =>
  Effect.gen(function* () {
    const { reports, run } = yield* commitReports({ slowCommitMs: 0 });
    yield* run("PRAGMA foreign_keys = ON");
    yield* run("CREATE TABLE parent(id INTEGER PRIMARY KEY)");
    yield* run(
      "CREATE TABLE child(parent INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)",
    );
    yield* run("BEGIN");
    yield* run("INSERT INTO child VALUES (1)");
    const error = yield* run("COMMIT").pipe(Effect.catchDefect((defect) => Effect.succeed(defect)));
    assert.instanceOf(error, SqliteWorkerFailure);
    yield* run("ROLLBACK");

    assert.equal(reports.length, 1);
    assert.isTrue(reports[0]!.failed);
    assert.isNull(reports[0]!.walFramesBefore);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("says nothing about a COMMIT under 500 ms", () =>
  Effect.gen(function* () {
    const { reports, run } = yield* commitReports({});
    yield* run("BEGIN");
    yield* run("INSERT INTO notes VALUES ('one')");
    yield* run("COMMIT");
    yield* run("SELECT 1");
    assert.equal(reports.length, 0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("logs the slow COMMIT of a client transaction", () => {
  const logged: Array<unknown> = [];
  const logger = Logger.make(({ message }) => {
    logged.push(message);
  });
  return Effect.gen(function* () {
    const filename = yield* tempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE notes(value TEXT NOT NULL)`;
      yield* sql.withTransaction(sql`INSERT INTO notes VALUES ('one')`);
    }).pipe(
      Effect.provide(
        SqliteClient.layer({ filename, worker: true, slowCommitMs: 0 }).pipe(
          Layer.provideMerge(Logger.layer([logger])),
        ),
      ),
    );
    const slow = logged.filter((message) => JSON.stringify(message).includes("SQLite slow COMMIT"));
    assert.equal(slow.length, 1);
    assert.include(JSON.stringify(slow[0]), "state.sqlite");
  }).pipe(Effect.provide(NodeServices.layer));
});
