import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // hbots hold rollback-index-names: upstream also drops idx_orch_events_stream_sequence here, but
  // 1.68.18's ThreadFind names it, so a rollback would break search inside a thread. Drop it in a
  // later migration, once no rollback target names it. Lookups by command id always name a command,
  // and streamed provider events have none, so that index can be partial.
  yield* sql`DROP INDEX IF EXISTS idx_orch_events_command_id`;
  yield* sql`
    CREATE INDEX idx_orch_events_command_id
    ON orchestration_events(command_id)
    WHERE command_id IS NOT NULL
  `;
});
