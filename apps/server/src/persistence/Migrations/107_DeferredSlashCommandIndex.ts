import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { DEFERRED_COMMAND_MESSAGE_CONDITION } from "../../orchestration-v2/deferredCommandMessage.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The turn-start read now matches every slash command, so it needs a partial index spelling that.
  // hbots hold rollback-index-names: upstream rebuilds migration 100's index under its old name,
  // which 1.67.95 forces on its /compact and /goal read ("no query solution" after a rollback).
  // Keep it and build the broader index under its own name, which ProjectionStore forces.
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_slash_command_idx
    ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
    WHERE ${DEFERRED_COMMAND_MESSAGE_CONDITION}
  `);
});
