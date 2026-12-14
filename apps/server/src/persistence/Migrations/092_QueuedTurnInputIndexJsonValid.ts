import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Databases that ran migration 86 before its json_valid guard reject malformed user messages.
  // hbots hold rollback-index-names: upstream rebuilds the old name, which 1.67.95 forces with
  // INDEXED BY on a read without json_valid ("no query solution" after a rollback). Keep it and
  // build the guarded index under its own name, which ProjectionStore forces.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_queued_input_valid_idx
    ON orchestration_v2_projection_turn_items(run_id)
    WHERE type = 'user_message'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.inputIntent') = 'queued_turn'
  `;
});
