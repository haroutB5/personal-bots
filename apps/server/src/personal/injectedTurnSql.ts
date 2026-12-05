/**
 * The SQL twin of the client's `injectedTurnKind`: a user-role row the app or
 * the bot's machinery wrote, which the chat hides. The chat list preview and
 * message search skip the same rows. Column names are `PersonalProjectionRelations.messages`.
 */
import {
  PERSONAL_CHAT_NOTICE_CONTEXT_KIND,
  PERSONAL_TASK_MESSAGE_CONTEXT_KIND,
} from "@t3tools/contracts";

/** The notices `isServerTurnNotice` names: the server's own turn messages. */
const SERVER_TURN_NOTICES = [
  "usage-limit-resumed",
  "team-bot-answer",
  "release-landed",
  "model-fallback-resumed",
];

const markerPayload = (row: string, kind: string, field: string) => `(
  SELECT json_extract(rec.value, '$.payload.${field}')
  FROM json_each(${row}.context_json, '$.records') rec
  WHERE json_extract(rec.value, '$.kind') = '${kind}'
  LIMIT 1
)`;

/** True for a row the chat hides. `row` is the alias of a messages relation, from code only. */
export const injectedTurnSql = (row: string): string => {
  const notice = markerPayload(row, PERSONAL_CHAT_NOTICE_CONTEXT_KIND, "notice");
  const taskTurn = markerPayload(row, PERSONAL_TASK_MESSAGE_CONTEXT_KIND, "turn");
  return `(
    ${row}.role = 'user'
    AND COALESCE(${row}.created_by, '') <> 'user'
    AND ${row}.scheduled_task_id IS NULL
    AND json_extract(${row}.context_json, '$.guest') IS NULL
    AND CASE
      WHEN ${notice} IS NOT NULL
        THEN ${notice} IN (${SERVER_TURN_NOTICES.map((name) => `'${name}'`).join(", ")})
      WHEN ${taskTurn} IS NOT NULL THEN ${taskTurn} = 'continuation'
      WHEN ${row}.message_id GLOB 'personal-task-*-[0-9]*' AND (
        ${row}.text LIKE '[Task continuation]%'
        OR ${row}.text LIKE '[Delegated task from %'
        OR ${row}.text LIKE '[Routine task]%'
        OR ${row}.text LIKE '[Task from you]%'
      ) THEN ${row}.text LIKE '[Task continuation]%'
      WHEN ${row}.message_id GLOB 'personal-task-steer-*'
        AND ltrim(${row}.text, char(9, 10, 13, 32)) GLOB 'Task runner: task "*' THEN 1
      WHEN ${row}.message_id GLOB 'personal-continue:*' THEN 1
      ELSE COALESCE(
        ${row}.created_by = 'agent' AND ${row}.creation_source IN ('provider', 'server'), 0
      )
    END
  )`;
};
