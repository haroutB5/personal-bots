// The chat list preview and message search skip the rows the chat hides (Harout, 5 Dec 2026:
// "keep it in the background"). The SQL must agree with the client's `injectedTurnKind`.
import {
  PERSONAL_CHAT_NOTICE_CONTEXT_KIND,
  PERSONAL_TASK_MESSAGE_CONTEXT_KIND,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { PERSONAL_V2_RELATIONS } from "./engine/PersonalProjectionRelationsV2Live.ts";
import { injectedTurnSql } from "./injectedTurnSql.ts";
import { seedV2Message, type SeedMessage } from "./test/v2ProjectionSeed.ts";

const context = (kind: string, payload: object) => ({
  version: 1,
  records: [{ version: 1, contextId: kind, label: kind, kind, payload }],
});
const notice = (name: string) => context(PERSONAL_CHAT_NOTICE_CONTEXT_KIND, { notice: name });
const task = (turn: string) => context(PERSONAL_TASK_MESSAGE_CONTEXT_KIND, { turn });
const SERVER = { createdBy: "system", creationSource: "server" };
const OWNER = { createdBy: "user", creationSource: "mobile" };
const HELPER = { createdBy: "agent", creationSource: "provider" };
const STUCK = 'Task runner: task "Fix" (t-1) may be stuck.';

type Case = Omit<SeedMessage, "threadId">;

const HIDDEN: ReadonlyArray<Case> = [
  { messageId: "w-1", text: "The helper's report", ...HELPER },
  {
    messageId: "w-2",
    text: "Delegated task n-1 reached a terminal state.",
    createdBy: "agent",
    creationSource: "server",
  },
  { messageId: "personal-continue:3f", text: "Continue.", ...SERVER },
  {
    messageId: "personal-task-t-1",
    text: "[Task continuation] done",
    context: task("continuation"),
    ...SERVER,
  },
  { messageId: "personal-task-old-2", text: "[Task continuation] These finished." },
  {
    messageId: "personal-release-notice-x",
    text: "Release notice",
    context: notice("release-landed"),
    ...SERVER,
  },
  { messageId: "n-1", text: "Continue.", context: notice("usage-limit-resumed"), ...SERVER },
  { messageId: "n-2", text: "Continue.", context: notice("model-fallback-resumed") },
  { messageId: "n-3", text: "You approved.", context: notice("team-bot-answer") },
  { messageId: "personal-task-steer-9a", text: STUCK, ...SERVER },
];

const SHOWN: ReadonlyArray<Case> = [
  { messageId: "u-1", text: "Hide those too", ...OWNER },
  { messageId: "u-2", text: "", attachments: [{ type: "image" }], ...OWNER },
  { messageId: "personal-task-abc-2", text: "[Task continuation] pasted by hand", ...OWNER },
  { messageId: "personal-task-steer-u", text: STUCK, ...OWNER },
  { messageId: "phone-reply:c1", text: "yes go", ...SERVER },
  { messageId: "voice-call:1", text: "Ship it", ...SERVER },
  {
    messageId: "r-1",
    text: "Morning summary",
    createdBy: "agent",
    creationSource: "server",
    scheduledTaskId: "routine-1",
  },
  {
    messageId: "g-1",
    text: "Guest: hi",
    createdBy: "agent",
    creationSource: "server",
    context: { version: 1, records: [], guest: { name: "Ana" } },
  },
  { messageId: "m-1", text: "From another bot", createdBy: "agent", creationSource: "mcp" },
  {
    messageId: "personal-task-t2-1",
    text: "[Delegated task from Opusito]\n\nTitle: Fix",
    context: task("start"),
    ...SERVER,
  },
  { messageId: "personal-task-old-1", text: "[Routine task]\n\nTitle: Brief" },
  { messageId: "personal-task-steer-1a", text: "Update from Opusito: also hide those", ...SERVER },
  { messageId: "n-4", text: "Saved a note", context: notice("memory-saved") },
  { messageId: "a-1", text: "Reply", role: "assistant", ...HELPER },
  { messageId: "o-1", text: "an old row with no creation fields" },
];

it.effect("marks exactly the rows the chat hides", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const row of [...HIDDEN, ...SHOWN]) yield* seedV2Message({ ...row, threadId: "t" });
    const rows = yield* sql<{ readonly id: string; readonly hidden: number }>`
      SELECT m.message_id AS "id", ${sql.unsafe(injectedTurnSql("m"))} AS "hidden"
      FROM ${sql.unsafe(PERSONAL_V2_RELATIONS.messages)} m
    `;
    const hidden = rows.filter((row) => row.hidden === 1).map((row) => row.id);
    expect(hidden.toSorted()).toEqual(HIDDEN.map((row) => row.messageId).toSorted());
    // Never NULL: the callers write AND NOT (...), which would drop a NULL row.
    expect(rows.filter((row) => row.hidden === 0)).toHaveLength(SHOWN.length);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
