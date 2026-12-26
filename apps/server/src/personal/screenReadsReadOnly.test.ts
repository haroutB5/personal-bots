/**
 * Screen and status reads answer while the database writer is busy: they run on a
 * reader, which sees everything committed and waits for nobody.
 */
import * as NodePath from "node:path";

import { ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as PersonalBrowser from "./browser/PersonalBrowser.ts";
import { PersonalEngine } from "./engine/PersonalEngine.ts";
import { PersonalEngineV2Live } from "./engine/PersonalEngineV2Live.ts";
import * as PersonalLoginRequestService from "./secrets/PersonalLoginRequestService.ts";
import * as PersonalLoginService from "./secrets/PersonalLoginService.ts";
import * as PersonalTaskService from "./tasks/PersonalTaskService.ts";
import * as PersonalVoiceCallRepository from "./voiceCalls/PersonalVoiceCallRepository.ts";

const threadId = ThreadId.make("thread-screen");

const makeLayer = () =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "screen-reads-" });
      const persistence = SqlitePersistence.layerFromPath(NodePath.join(dir, "state.sqlite")).pipe(
        Layer.provide(NodeServices.layer),
      );
      return Layer.mergeAll(
        PersonalLoginRequestService.layerLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(PersonalBrowser.PersonalBrowser)({}),
              Layer.mock(PersonalLoginService.PersonalLoginService)({}),
              Layer.mock(PersonalTaskService.PersonalTaskService)({}),
            ),
          ),
        ),
        PersonalVoiceCallRepository.layer,
        PersonalEngineV2Live.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({}),
              Layer.mock(ProjectService)({}),
              Layer.mock(EventSinkV2)({}),
            ),
          ),
        ),
      ).pipe(Layer.provideMerge(persistence));
    }),
  ).pipe(Layer.provide(NodeServices.layer));

/** Runs `read` while a writer transaction holds the database, or says it had to wait. */
const whileTheWriterIsBusy = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The first reader starts its worker; the timed reads below must not pay for that.
    yield* NodeSqliteClient.readOnly(sql`SELECT 1`);
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const writer = yield* Effect.forkChild(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO personal_login_requests (request_id, task_id, thread_id, bot_id, origin,
              label, reason, tab_id, status, saved, created_at, expires_at)
            VALUES ('uncommitted', 'task-1', ${threadId}, 'bot-1', 'https://example.com',
              'Example', '', 'tab-1', 'cancelled', 0, '2026-12-02T00:00:00.000Z',
              '2026-12-02T00:10:00.000Z')
          `;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
        }),
      ),
    );
    yield* Deferred.await(started);
    const result = yield* Effect.race(
      read.pipe(Effect.map((value) => ({ waited: false as const, value }))),
      Effect.sleep("2 seconds").pipe(Effect.as({ waited: true as const })),
    );
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(writer);
    return result;
  });

const insertCommittedLogin = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO personal_login_requests (request_id, task_id, thread_id, bot_id, origin,
      label, reason, tab_id, status, saved, created_at, expires_at)
    VALUES ('committed', 'task-1', ${threadId}, 'bot-1', 'https://example.com', 'Example', '',
      'tab-1', 'filled', 1, '2026-12-01T00:00:00.000Z', '2026-12-01T00:10:00.000Z')
  `;
});

it.live("lists a chat's login requests while the writer is busy", () =>
  Effect.gen(function* () {
    yield* insertCommittedLogin;
    const logins = yield* PersonalLoginRequestService.PersonalLoginRequestService;
    const listed = yield* whileTheWriterIsBusy(logins.list({ threadId }));

    expect(listed.waited).toBe(false);
    if (!listed.waited) {
      expect(listed.value.requests.map((request) => request.requestId)).toEqual(["committed"]);
    }
  }).pipe(Effect.provide(makeLayer()), Effect.scoped),
);

it.live("lists a chat's voice calls and opens a transcript while the writer is busy", () =>
  Effect.gen(function* () {
    const calls = yield* PersonalVoiceCallRepository.PersonalVoiceCallRepository;
    const read = yield* whileTheWriterIsBusy(
      Effect.all([calls.listByThread(threadId, 10), calls.getTranscript("call-1")]),
    );

    expect(read.waited).toBe(false);
  }).pipe(Effect.provide(makeLayer()), Effect.scoped),
);

it.live("reads running tasks' live status while the writer is busy", () =>
  Effect.gen(function* () {
    const engine = yield* PersonalEngine;
    const read = yield* whileTheWriterIsBusy(
      Effect.all([engine.liveToolSteps([threadId]), engine.liveReplyTexts([threadId])]),
    );

    expect(read.waited).toBe(false);
  }).pipe(Effect.provide(makeLayer()), Effect.scoped),
);
