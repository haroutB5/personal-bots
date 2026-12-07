import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The predicate as shipped, not imported: a later edit of DEFERRED_COMMAND_MESSAGE_CONDITION must
// come with its own rebuild migration, and the forced-index plan test fails until it does.
const TRIM_WHITESPACE =
  " \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
const TEXT = `json_extract(payload_json, '$.text')`;
const DEFERRED_COMMAND_PREDICATE = `role = 'user' AND CASE WHEN json_valid(payload_json) THEN (
  lower(trim(${TEXT}, '${TRIM_WHITESPACE}')) = '/compact'
  OR trim(${TEXT}, '${TRIM_WHITESPACE}') GLOB '/goal*'
) ELSE 0 END`;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // A turn start finds these few rows of a long thread without reading the rest of its history.
  // The reads in ProjectionStore.getTurnStartContext must spell the same predicates.
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_deferred_command_idx
    ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
    WHERE ${DEFERRED_COMMAND_PREDICATE}
  `);
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_routable_idx
    ON orchestration_v2_projection_subagents(thread_id, subagent_id)
    WHERE origin = 'provider_native' AND status = 'completed'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_context_transfers_fork_idx
    ON orchestration_v2_projection_context_transfers(target_thread_id)
    WHERE type = 'fork'
  `;
});
