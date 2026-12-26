import {
  type ModelSelection,
  type OrchestrationThreadShell,
  type PersonalBot,
  type PersonalBotFallbackActive,
  PersonalBotId,
  type PersonalBotThread,
  ProviderInstanceId,
  type ProviderSession,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect, it } from "@effect/vitest";

import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { PersonalEngine } from "./engine/PersonalEngine.ts";
import { PersonalProviders, type PersonalPrewarmOutcome } from "./engine/PersonalProviders.ts";
import { PersonalProvidersError } from "./engine/errors.ts";
import { PersonalGroupService } from "./groups/PersonalGroupService.ts";
import { PersonalBotRepository } from "./PersonalBotRepository.ts";
import {
  makePersonalSessionPrewarmer,
  type PersonalSessionPrewarmOutcome,
  sendModelSelection,
} from "./sessionPrewarm.ts";
import { makePersonalWsSessionPrewarmer } from "./ws/services.ts";

const threadId = ThreadId.make("thread-1");
const botId = PersonalBotId.make("bot-1");
const claude = (model: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model,
});

function setup(input?: {
  readonly link?: Partial<PersonalBotThread> | null;
  readonly group?: string;
  readonly botModel?: ModelSelection;
  readonly fallbackActive?: Partial<PersonalBotFallbackActive>;
  readonly threadModel?: ModelSelection;
  readonly env?: Record<string, string>;
  readonly reactorOutcome?: Effect.Effect<PersonalPrewarmOutcome, PersonalProvidersError>;
  readonly maxUnused?: number;
  readonly debounceMs?: number;
}) {
  /** Thread id -> when its latest turn was requested (none: never). */
  const turns = new Map<string, string>();
  const calls: Array<{ threadId: ThreadId; modelSelection: ModelSelection }> = [];
  /** Chats whose prewarmed process the reaper has stopped since. */
  const released = new Set<string>();
  const link: PersonalBotThread | null =
    input?.link === null
      ? null
      : {
          botId,
          threadId,
          createdAt: DateTime.makeUnsafe("2026-09-01T00:00:00.000Z"),
          archivedAt: null,
          ...input?.link,
        };
  const layer = Layer.mergeAll(
    Layer.mock(PersonalProviders)({
      prewarm: (request) =>
        Effect.suspend(() => {
          calls.push(request);
          return Effect.yieldNow.pipe(
            Effect.andThen(input?.reactorOutcome ?? Effect.succeed("started" as const)),
          );
        }),
      listSessions: () =>
        Effect.sync(() =>
          calls
            .filter((call) => !released.has(call.threadId))
            .map((call) => ({ threadId: call.threadId }) as ProviderSession),
        ),
    }),
    Layer.mock(PersonalBotRepository)({
      getThreadLink: () => Effect.succeed(Option.fromNullOr(link)),
      getBotById: () =>
        Effect.succeed(
          Option.some({
            botId,
            modelSelection: input?.botModel ?? claude("opus"),
            ...(input?.fallbackActive !== undefined
              ? { fallbackActive: input.fallbackActive }
              : {}),
          } as PersonalBot),
        ),
    }),
    Layer.mock(PersonalGroupService)({
      groupNameForMemberThread: () => Effect.succeed(Option.fromNullOr(input?.group ?? null)),
    }),
    Layer.mock(PersonalEngine)({
      getThread: (id) =>
        Effect.succeed(
          Option.some({
            id,
            modelSelection: input?.threadModel ?? claude("sonnet"),
            // A session is up once a prewarm asked for it.
            session: calls.some((call) => call.threadId === id) ? { status: "ready" } : null,
            latestTurn: turns.has(id) ? { requestedAt: turns.get(id) } : null,
          } as unknown as OrchestrationThreadShell),
        ),
    }),
  );
  const run = <A>(
    use: (
      prewarm: (id: ThreadId) => Effect.Effect<PersonalSessionPrewarmOutcome>,
    ) => Effect.Effect<A>,
  ) =>
    makePersonalSessionPrewarmer({
      env: input?.env ?? {},
      debounceMs: input?.debounceMs ?? 60_000,
      ...(input?.maxUnused !== undefined ? { maxUnused: input.maxUnused } : {}),
    }).pipe(
      Effect.flatMap((prewarmer) => use(prewarmer.prewarm)),
      Effect.provide(layer),
    );
  return { calls, run, turns, released };
}

