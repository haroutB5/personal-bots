// hbots: personal tests for src/orchestration-v2/ProjectionMaintenance.test.ts, moved out of upstream's file (phase 3 step 2).
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as OrchestrationEventStore from "../../../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../../orchestration-v2/EventStore.ts";
import * as ProjectionMaintenance from "../../../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";

const database = SqlitePersistence.layerMemory;
const eventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(database));
const projectionStoreProvided = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(database),
);
const stores = Layer.mergeAll(database, eventStoreProvided, projectionStoreProvided);
const layerTest = Layer.mergeAll(
  stores,
  OrchestrationEventStore.layer.pipe(Layer.provide(database)),
  EventSink.layer.pipe(Layer.provide(stores)),
  ProjectionMaintenance.layer.pipe(Layer.provide(stores)),
);

const seedLegacyImport = (count: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_legacy_imports (
        thread_id, source_updated_at, shell_imported_at, transcript_imported_at, imported_message_count
      ) VALUES ('thread:legacy-batches', '2026-10-17', '2026-10-17', '2026-10-17', 0)
    `;
    for (let index = 1; index <= count; index += 1) {
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`event:legacy-batch:${index}`}, 'thread', 'thread:legacy-batches', ${index},
          'message.updated', '2026-10-17T00:00:00.000Z', 'server', '{"text":"legacy"}', '{}', 1
        )
      `;
    }
  });

it.effect("deletes imported legacy history in bounded batches with a rest between them", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const sql = yield* SqlClient.SqlClient;
    yield* seedLegacyImport(120);

    const deleteSizes: Array<number> = [];
    const recordDeletes: Statement.Transformer = (statement) => {
      const [query, params] = statement.compile();
      if (query.startsWith("DELETE FROM orchestration_events")) deleteSizes.push(params.length);
      return Effect.succeed(statement);
    };
    const pages = yield* Ref.make(0);
    const result = yield* maintenance
      .pruneEventStore(Ref.update(pages, (count) => count + 1))
      .pipe(Effect.provideService(Statement.CurrentTransformer, recordDeletes));

    assert.equal(result.deletedEventCount, 120);
    // 120 rows at 5 rows a statement, so no delete can block the writer for seconds.
    assert.deepEqual(
      deleteSizes,
      Array.from({ length: 24 }, () => 5),
    );
    // Three event pages and one empty receipt page each rest once.
    assert.equal(yield* Ref.get(pages), 4);
    assert.deepEqual(
      yield* sql`SELECT COUNT(*) AS count FROM orchestration_events WHERE stream_id = 'thread:legacy-batches'`,
      [{ count: 0 }],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("resumes a failed pass from the last completed page", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const sql = yield* SqlClient.SqlClient;
    yield* seedLegacyImport(120);

    const pages = yield* Ref.make(0);
    const interrupted = yield* Effect.exit(
      maintenance.pruneEventStore(
        Ref.updateAndGet(pages, (count) => count + 1).pipe(
          Effect.flatMap((count) =>
            count === 1 ? Effect.die(new Error("pass interrupted")) : Effect.void,
          ),
        ),
      ),
    );
    assert.isTrue(interrupted._tag === "Failure");

    assert.deepEqual(
      yield* sql<{ readonly last_sequence: number }>`
        SELECT last_sequence FROM orchestration_v2_projection_metadata
        WHERE projection_name = 'event-log-compaction-legacy-events-cursor'
      `,
      [{ last_sequence: 50 }],
    );

    let firstPageCursor: number | undefined;
    const recordFirstPage: Statement.Transformer = (statement) => {
      const [query, params] = statement.compile();
      if (
        firstPageCursor === undefined &&
        query.includes("INDEXED BY idx_orchestration_events_application_sequence") &&
        query.includes("event.sequence >")
      ) {
        firstPageCursor = Number(params[0]);
      }
      return Effect.succeed(statement);
    };
    const resumed = yield* maintenance
      .pruneEventStore()
      .pipe(Effect.provideService(Statement.CurrentTransformer, recordFirstPage));

    assert.equal(firstPageCursor, 50);
    assert.equal(resumed.deletedEventCount, 70);
    assert.isTrue(resumed.drained);
    assert.deepEqual(
      yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_projection_metadata
        WHERE projection_name IN (
          'event-log-compaction-events-cursor',
          'event-log-compaction-legacy-events-cursor',
          'event-log-compaction-receipts-cursor'
        )
      `,
      [{ count: 0 }],
    );
    assert.deepEqual(
      yield* sql`SELECT COUNT(*) AS count FROM orchestration_events WHERE stream_id = 'thread:legacy-batches'`,
      [{ count: 0 }],
    );
  }).pipe(Effect.provide(layerTest)),
);
