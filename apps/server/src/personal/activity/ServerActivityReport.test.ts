import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerActivityReport from "./ServerActivityReport.ts";

const layerFixture = OrchestrationEventStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-server-activity-test-" })),
  Layer.provideMerge(NodeServices.layer),
);

const at = "2026-09-01T00:00:00.000Z";

let ordinal = 0;
const insertRun = (id: string, thread: string, status: string, payload = "{}") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    ordinal += 1;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES (${id}, ${thread}, ${ordinal}, 'codex', ${status}, ${at}, ${payload})
    `;
  });

const clear = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM orchestration_v2_projection_runs`;
  yield* sql`DELETE FROM orchestration_v2_projection_provider_threads`;
  yield* sql`DELETE FROM orchestration_v2_effect_outbox`;
});

const readFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const text = yield* fs.readFileString(`${stateDir}/${ServerActivityReport.SERVER_ACTIVITY_FILE}`);
  return JSON.parse(text) as Record<string, unknown>;
});

/** The time in the file, or null while there is none. */
const reportedAt = readFile.pipe(
  Effect.map((report) => report["at"]),
  Effect.orElseSucceed(() => null),
);
/** The reporter writes with real file calls, which the test clock does not wait for. */
const realPause = TestClock.withLive(Effect.sleep("20 millis"));
/** Moves the clock by whole heartbeats until the file says something other than `before`. */
const nextReport = (before: unknown) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 250; attempt += 1) {
      yield* TestClock.adjust(ServerActivityReport.SERVER_ACTIVITY_HEARTBEAT);
      yield* realPause;
      const now = yield* reportedAt;
      if (now !== before) return now;
    }
    return before;
  });
/** The time in the file once no write is on its way any more. */
const settledReport = Effect.gen(function* () {
  let last = yield* reportedAt;
  for (let same = 0; same < 5;) {
    yield* realPause;
    const now = yield* reportedAt;
    same = now === last ? same + 1 : 0;
    last = now;
  }
  return last;
});

describe("ServerActivityReport", () => {
  it.effect("calls the server busy for exactly the work a restart would cut off", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const read = ServerActivityReport.readServerActivity;
      const idle = { busy: false, waiting: false };
      const busy = { busy: true, waiting: false };
      expect(yield* read).toEqual(idle);

      yield* insertRun("done", "thread-0", "completed");
      expect(yield* read).toEqual(idle);
      for (const status of ["queued", "preparing", "starting", "running"]) {
        yield* insertRun(status, "thread-1", status);
        expect(yield* read, status).toEqual(busy);
        yield* clear;
      }

      // Neither can start by itself, and both can sit for days.
      yield* insertRun("held", "thread-1", "queued", '{"queueHeld":true}');
      expect(yield* read).toEqual(idle);
      yield* insertRun("asks", "thread-2", "waiting");
      yield* insertRun("behind", "thread-2", "queued");
      expect(yield* read).toEqual({ busy: false, waiting: true });
      yield* insertRun("other", "thread-3", "queued");
      expect(yield* read).toEqual({ busy: true, waiting: true });
      yield* clear;

      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, provider, status, updated_at, payload_json
        ) VALUES ('agent', 'thread-4', 'claudeAgent', 'idle', ${at},
          ${JSON.stringify({ pendingBackgroundTasks: [{ kind: "subagent", taskId: "t" }] })})
      `;
      expect(yield* read).toEqual(busy);
      yield* clear;

      const insertEffect = (status: string, availableAt: string) => sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          available_at, created_at, updated_at
        ) VALUES ('effect', 'command', 'thread-5', 'terminal.cleanup', '{}', ${status},
          ${availableAt}, ${at}, ${at})
      `;
      const now = DateTime.formatIso(yield* DateTime.now);
      const later = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
      for (const [status, availableAt, expected] of [
        ["pending", now, busy],
        ["running", later, busy],
        ["pending", later, idle],
        ["succeeded", now, idle],
      ] as const) {
        yield* insertEffect(status, availableAt);
        expect(yield* read, `${status} ${availableAt}`).toEqual(expected);
        yield* clear;
      }
    }).pipe(Effect.provide(layerFixture)),
  );

  it.effect("writes who it is, when it looked and since when it is idle", () =>
    Effect.gen(function* () {
      const report = yield* ServerActivityReport.makeServerActivityReporter;
      const start = DateTime.formatIso(yield* DateTime.now);
      yield* report;
      expect(yield* readFile).toEqual({
        schema: 1,
        pid: process.pid,
        at: start,
        busy: false,
        waiting: false,
        idleSince: start,
      });

      yield* TestClock.adjust("30 seconds");
      yield* report;
      expect(yield* readFile).toMatchObject({ idleSince: start });
      expect((yield* readFile)["at"]).not.toBe(start);

      yield* insertRun("running", "thread-1", "running");
      yield* report;
      expect(yield* readFile).toMatchObject({ busy: true, idleSince: null });

      yield* clear;
      yield* TestClock.adjust("5 seconds");
      yield* report;
      // A new idle stretch, not the old one.
      expect((yield* readFile)["idleSince"]).toBe(DateTime.formatIso(yield* DateTime.now));
    }).pipe(Effect.provide(layerFixture)),
  );

  it.effect("keeps the file fresh while nothing happens, and leaves it old when a read fails", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* Effect.gen(function* () {
        const first = yield* nextReport(null);
        expect(first).not.toBeNull();
        expect(yield* nextReport(first)).not.toBe(first);
        yield* sql`ALTER TABLE orchestration_v2_effect_outbox RENAME TO outbox_gone`;
        const last = yield* settledReport;
        yield* TestClock.adjust("60 seconds");
        expect(yield* settledReport).toBe(last);
      }).pipe(Effect.provide(ServerActivityReport.layer));
    }).pipe(Effect.provide(layerFixture)),
  );
});