const connectionLayer = Layer.mergeAll(
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(ProviderInstanceRegistry)({}),
  Layer.mock(PersonalBotRepository)({
    getThreadLink: () => Effect.succeed(Option.none()),
  }),
  Layer.mock(PersonalGroupService)({}),
  Layer.mock(PersonalEngine)({}),
);

describe("personal session prewarm", () => {
  it.effect("prewarms a bot chat with the model the composer will send", () =>
    Effect.gen(function* () {
      const { calls, run } = setup({ botModel: claude("opus"), threadModel: claude("sonnet") });

      expect(yield* run((prewarm) => prewarm(threadId))).toBe("started");
      expect(calls).toEqual([{ threadId, modelSelection: claude("opus") }]);
    }),
  );

  it("uses the thread's model when the bot moved to another provider instance", () => {
    const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
    expect(sendModelSelection(codex, claude("sonnet"))).toEqual(claude("sonnet"));
  });

  // 1.66.49 finding 1: the first turn after a model switch warmed the bot's own
  // model and restarted the CLI on the switched one 1-3 s later. The prewarm now
  // warms what the turn will run on, so that send reuses the session.
  it.effect("prewarms the switched model while the bot runs on its schedule or fallback", () =>
    Effect.gen(function* () {
      const scheduled = claude("opus");
      const { calls, run } = setup({
        botModel: claude("sonnet"),
        threadModel: claude("sonnet"),
        fallbackActive: {
          modelSelection: scheduled,
          fromProvider: "Claude",
          reason: "schedule",
        },
      });

      expect(yield* run((prewarm) => prewarm(threadId))).toBe("started");
      expect(calls).toEqual([{ threadId, modelSelection: scheduled }]);
    }),
  );

  it.effect("does not warm a chat whose switched model is on another provider", () =>
    Effect.gen(function* () {
      const { calls, run } = setup({
        botModel: claude("sonnet"),
        threadModel: claude("sonnet"),
        fallbackActive: {
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" },
          fromProvider: "DeepSeek",
          reason: "deepseek_peak",
        },
      });

      // The next send moves the chat there and starts a fresh session itself.
      expect(yield* run((prewarm) => prewarm(threadId))).toBe("provider-switch");
      expect(calls).toEqual([]);
    }),
  );

  it.effect("does not warm the old provider for a chat whose bot moved to another one", () =>
    Effect.gen(function* () {
      const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
      const { calls, run } = setup({ botModel: codex, threadModel: claude("opus") });

      // The chat's next send starts a fresh session on the bot's provider.
      expect(yield* run((prewarm) => prewarm(threadId))).toBe("provider-switch");
      expect(calls).toEqual([]);
    }),
  );

  it.effect("asks once per chat within the debounce window", () =>
    Effect.gen(function* () {
      const { calls, run } = setup();

      const outcomes = yield* run((prewarm) =>
        Effect.all([prewarm(threadId), prewarm(threadId), prewarm(threadId)]),
      );

      expect(outcomes).toEqual(["started", "debounced", "debounced"]);
      expect(calls).toHaveLength(1);
    }),
  );

  it.effect("does nothing when the kill switch is set", () =>
    Effect.gen(function* () {
      const { calls, run } = setup({ env: { PB_PERF_OFF: "rum, session-prewarm" } });

      expect(yield* run((prewarm) => prewarm(threadId))).toBe("disabled");
      expect(calls).toHaveLength(0);
    }),
  );

  it.effect("skips a chat that is not a bot chat", () =>
    Effect.gen(function* () {
      const { calls, run } = setup({ link: null });

      expect(yield* run((prewarm) => prewarm(threadId))).toBe("not-a-bot-chat");
      expect(calls).toHaveLength(0);
    }),
  );

  it.effect("skips an archived chat", () =>
    Effect.gen(function* () {
      const { calls, run } = setup({
        link: { archivedAt: DateTime.makeUnsafe("2026-09-02T00:00:00.000Z") },
      });

      expect(yield* run((prewarm) => prewarm(threadId))).toBe("archived");
      expect(calls).toHaveLength(0);
    }),
  );

  it.effect("skips a bot's thread inside a group, which only group rounds drive", () =>
    Effect.gen(function* () {
      const { calls, run } = setup({ group: "Team" });

      expect(yield* run((prewarm) => prewarm(threadId))).toBe("group-member");
      expect(calls).toHaveLength(0);
    }),
  );

  it.effect("stops prewarming while too many prewarmed sessions sit unused", () =>
    Effect.gen(function* () {
      const { calls, run, turns } = setup({ maxUnused: 1, debounceMs: 0 });
      const second = ThreadId.make("thread-2");

      const outcomes = yield* run((prewarm) =>
        Effect.gen(function* () {
          const first = yield* prewarm(threadId);
          const blocked = yield* prewarm(second);
          // The first chat gets a message: its session is no longer idle.
          turns.set(threadId, "2999-01-01T00:00:00.000Z");
          const allowed = yield* prewarm(second);
          return [first, blocked, allowed];
        }),
      );

      expect(outcomes).toEqual(["started", "too-many-unused", "started"]);
      expect(calls.map((call) => call.threadId)).toEqual([threadId, second]);
    }),
  );

  // The chat's shell still says it has a session after the process is gone, so only the
  // live sessions can say whether a prewarm still costs anything.
  it.effect("frees the cap once a prewarmed session has been released", () =>
    Effect.gen(function* () {
      const { run, released } = setup({ maxUnused: 1, debounceMs: 0 });
      const second = ThreadId.make("thread-2");

      const outcomes = yield* run((prewarm) =>
        Effect.gen(function* () {
          const first = yield* prewarm(threadId);
          released.add(threadId);
          return [first, yield* prewarm(second)];
        }),
      );

      expect(outcomes).toEqual(["started", "started"]);
    }),
  );

  it.effect("holds the cap when chats are warmed at the same moment", () =>
    Effect.gen(function* () {
      const { calls, run } = setup({ maxUnused: 1 });

      const outcomes = yield* run((prewarm) =>
        Effect.all([prewarm(threadId), prewarm(ThreadId.make("thread-2"))], {
          concurrency: "unbounded",
        }),
      );

      expect(outcomes).toEqual(["started", "too-many-unused"]);
      expect(calls).toHaveLength(1);
    }),
  );

  // Every websocket connection builds its own prewarmer, and the phone reconnects often.
  it.effect("keeps the debounce across connections", () =>
    Effect.gen(function* () {
      const connection = makePersonalWsSessionPrewarmer.pipe(
        Effect.flatMap((prewarmer) => prewarmer.prewarm(ThreadId.make("thread-reconnect"))),
        Effect.provide(connectionLayer),
      );

      expect(yield* connection).not.toBe("debounced");
      expect(yield* connection).toBe("debounced");
    }),
  );

  it.effect("reports a failed start instead of failing the caller", () =>
    Effect.gen(function* () {
      const { run } = setup({ reactorOutcome: Effect.die(new Error("spawn failed")) });

      expect(yield* run((prewarm) => prewarm(threadId))).toBe("failed");
    }),
  );

  it.effect("reports a port failure as a failed start", () =>
    Effect.gen(function* () {
      const { run } = setup({
        reactorOutcome: Effect.fail(
          new PersonalProvidersError({ operation: "prewarm", detail: "no reactor" }),
        ),
      });

      expect(yield* run((prewarm) => prewarm(threadId))).toBe("failed");
    }),
  );
});
