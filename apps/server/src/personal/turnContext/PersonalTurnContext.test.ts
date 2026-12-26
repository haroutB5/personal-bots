import {
  MessageId,
  PersonalBotId,
  ThreadId,
  personalReplyContext,
  makePersonalReplyQuote,
  readPersonalSkillPicks,
  withPersonalSkills,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import type * as PersonalBotRepository from "../PersonalBotRepository.ts";
import * as PersonalProjectRepository from "../projects/PersonalProjectRepository.ts";
import type * as PersonalExternalMcpService from "../externalMcp/PersonalExternalMcpService.ts";
import type * as PersonalMemoryService from "../memory/PersonalMemoryService.ts";
import type * as PersonalVoiceCallRepository from "../voiceCalls/PersonalVoiceCallRepository.ts";
import { makePersonalTurnContext } from "./PersonalTurnContext.ts";

const THREAD = ThreadId.make("thread-personal");
const AT = DateTime.makeUnsafe("2026-11-06T12:00:00.000Z");

const persona = {
  name: "Nova",
  title: "Coach",
  instructions: "Keep answers short.",
  model: "claude-opus-5-5",
  effort: "high",
} as const;

interface Marks {
  delivered: Array<string>;
  confirmed: number;
}

const harness = (input: {
  readonly linked?: boolean;
  readonly instructions?: boolean;
  readonly memoryBlock?: string;
  readonly preferencesBlock?: string;
  readonly callSummaries?: ReadonlyArray<unknown>;
  readonly skillDrivers?: Array<string | undefined>;
  /** A memory lookup that never answers and cannot be interrupted, as a stuck commit is. */
  readonly memoryStuck?: boolean;
}) => {
  const marks: Marks = { delivered: [], confirmed: 0 };
  const context = makePersonalTurnContext({
    personalBots: {
      getInstructionsForThread: () =>
        Effect.succeed(
          input.instructions === false ? Option.none() : Option.some(persona as never),
        ),
      getThreadLink: () =>
        Effect.succeed(input.linked === false ? Option.none() : Option.some({ threadId: THREAD })),
      getChatTitleScope: () =>
        Effect.succeed(Option.some({ archived: false, peerTitles: ["Main"] })),
    } as unknown as PersonalBotRepository.PersonalBotRepository["Service"],
    personalSessions: Option.none(),
    personalMemory: Option.some({
      contextForThread: () =>
        input.memoryStuck === true
          ? Effect.uninterruptible(Effect.never)
          : Effect.succeed({
              block: input.memoryBlock ?? null,
              memoryIds: [],
              ...(input.preferencesBlock === undefined
                ? {}
                : { preferencesBlock: input.preferencesBlock }),
            }),
      confirmPreferencesSent: () =>
        Effect.sync(() => {
          marks.confirmed += 1;
        }),
    } as unknown as PersonalMemoryService.PersonalMemoryService["Service"]),
    voiceCalls: {
      summariesForTurn: () => Effect.succeed((input.callSummaries ?? []) as never),
      markSummariesDelivered: ({ callIds }: { readonly callIds: ReadonlyArray<string> }) =>
        Effect.sync(() => {
          marks.delivered.push(...callIds);
        }),
    } as unknown as PersonalVoiceCallRepository.PersonalVoiceCallRepository["Service"],
    projectionStore: {
      getThreadShell: () =>
        Effect.succeed({
          id: THREAD,
          projectId: "project-1",
        } as never),
    },
    skillPicker: Option.some({
      list: () => Effect.succeed({ skills: [] }),
      turnInstruction: ({ context: messageContext, driver }) =>
        Effect.sync(() => {
          input.skillDrivers?.push(driver);
          return readPersonalSkillPicks(messageContext).length > 0
            ? `[skills for ${driver ?? "unknown"}]`
            : undefined;
        }),
    }),
  });
  return { context, marks };
};

const callSummary = (callId: string) => ({
  callId,
  threadId: THREAD,
  botId: "bot-1",
  startedAt: AT,
  endedAt: AT,
  durationSeconds: 60,
  endReason: "owner_hangup",
  messageCount: 1,
  voiceName: "Charon",
  model: "gemini-3.8-live",
  detail: "",
  transcript: [],
  summary: {
    summary: "The owner asked for the deploy status.",
    points: [],
    decision: null,
    open: null,
  },
});

describe("PersonalTurnContext", () => {
  it.effect("session instructions carry the bot persona and app rules", () =>
    Effect.gen(function* () {
      const { context } = harness({});
      const instructions = yield* context.sessionInstructions(THREAD);
      expect(Option.isSome(instructions)).toBe(true);
      expect(Option.getOrThrow(instructions)).toContain("You are Nova (Coach)");
      expect(Option.getOrThrow(instructions)).toContain("<app_rules>");
    }),
  );

  it.effect("a thread with no bot gets no session instructions", () =>
    Effect.gen(function* () {
      const { context } = harness({ instructions: false });
      expect(yield* context.sessionInstructions(THREAD)).toEqual(Option.none());
    }),
  );

  it.effect("prepareTurn adds the reply quote and puts the call summary before memory", () =>
    Effect.gen(function* () {
      const { context } = harness({
        memoryBlock: "Known facts from memory.",
        callSummaries: [callSummary("call-1")],
      });
      const prepared = yield* context.prepareTurn({
        threadId: THREAD,
        messageId: MessageId.make("message-1"),
        text: "what changed?",
        context: personalReplyContext(
          makePersonalReplyQuote({
            messageId: "quoted-1",
            name: "You",
            text: "Ship it",
          }),
        ),
        freshSession: false,
        activeSession: undefined,
      });
      expect(prepared.text).toBe('[Replying to my earlier message: "Ship it"]\n\nwhat changed?');
      expect(prepared.extraContext).toContain("The owner asked for the deploy status.");
      expect(prepared.extraContext).toContain("Known facts from memory.");
      expect(prepared.extraContext?.indexOf("The owner asked")).toBeLessThan(
        prepared.extraContext?.indexOf("Known facts") ?? -1,
      );
      expect(prepared.callContext).toContain("The owner asked");
      expect(prepared.memoryBlock).toBe("Known facts from memory.");
    }),
  );

  it.effect("picked skills put the provider's instruction above the quote and the text", () =>
    Effect.gen(function* () {
      const drivers: Array<string | undefined> = [];
      const { context } = harness({ skillDrivers: drivers });
      const prepared = yield* context.prepareTurn({
        threadId: THREAD,
        messageId: MessageId.make("message-2"),
        text: "make the launch film",
        context: withPersonalSkills(
          personalReplyContext(
            makePersonalReplyQuote({ messageId: "quoted-1", name: "You", text: "Ship it" }),
          ),
          [{ name: "cinetic-studio", label: "Cinetic" }],
        ),
        driver: "codex",
        freshSession: false,
        activeSession: undefined,
      });
      expect(prepared.text).toBe(
        '[skills for codex]\n\n[Replying to my earlier message: "Ship it"]\n\nmake the launch film',
      );
      const plain = yield* context.prepareTurn({
        threadId: THREAD,
        messageId: MessageId.make("message-3"),
        text: "no skills here",
        context: null,
        driver: "claudeAgent",
        freshSession: false,
        activeSession: undefined,
      });
      expect(plain.text).toBe("no skills here");
      expect(drivers).toEqual(["codex", "claudeAgent"]);
    }),
  );

  it.effect("onSent full marks the call summaries and the preference list; none does neither", () =>
    Effect.gen(function* () {
      const { context, marks } = harness({ callSummaries: [callSummary("call-1")] });
      const prepared = yield* context.prepareTurn({
        threadId: THREAD,
        messageId: undefined,
        text: "hello",
        context: undefined,
        freshSession: true,
        activeSession: undefined,
      });
      yield* prepared.onSent("none");
      expect(marks).toEqual({ delivered: [], confirmed: 0 });
      yield* prepared.onSent("full");
      expect(marks.delivered).toEqual(["call-1"]);
      expect(marks.confirmed).toBe(1);
    }),
  );

  it.effect("a memory lookup that takes over 3 s is left out and nothing is marked sent", () =>
    Effect.gen(function* () {
      const { context, marks } = harness({ memoryStuck: true });
      const turn = yield* Effect.forkChild(
        context.prepareTurn({
          threadId: THREAD,
          messageId: undefined,
          text: "hello",
          context: undefined,
          freshSession: true,
          activeSession: undefined,
        }),
        { startImmediately: true },
      );
      yield* TestClock.adjust("2999 millis");
      expect(turn.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 millis");
      const prepared = yield* Fiber.join(turn);
      expect(prepared.text).toBe("hello");
      expect(prepared.extraContext).toBeUndefined();
      yield* prepared.onSent("full");
      expect(marks.confirmed).toBe(0);
    }),
  );

  it.effect("a lead's turn lists only the open goals of the chat it is in (1.67.77)", () =>
    Effect.gen(function* () {
      const LEAD = PersonalBotId.make("bot-lead");
      const CHAT_A = ThreadId.make("chat-a");
      const CHAT_B = ThreadId.make("chat-b");
      const CHAT_C = ThreadId.make("chat-c");
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      const steps = [{ label: "Build", state: "doing" as const }];
      yield* projects.update({ leadBotId: LEAD, threadId: CHAT_A, name: "hbots release", steps });
      yield* projects.update({ leadBotId: LEAD, threadId: CHAT_B, name: "Garmin face", steps });
      yield* projects.update({ leadBotId: LEAD, threadId: CHAT_B, name: "Matchday", steps });
      yield* projects.update({ leadBotId: LEAD, threadId: null, name: "Tennis poll", steps });
      const context = makePersonalTurnContext({
        personalBots: {
          getChatFacts: () => Effect.succeed(Option.some({ botId: LEAD })),
          getBotById: () => Effect.succeed(Option.some({ botId: LEAD, lead: true })),
        } as unknown as PersonalBotRepository.PersonalBotRepository["Service"],
        personalSessions: Option.none(),
        personalMemory: Option.none(),
        voiceCalls: {
          summariesForTurn: () => Effect.succeed([]),
        } as unknown as PersonalVoiceCallRepository.PersonalVoiceCallRepository["Service"],
        projectionStore: { getThreadShell: () => Effect.succeed(null) },
        projects,
      });
      const contextIn = (threadId: ThreadId) =>
        context
          .prepareTurn({
            threadId,
            messageId: undefined,
            text: "status?",
            context: undefined,
            freshSession: false,
            activeSession: undefined,
          })
          .pipe(Effect.map((prepared) => prepared.extraContext ?? ""));
      const inA = yield* contextIn(CHAT_A);
      expect(inA).toContain("Open projects in this chat (yours, kept with update_project):");
      expect(inA).toContain("- hbots release:");
      expect(inA).not.toContain("Garmin");
      expect(inA).not.toContain("Matchday");
      expect(inA).not.toContain("Tennis");
      const inB = yield* contextIn(CHAT_B);
      expect(inB).toContain("Garmin face");
      expect(inB).toContain("Matchday");
      expect(inB).not.toContain("hbots release");
      expect(yield* contextIn(CHAT_C)).not.toContain("Open projects");
    }).pipe(
      Effect.provide(
        PersonalProjectRepository.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
  );

  it.effect("uniqueTitle numbers a title another open chat of the bot already has", () =>
    Effect.gen(function* () {
      const { context } = harness({});
      expect(yield* context.uniqueTitle({ threadId: THREAD, title: "Main" })).toBe("Main 2");
      expect(yield* context.uniqueTitle({ threadId: THREAD, title: "Fresh" })).toBe("Fresh");
    }),
  );

  it.effect("isPersonalBotThread follows the thread link", () =>
    Effect.gen(function* () {
      expect(yield* harness({}).context.isPersonalBotThread(THREAD)).toBe(true);
      expect(yield* harness({ linked: false }).context.isPersonalBotThread(THREAD)).toBe(false);
    }),
  );

  it.effect("externalMcpServersForThread lists enabled servers for the thread's bot", () =>
    Effect.gen(function* () {
      const seenBotIds: Array<string> = [];
      const context = makePersonalTurnContext({
        personalBots: {
          getInstructionsForThread: () => Effect.succeed(Option.none()),
          getThreadLink: () =>
            Effect.succeed(Option.some({ threadId: THREAD, botId: "bot-neon" as never })),
          getChatTitleScope: () => Effect.succeed(Option.none()),
        } as unknown as PersonalBotRepository.PersonalBotRepository["Service"],
        personalSessions: Option.none(),
        personalMemory: Option.none(),
        personalExternalMcp: Option.some({
          forBot: (botId: string) =>
            Effect.sync(() => {
              seenBotIds.push(botId);
              return [{ serverId: "srv-exec", slug: "executor" }];
            }),
        } as unknown as PersonalExternalMcpService.PersonalExternalMcpService["Service"]),
        voiceCalls: {
          summariesForTurn: () => Effect.succeed([]),
          markSummariesDelivered: () => Effect.void,
        } as unknown as PersonalVoiceCallRepository.PersonalVoiceCallRepository["Service"],
        projectionStore: {
          getThreadShell: () => Effect.succeed(null),
        },
      });
      const servers = yield* context.externalMcpServersForThread!(THREAD);
      expect(seenBotIds).toEqual(["bot-neon"]);
      expect(servers).toEqual([{ serverId: "srv-exec", slug: "executor" }]);
    }),
  );
});
