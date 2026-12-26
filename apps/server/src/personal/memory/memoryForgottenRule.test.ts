// A forgotten rule must stop applying also when the full list is sent again into
// a conversation that still holds the older list.
import { PersonalBotId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { personalMemoryTestLayer } from "../test/personalReadsTestLayer.ts";
import { seedV2Thread } from "../test/v2ProjectionSeed.ts";
import { PersonalMemoryService } from "./PersonalMemoryService.ts";

const TestLayer = personalMemoryTestLayer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const BOT = PersonalBotId.make("bot-a");
const THREAD = ThreadId.make("thread-a");
const NATIVE = "pt:native-1";
const REPLACES = "not in it has been forgotten";

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  yield* sql`INSERT INTO personal_bots (bot_id, name, description, instructions, avatar_shape,
    avatar_color, model_selection_json, enabled, sort_order, created_at, updated_at)
    VALUES (${BOT}, ${BOT}, '', '', 'blob', '#1A73E8', '{}', 1, 0, ${now}, ${now})`;
  yield* sql`INSERT INTO personal_bot_threads (thread_id, bot_id, created_at)
    VALUES (${THREAD}, ${BOT}, ${now})`;
  yield* seedV2Thread({ threadId: THREAD, createdAt: now });
});

const rule = (content: string) =>
  Effect.flatMap(PersonalMemoryService, (memory) =>
    memory.save({
      scope: "shared",
      scopeId: null,
      kind: "preference",
      content,
      source: `bot:${BOT}`,
    }),
  );

const forget = (memoryId: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) =>
      sql`UPDATE personal_memory SET deleted_at = '2026-12-26T00:00:00.000Z' WHERE memory_id = ${memoryId}`,
  );

const turn = (send = true) =>
  Effect.gen(function* () {
    const memory = yield* PersonalMemoryService;
    const context = yield* memory.contextForThread({
      threadId: THREAD,
      query: "anything",
      record: false,
      session: { key: NATIVE, nativeThread: NATIVE, fresh: false },
    });
    if (send) yield* memory.confirmPreferencesSent(THREAD, NATIVE);
    return context.block ?? "";
  });

/** Two rules, both given to the chat once. */
const twoRules = Effect.gen(function* () {
  yield* setup;
  const gone = yield* rule("Always say alpha.");
  yield* rule("Always say bravo.");
  yield* turn();
  return gone.memoryId;
});

const expectReplacingList = (block: string) => {
  expect(block).toContain(REPLACES);
  expect(block).toContain("Always say bravo.");
  expect(block).not.toContain("Always say alpha.");
};

it.effect("a failed or stopped send: the next full list replaces the earlier one", () =>
  Effect.gen(function* () {
    const gone = yield* twoRules;
    yield* turn(false);
    yield* forget(gone);
    expectReplacingList(yield* turn());
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("a dropped prompt: the next full list replaces the earlier one", () =>
  Effect.gen(function* () {
    const gone = yield* twoRules;
    const memory = yield* PersonalMemoryService;
    yield* memory.forgetPreferencesSent(THREAD);
    yield* forget(gone);
    expectReplacingList(yield* turn());
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("the periodic full resend replaces the earlier list", () =>
  Effect.gen(function* () {
    const gone = yield* twoRules;
    for (let i = 0; i < 19; i += 1) yield* turn();
    yield* forget(gone);
    expectReplacingList(yield* turn());
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("forgetting the only rule says the earlier list no longer applies", () =>
  Effect.gen(function* () {
    yield* setup;
    const gone = yield* rule("Always say alpha.");
    yield* turn();
    yield* forget(gone.memoryId);
    const block = yield* turn();
    expect(block).toContain(REPLACES);
    expect(block).not.toContain("Always say alpha.");
    // Said once: there is no list left to withdraw on the turn after.
    expect(yield* turn()).not.toContain(REPLACES);
  }).pipe(Effect.provide(TestLayer)),
);
