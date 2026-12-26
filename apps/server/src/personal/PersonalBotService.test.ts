import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  PERSONAL_BOT_MUTED_INDEFINITELY_ISO,
  PersonalBotId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as PersonalEngine from "./engine/PersonalEngine.ts";
import { PersonalProviders } from "./engine/PersonalProviders.ts";
import * as PersonalBotRepository from "./PersonalBotRepository.ts";
import * as PersonalBotService from "./PersonalBotService.ts";
import * as PersonalProjectRepository from "./projects/PersonalProjectRepository.ts";
import { personalTestDatabase } from "./test/personalReadsTestLayer.ts";
import * as PersonalLeadBotService from "./leadBots/PersonalLeadBotService.ts";
import { personalBotSystemInstructions } from "./personalBotInstructions.ts";
import { PersonalRoutineService } from "./routines/PersonalRoutineService.ts";

/** Settings > Voice calls with nothing saved: the defaults every profile carries. */
const DEFAULT_VOICE_CALLS = {
  voiceCalls: { voiceName: "Charon", quietHangupMinutes: 2, languages: "English" },
} as const;

const makeProviderSnapshot = (input: {
  readonly instanceId: string;
  readonly driver: "claudeAgent" | "codex" | "cursor" | "grok";
  readonly defaultModel: string;
  /** Listed after the default, like the catalog does. */
  readonly otherModels?: ReadonlyArray<string>;
}): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-13T00:00:00.000Z",
    models: [
      {
        slug: input.defaultModel,
        name: input.defaultModel,
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
      ...(input.otherModels ?? []).map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              options: [
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium" },
              ],
            },
          ],
        },
      })),
    ],
  }) as unknown as ServerProvider;

const claudeSnapshot = () =>
  makeProviderSnapshot({
    instanceId: "claude",
    driver: "claudeAgent",
    // The catalog's Claude default is Fable, the most expensive model.
    defaultModel: "claude-fable-5-1",
    otherModels: ["claude-opus-5-5", "claude-sonnet-5-5"],
  });

// The live catalogue: Astra is Codex's own default (never auto-picked), then
// the current models in the order the provider lists them.
const codexSnapshot = () =>
  makeProviderSnapshot({
    instanceId: "codex",
    driver: "codex",
    defaultModel: "gpt-6-astra",
    otherModels: ["gpt-6.1-sol", "gpt-6-luna"],
  });

/** A ready provider whose adapter drops `systemInstructions` (ACP; no persona). */
const cursorSnapshot = () =>
  makeProviderSnapshot({ instanceId: "cursor", driver: "cursor", defaultModel: "cursor-1" });

interface EngineCall {
  readonly type: "createProject" | "createThread" | "updateMeta" | "deleteThread" | "stop";
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly title?: string | undefined;
  readonly modelSelection?: ModelSelection | undefined;
}

interface PersonalBotsTestContext {
  readonly snapshots: Array<ServerProvider>;
  /** Set to hold the start-up provider wait open, like a server that is still probing. */
  startupProbes?: {
    readonly asked: Deferred.Deferred<void>;
    readonly done: Deferred.Deferred<void>;
  };
  /** What the service asked the personal engine to do, in order. */
  readonly calls: Array<EngineCall>;
}

const makeContext = (snapshots: ReadonlyArray<ServerProvider> = []): PersonalBotsTestContext => ({
  snapshots: [...snapshots],
  calls: [],
});

/**
 * The personal engine seam, recording the calls the service makes. The real
 * v2 engine turns these into thread commands; the cases here assert the
 * service's side of that contract (one project, one thread, title and model
 * passed through) without an orchestrator.
 */
const makeTestLayer = (context: PersonalBotsTestContext) =>
  PersonalBotService.layerRequiringEngine.pipe(
    Layer.provideMerge(
      Layer.mock(PersonalEngine.PersonalEngine)({
        createProject: (input) =>
          Effect.sync(() => {
            context.calls.push({ type: "createProject", projectId: input.projectId });
            return input.projectId ?? ProjectId.make("personal-bots-test-project");
          }),
        getProject: () => Effect.succeed(Option.none()),
        listProjects: () => Effect.succeed([]),
        createThread: (input) =>
          Effect.sync(() => {
            context.calls.push({
              type: "createThread",
              ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
              title: input.title,
              modelSelection: input.modelSelection,
            });
            return input.threadId ?? ThreadId.make("personal-bots-test-thread");
          }),
        updateMeta: (input) =>
          Effect.sync(() => {
            context.calls.push({
              type: "updateMeta",
              threadId: input.threadId,
              title: input.title,
            });
          }),
        getThread: () => Effect.succeed(Option.none()),
        stop: (input) =>
          Effect.sync(() => {
            context.calls.push({ type: "stop", threadId: input.threadId });
          }),
        deleteThread: (threadId) =>
          Effect.sync(() => {
            context.calls.push({ type: "deleteThread", threadId });
          }),
      }),
    ),
    Layer.provideMerge(PersonalBotRepository.layer),
    Layer.provideMerge(personalTestDatabase),
    Layer.provideMerge(
      Layer.mock(PersonalProviders)({
        listProviders: (wait) =>
          Effect.gen(function* () {
            const probes = context.startupProbes;
            if (wait !== undefined && probes !== undefined) {
              yield* Deferred.succeed(probes.asked, undefined);
              yield* Deferred.await(probes.done);
            }
            return [...context.snapshots];
          }),
      }),
    ),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-personal-bots-test-" })),
    Layer.provideMerge(NodeServices.layer),
  );

const botInput = (botId: string) =>
  ({
    botId: PersonalBotId.make(botId),
    name: "Helper",
    title: "Helper bot",
    description: "Helps with things.",
    instructions: "Be helpful.",
    avatarShape: "blob" as const,
    avatarColor: "#1A73E8",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6-astra",
    },
  }) as const;

it.effect(
  "create then list round-trips the bot; recreating the same botId returns the existing bot",
  () => {
    const context = makeContext();
    return Effect.gen(function* () {
      const service = yield* PersonalBotService.PersonalBotService;
      const created = yield* service.create(botInput("bot-1"));
      const listed = yield* service.list();
      expect(listed.bots.length).toBe(1);
      expect(listed.bots[0]?.botId).toBe(created.botId);
      expect(listed.bots[0]?.title).toBe("Helper bot");
      expect(listed.bots[0]?.avatarShape).toBe("blob");
      expect(listed.bots[0]?.avatarColor).toBe("#1A73E8");
      expect(listed.bots[0]?.modelSelection.instanceId).toBe("codex");
      expect(listed.bots[0]?.modelSelection.model).toBe("gpt-6-astra");
      // The list adds what it derives (group presence) on top of the stored bot.
      expect(listed.bots[0]).toEqual({ ...created, groupIds: [], groupOnly: false });

      const again = yield* service.create(botInput("bot-1"));
      expect(again.botId).toBe(created.botId);
      const relisted = yield* service.list();
      expect(relisted.bots.length).toBe(1);
    }).pipe(Effect.provide(makeTestLayer(context)));
  },
);

it.effect("update changes name and avatar; delete hides the bot from list", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;
    const created = yield* service.create(botInput("bot-2"));
    const updated = yield* service.update({
      botId: created.botId,
      name: "Renamed",
      avatarShape: "pill",
      avatarColor: "#000000",
    });
    expect(updated.name).toBe("Renamed");
    expect(updated.avatarShape).toBe("pill");
    expect(updated.avatarColor).toBe("#000000");
    // An update that omits title keeps it.
    expect(updated.title).toBe("Helper bot");

    const retitled = yield* service.update({ botId: created.botId, title: "  Engineer  " });
    expect(retitled.title).toBe("Engineer");
    expect(retitled.name).toBe("Renamed");
    const cleared = yield* service.update({ botId: created.botId, title: "" });
    expect(cleared.title).toBe("");
    expect((yield* service.list()).bots[0]?.title).toBe("");

    const { title: _title, ...untitledInput } = botInput("bot-2b");
    const untitled = yield* service.create(untitledInput);
    expect(untitled.title).toBe("");

    yield* service.remove({ botId: created.botId });
    const listed = yield* service.list();
    expect(listed.bots.map((bot) => bot.botId)).toEqual([untitled.botId]);
  }).pipe(Effect.provide(makeTestLayer(context)));
});

// The standing permission to save memories is on for a new bot unless the
// owner turns it off, and an edit that does not mention it leaves it as it was.
it.effect("stores the save-memories-without-asking setting per bot", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;

    const plain = yield* service.create({ ...botInput("bot-plain"), memoryAutoSave: false });
    expect(plain.memoryAutoSave).toBe(false);

    const byDefault = yield* service.create(botInput("bot-default"));
    expect(byDefault.memoryAutoSave).toBe(true);

    const cfo = yield* service.create({ ...botInput("bot-cfo"), memoryAutoSave: true });
    expect(cfo.memoryAutoSave).toBe(true);

    const renamed = yield* service.update({ botId: cfo.botId, name: "CFO" });
    expect(renamed.memoryAutoSave).toBe(true);

    const turnedOn = yield* service.update({ botId: plain.botId, memoryAutoSave: true });
    expect(turnedOn.memoryAutoSave).toBe(true);
    const turnedOff = yield* service.update({ botId: plain.botId, memoryAutoSave: false });
    expect(turnedOff.memoryAutoSave).toBe(false);
  }).pipe(Effect.provide(makeTestLayer(context)));
});

// Previews are shown for every bot until the owner hides one's message text;
// an edit that does not mention it leaves it as it was.
it.effect("stores a per-bot hide-previews switch: off by default, kept across edits", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;
    const bot = yield* service.create(botInput("bot-hide"));
    expect(bot.hidePreviews).toBe(false);

    const hidden = yield* service.update({ botId: bot.botId, hidePreviews: true });
    expect(hidden.hidePreviews).toBe(true);
    const renamed = yield* service.update({ botId: bot.botId, name: "Private" });
    expect(renamed.hidePreviews).toBe(true);
    expect((yield* service.list()).bots[0]?.hidePreviews).toBe(true);

    const shown = yield* service.update({ botId: bot.botId, hidePreviews: false });
    expect(shown.hidePreviews).toBe(false);
  }).pipe(Effect.provide(makeTestLayer(context)));
});

// Notifications are on for every bot until the owner mutes one. The server
// turns the request into a time from its own clock, and an edit that does not
// mention the mute leaves it as it was.
it.effect("stores a per-bot notification mute: timed, indefinite, back on", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;
    const bot = yield* service.create(botInput("bot-mute"));
    expect(bot.notificationsMutedUntil).toBeNull();

    const now = yield* DateTime.now;
    const hour = yield* service.update({ botId: bot.botId, notificationsMute: { forMinutes: 60 } });
    expect(DateTime.formatIso(hour.notificationsMutedUntil!)).toBe(
      DateTime.formatIso(DateTime.add(now, { minutes: 60 })),
    );
    const renamed = yield* service.update({ botId: bot.botId, name: "Quiet" });
    expect(renamed.notificationsMutedUntil).toEqual(hour.notificationsMutedUntil);

    const forever = yield* service.update({
      botId: bot.botId,
      notificationsMute: "indefinitely",
    });
    expect(DateTime.formatIso(forever.notificationsMutedUntil!)).toBe(
      PERSONAL_BOT_MUTED_INDEFINITELY_ISO,
    );
    expect((yield* service.list()).bots[0]?.notificationsMutedUntil).toEqual(
      forever.notificationsMutedUntil,
    );

    const on = yield* service.update({ botId: bot.botId, notificationsMute: "on" });
    expect(on.notificationsMutedUntil).toBeNull();
  }).pipe(Effect.provide(makeTestLayer(context)));
});

it("turns a mute request into the stored time", () => {
  const now = DateTime.makeUnsafe("2026-09-24T12:00:00.000Z");
  expect(PersonalBotService.notificationsMutedUntilFor("on", now)).toBeNull();
  expect(
    DateTime.formatIso(PersonalBotService.notificationsMutedUntilFor({ forMinutes: 480 }, now)!),
  ).toBe("2026-09-24T20:00:00.000Z");
  expect(
    DateTime.formatIso(PersonalBotService.notificationsMutedUntilFor("indefinitely", now)!),
  ).toBe(PERSONAL_BOT_MUTED_INDEFINITELY_ISO);
});

// Each team has exactly one lead, so promoting a bot has to demote whoever
// led that team before — including when the promotion also moves the bot
// across teams.
it.effect("keeps one lead per team, and defaults a new bot to the assistant's team", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;

    const cto = yield* service.create({
      ...botInput("bot-cto"),
      team: "dev",
      lead: true,
      pinned: true,
    });
    expect([cto.team, cto.lead, cto.pinned]).toEqual(["dev", true, true]);

    // No team named: the assistant's team, an ordinary member, unpinned.
    const scout = yield* service.create(botInput("bot-scout"));
    expect([scout.team, scout.lead, scout.pinned]).toEqual(["assistant", false, false]);

    const assistant = yield* service.create({ ...botInput("bot-assistant"), lead: true });
    expect([assistant.team, assistant.lead]).toEqual(["assistant", true]);

    // Moving Scout to the dev team as its lead demotes the CTO and leaves the
    // assistant's lead alone.
    const promoted = yield* service.update({
      botId: PersonalBotId.make("bot-scout"),
      team: "dev",
      lead: true,
    });
    expect([promoted.team, promoted.lead]).toEqual(["dev", true]);

    const listed = yield* service.list();
    expect(
      listed.bots
        .filter((bot) => bot.lead === true)
        .map((bot) => [bot.botId, bot.team])
        .toSorted(),
    ).toEqual([
      ["bot-assistant", "assistant"],
      ["bot-scout", "dev"],
    ]);
    expect(listed.bots.find((bot) => bot.botId === "bot-cto")?.lead).toBe(false);
  }).pipe(Effect.provide(makeTestLayer(context)));
});

it.effect("seedDefaultsIfNeeded creates the four default bots once, even after a delete", () => {
  const context = makeContext([claudeSnapshot(), codexSnapshot()]);
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;
    const seeded = yield* service.seedDefaultsIfNeeded;
    expect(seeded.length).toBe(4);
    expect(
      seeded.map((bot) => [
        bot.name,
        bot.avatarShape,
        bot.avatarColor,
        bot.modelSelection.instanceId,
        bot.modelSelection.model,
      ]),
    ).toEqual([
      ["Assistant", "blob", "#1A73E8", "claude", "claude-opus-5-5"],
      // Astra is Codex's default and is never seeded: GPT-6.1 Sol is next.
      ["Developer", "roundedHexagon", "#F26A1B", "codex", "gpt-6.1-sol"],
      ["Researcher", "scallopedCloud", "#F0457E", "codex", "gpt-6.1-sol"],
      ["Planner", "roundedSquare", "#E5323B", "claude", "claude-opus-5-5"],
    ]);
    // Never Fable or Astra: Opus 5.5 at medium effort, GPT-6.1 Sol on Codex.
    expect(seeded[0]!.modelSelection.options).toEqual([{ id: "effort", value: "medium" }]);
    expect(seeded.map((bot) => bot.title)).toEqual([
      "Personal assistant",
      "Engineer",
      "Research analyst",
      "Planner",
    ]);

    expect(yield* service.seedDefaultsIfNeeded).toEqual([]);
    yield* service.remove({ botId: seeded[1]!.botId });
    expect(yield* service.seedDefaultsIfNeeded).toEqual([]);
    const listed = yield* service.list();
    expect(listed.bots.length).toBe(3);
  }).pipe(Effect.provide(makeTestLayer(context)));
});

// The server listens before the boot seed is done. A client that lists bots in
// that moment keeps what it gets, so it must get the bots and never "none".
it.effect("a list during the boot seed waits for the default bots", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    const probes = { asked: yield* Deferred.make<void>(), done: yield* Deferred.make<void>() };
    context.startupProbes = probes;
    const service = yield* PersonalBotService.PersonalBotService;
    const boot = yield* Effect.forkChild(service.seedDefaultsIfNeeded);
    yield* Deferred.await(probes.asked);
    const early = yield* Effect.forEach([1, 2, 3], () => Effect.forkChild(service.list()));
    for (let turn = 0; turn < 50; turn += 1) yield* Effect.yieldNow;
    for (const fiber of early) expect(fiber.pollUnsafe()).toBeUndefined();

    context.snapshots.push(claudeSnapshot(), codexSnapshot());
    yield* Deferred.succeed(probes.done, undefined);
    expect((yield* Fiber.join(boot)).length).toBe(4);
    for (const fiber of early) expect((yield* Fiber.join(fiber)).bots.length).toBe(4);
    expect((yield* service.list()).bots.length).toBe(4);
  }).pipe(Effect.provide(makeTestLayer(context)));
});

it.effect("a list before the boot seed starts seeds once and answers with the bots", () => {
  const context = makeContext([claudeSnapshot(), codexSnapshot()]);
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;
    const [first, second, seeded] = yield* Effect.all(
      [service.list(), service.list(), service.seedDefaultsIfNeeded],
      { concurrency: "unbounded" },
    );
    expect(first.bots.length).toBe(4);
    expect(second.bots.length).toBe(4);
    expect(seeded).toEqual([]);
  }).pipe(Effect.provide(makeTestLayer(context)));
});

it.effect(
  "seeding waits for a provider and then puts every bot on the one available instance",
  () => {
    const context = makeContext();
    return Effect.gen(function* () {
      const service = yield* PersonalBotService.PersonalBotService;
      // No provider yet: nothing seeded, and the flag stays unset so a later
      // provider still triggers the seed.
      expect(yield* service.seedDefaultsIfNeeded).toEqual([]);
      expect((yield* service.list()).bots.length).toBe(0);

      context.snapshots.push(codexSnapshot());
      const seeded = yield* service.seedDefaultsIfNeeded;
      expect(seeded.length).toBe(4);
      for (const bot of seeded) {
        expect(bot.modelSelection.instanceId).toBe("codex");
        expect(bot.modelSelection.model).toBe("gpt-6.1-sol");
      }
      expect(yield* service.seedDefaultsIfNeeded).toEqual([]);
    }).pipe(Effect.provide(makeTestLayer(context)));
  },
);

it.effect(
  "seeding skips a provider that cannot carry bot instructions and waits for one that can",
  () => {
    // Cursor is ready and would be `available[0]`, but its ACP adapter never
    // passes `systemInstructions`, so a bot seeded onto it would answer as
    // the bare model with no name and no app rules.
    const context = makeContext([cursorSnapshot()]);
    return Effect.gen(function* () {
      const service = yield* PersonalBotService.PersonalBotService;
      expect(yield* service.seedDefaultsIfNeeded).toEqual([]);
      expect((yield* service.list()).bots.length).toBe(0);

      // The seeded flag stayed unset, so a real provider still seeds later.
      context.snapshots.push(claudeSnapshot());
      const seeded = yield* service.seedDefaultsIfNeeded;
      expect(seeded.length).toBe(4);
      for (const bot of seeded) {
        expect(bot.modelSelection.instanceId).toBe("claude");
      }
    }).pipe(Effect.provide(makeTestLayer(context)));
  },
);

it.effect(
  "createThread twice with the same threadId links once and dispatches thread.create once",
  () => {
    const context = makeContext();
    return Effect.gen(function* () {
      const service = yield* PersonalBotService.PersonalBotService;
      const created = yield* service.create(botInput("bot-3"));
      const threadId = ThreadId.make("thread-1");
      const first = yield* service.createThread({ botId: created.botId, threadId });
      const second = yield* service.createThread({ botId: created.botId, threadId });
      expect(second).toEqual(first);
      expect(first.botId).toBe(created.botId);
      expect(first.archivedAt).toBeNull();

      const listed = yield* service.list();
      expect(listed.threads.length).toBe(1);

      const threadCreates = context.calls.filter((call) => call.type === "createThread");
      expect(threadCreates.length).toBe(1);
      expect(threadCreates[0]).toMatchObject({
        threadId,
        title: "New chat",
        modelSelection: { instanceId: "codex", model: "gpt-6-astra" },
      });
      expect(context.calls.filter((call) => call.type === "createProject").length).toBe(1);
    }).pipe(Effect.provide(makeTestLayer(context)));
  },
);

it.effect("deleteThread dispatches thread.delete once and removes only that link", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;
    const created = yield* service.create(botInput("bot-del"));
    const gone = ThreadId.make("thread-gone");
    const kept = ThreadId.make("thread-kept");
    yield* service.createThread({ botId: created.botId, threadId: gone });
    yield* service.createThread({ botId: created.botId, threadId: kept });

    yield* service.deleteThread({ threadId: gone });

    const deletes = context.calls.filter((call) => call.type === "deleteThread");
    expect(deletes.length).toBe(1);
    expect(deletes[0]).toMatchObject({ threadId: gone });
    const listed = yield* service.list();
    expect(listed.threads.map((thread) => thread.threadId)).toEqual([kept]);
    // The bot row itself is untouched: only the one chat goes.
    expect(listed.bots.map((bot) => bot.botId)).toEqual([created.botId]);
  }).pipe(Effect.provide(makeTestLayer(context)));
});

it.effect("deleteThread on an unknown thread fails without dispatching anything", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;
    const failure = yield* Effect.flip(
      service.deleteThread({ threadId: ThreadId.make("thread-nope") }),
    );
    expect(failure.message).toContain("was not found");
    expect(context.calls.length).toBe(0);
  }).pipe(Effect.provide(makeTestLayer(context)));
});

it.effect("profile display name defaults to empty, trims on set, and rejects long names", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;
    expect(yield* service.getProfile()).toEqual({
      displayName: "",
      autoArchiveTaskChats: true,
      ...DEFAULT_VOICE_CALLS,
      autoArchiveTaskChatsAfterMinutes: 2880,
      hiddenUsageProviders: [],
    });

    expect(yield* service.setProfile({ displayName: "  Harout  " })).toEqual({
      displayName: "Harout",
      autoArchiveTaskChats: true,
      ...DEFAULT_VOICE_CALLS,
      autoArchiveTaskChatsAfterMinutes: 2880,
      hiddenUsageProviders: [],
    });
    expect(yield* service.getProfile()).toEqual({
      displayName: "Harout",
      autoArchiveTaskChats: true,
      ...DEFAULT_VOICE_CALLS,
      autoArchiveTaskChatsAfterMinutes: 2880,
      hiddenUsageProviders: [],
    });

    expect(yield* service.setProfile({ displayName: "" })).toEqual({
      displayName: "",
      autoArchiveTaskChats: true,
      ...DEFAULT_VOICE_CALLS,
      autoArchiveTaskChatsAfterMinutes: 2880,
      hiddenUsageProviders: [],
    });
    expect(yield* service.getProfile()).toEqual({
      displayName: "",
      autoArchiveTaskChats: true,
      ...DEFAULT_VOICE_CALLS,
      autoArchiveTaskChatsAfterMinutes: 2880,
      hiddenUsageProviders: [],
    });

    const tooLong = yield* Effect.flip(service.setProfile({ displayName: "x".repeat(81) }));
    expect(tooLong.message).toContain("at most 80 characters");
  }).pipe(Effect.provide(makeTestLayer(context)));
});

it.effect("chat display preferences stay unset until chosen, then persist", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;
    const fresh = yield* service.getProfile();
    // Absent, not the default: the web app imports the browser value once
    // only while the server has never been given one.
    expect(fresh.showToolSteps).toBeUndefined();
    expect(fresh.showRoutinesStrip).toBeUndefined();

    const toolStepsOff = yield* service.setProfile({ showToolSteps: true });
    expect(toolStepsOff.showToolSteps).toBe(true);
    expect(toolStepsOff.showRoutinesStrip).toBeUndefined();

    const both = yield* service.setProfile({ showRoutinesStrip: false });
    expect(both.showToolSteps).toBe(true);
    expect(both.showRoutinesStrip).toBe(false);

    // Another profile edit leaves them alone, and the values survive a read.
    yield* service.setProfile({ displayName: "Harout" });
    expect(yield* service.getProfile()).toMatchObject({
      displayName: "Harout",
      showToolSteps: true,
      showRoutinesStrip: false,
    });

    // Choosing the defaults explicitly is a stored choice, not "unset".
    yield* service.setProfile({ showToolSteps: false, showRoutinesStrip: true });
    expect((yield* service.getProfile()).showToolSteps).toBe(false);
    expect((yield* service.getProfile()).showRoutinesStrip).toBe(true);
  }).pipe(Effect.provide(makeTestLayer(context)));
});

it.effect("usage visibility hides and shows one provider at a time", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;
    expect((yield* service.getProfile()).hiddenUsageProviders).toEqual([]);
    const hidden = yield* service.setProfile({
      usageVisibility: { instanceId: "codex", visible: false },
    });
    expect(hidden.hiddenUsageProviders).toEqual(["codex"]);
    // Hiding twice keeps one entry; another provider is added beside it.
    yield* service.setProfile({ usageVisibility: { instanceId: "codex", visible: false } });
    yield* service.setProfile({ usageVisibility: { instanceId: "deepseek", visible: false } });
    expect((yield* service.getProfile()).hiddenUsageProviders).toEqual(["codex", "deepseek"]);
    // Other profile edits leave it alone.
    yield* service.setProfile({ displayName: "Harout" });
    expect((yield* service.getProfile()).hiddenUsageProviders).toEqual(["codex", "deepseek"]);
    const shown = yield* service.setProfile({
      usageVisibility: { instanceId: "codex", visible: true },
    });
    expect(shown.hiddenUsageProviders).toEqual(["deepseek"]);
  }).pipe(Effect.provide(makeTestLayer(context)));
});

it.effect(
  "voice call settings default, save in parts, and refuse a voice Gemini does not offer",
  () => {
    const context = makeContext();
    return Effect.gen(function* () {
      const service = yield* PersonalBotService.PersonalBotService;
      expect((yield* service.getProfile()).voiceCalls).toEqual({
        voiceName: "Charon",
        quietHangupMinutes: 2,
        languages: "English",
      });

      const saved = yield* service.setProfile({
        voiceCalls: { voiceName: "Kore", quietHangupMinutes: 5 },
      });
      expect(saved.voiceCalls).toEqual({
        voiceName: "Kore",
        quietHangupMinutes: 5,
        languages: "English",
      });

      // A partial patch keeps the field it leaves out.
      const partial = yield* service.setProfile({ voiceCalls: { quietHangupMinutes: 1 } });
      expect(partial.voiceCalls).toEqual({
        voiceName: "Kore",
        quietHangupMinutes: 1,
        languages: "English",
      });

      // "Languages I speak" is free text, saved trimmed; an emptied field is
      // the default rather than a blank line in every call's instruction.
      const spoken = yield* service.setProfile({
        voiceCalls: { languages: "  English, French, Arabic and Armenian  " },
      });
      expect(spoken.voiceCalls).toEqual({
        voiceName: "Kore",
        quietHangupMinutes: 1,
        languages: "English, French, Arabic and Armenian",
      });
      const cleared = yield* service.setProfile({ voiceCalls: { languages: "   " } });
      expect(cleared.voiceCalls?.languages).toBe("English");
      const tooLong = yield* Effect.flip(
        service.setProfile({ voiceCalls: { languages: "x".repeat(121) } }),
      );
      expect(tooLong.message).toContain("at most 120 characters");
      expect((yield* service.getProfile()).voiceCalls?.languages).toBe("English");

      const bad = yield* Effect.flip(
        service.setProfile({ voiceCalls: { voiceName: "NotAVoice" } }),
      );
      expect(bad.message).toContain("not a voice");
      // The refusal changed nothing.
      expect((yield* service.getProfile()).voiceCalls).toEqual({
        voiceName: "Kore",
        quietHangupMinutes: 1,
        languages: "English",
      });

      // A name change alone leaves the voice settings alone.
      yield* service.setProfile({ displayName: "Ht" });
      expect((yield* service.getProfile()).voiceCalls).toEqual({
        voiceName: "Kore",
        quietHangupMinutes: 1,
        languages: "English",
      });
    }).pipe(Effect.provide(makeTestLayer(context)));
  },
);

it.effect("reads a voice-call row written before the languages field existed", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    // The live row on the laptop's own database is exactly this shape.
    const repository = yield* PersonalBotRepository.PersonalBotRepository;
    yield* repository.setMeta({
      key: "voiceCalls",
      value: '{"voiceName":"Kore","quietHangupMinutes":5}',
    });
    const service = yield* PersonalBotService.PersonalBotService;
    expect((yield* service.getProfile()).voiceCalls).toEqual({
      voiceName: "Kore",
      quietHangupMinutes: 5,
      languages: "English",
    });
  }).pipe(Effect.provide(makeTestLayer(context)));
});

it.effect("auto-archive of finished task chats is on by default and saved when turned off", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;
    yield* service.setProfile({ displayName: "Harout" });
    expect((yield* service.getProfile()).autoArchiveTaskChats).toBe(true);
    const off = yield* service.setProfile({ autoArchiveTaskChats: false });
    expect(off).toEqual({
      displayName: "Harout",
      autoArchiveTaskChats: false,
      ...DEFAULT_VOICE_CALLS,
      autoArchiveTaskChatsAfterMinutes: 2880,
      hiddenUsageProviders: [],
    });
    expect((yield* service.getProfile()).autoArchiveTaskChats).toBe(false);
    // A name change alone leaves the setting as it was.
    yield* service.setProfile({ displayName: "Ht" });
    expect((yield* service.getProfile()).autoArchiveTaskChats).toBe(false);
    yield* service.setProfile({ autoArchiveTaskChats: true });
    expect((yield* service.getProfile()).autoArchiveTaskChats).toBe(true);
  }).pipe(Effect.provide(makeTestLayer(context)));
});

it.effect(
  "the auto-archive wait is 48 hours by default, saved in minutes, and refuses out-of-range values",
  () => {
    const context = makeContext();
    return Effect.gen(function* () {
      const service = yield* PersonalBotService.PersonalBotService;
      yield* service.setProfile({ displayName: "Harout" });
      expect((yield* service.getProfile()).autoArchiveTaskChatsAfterMinutes).toBe(2880);

      const saved = yield* service.setProfile({ autoArchiveTaskChatsAfterMinutes: 30 });
      expect(saved.autoArchiveTaskChatsAfterMinutes).toBe(30);
      expect((yield* service.getProfile()).autoArchiveTaskChatsAfterMinutes).toBe(30);
      // A name change alone leaves the wait as it was.
      yield* service.setProfile({ displayName: "Ht" });
      expect((yield* service.getProfile()).autoArchiveTaskChatsAfterMinutes).toBe(30);
      yield* service.setProfile({ autoArchiveTaskChatsAfterMinutes: 43200 });
      expect((yield* service.getProfile()).autoArchiveTaskChatsAfterMinutes).toBe(43200);

      // Refused, never clamped: both edges, and a fractional value that the
      // RPC schema rejects before the service even sees it.
      for (const bad of [0, 4, 43201, -60, 1.5]) {
        const failure = yield* Effect.flip(
          service.setProfile({ autoArchiveTaskChatsAfterMinutes: bad }),
        );
        expect(failure.message).toContain("5m to 720h");
      }
      // A refused value changes nothing.
      expect((yield* service.getProfile()).autoArchiveTaskChatsAfterMinutes).toBe(43200);
    }).pipe(Effect.provide(makeTestLayer(context)));
  },
);

it.effect(
  "custom teams persist empty, accept bots and leads, and can be removed when empty",
  () => {
    const context = makeContext();
    return Effect.gen(function* () {
      const service = yield* PersonalBotService.PersonalBotService;
      yield* service.setProfile({ displayName: "Harout" });
      yield* service.setProfile({ teamChange: { operation: "create", name: " Research " } });
      yield* service.setProfile({ teamChange: { operation: "create", name: "research" } });
      expect(yield* service.getProfile()).toEqual({
        displayName: "Harout",
        customTeams: ["Research"],
        autoArchiveTaskChats: true,
        ...DEFAULT_VOICE_CALLS,
        autoArchiveTaskChatsAfterMinutes: 2880,
        hiddenUsageProviders: [],
      });
      yield* service.setProfile({ displayName: "Ht" });
      expect((yield* service.getProfile()).customTeams).toEqual(["Research"]);
      const first = yield* service.create({
        ...botInput("research-1"),
        team: "Research",
        lead: true,
      });
      const second = yield* service.create({
        ...botInput("research-2"),
        team: "Research",
        lead: true,
      });
      expect(
        (yield* service.list()).bots.filter((bot) => bot.lead).map((bot) => bot.botId),
      ).toEqual([second.botId]);
      const failure = yield* Effect.flip(
        service.setProfile({ teamChange: { operation: "delete", name: "Research" } }),
      );
      expect(failure.message).toContain("Move the team's bots");
      yield* service.update({ botId: first.botId, team: "assistant", lead: false });
      yield* service.update({ botId: second.botId, team: "assistant", lead: false });
      expect((yield* service.getProfile()).customTeams).toEqual(["Research"]);
      yield* service.setProfile({ teamChange: { operation: "delete", name: "Research" } });
      expect(yield* service.getProfile()).toEqual({
        displayName: "Ht",
        autoArchiveTaskChats: true,
        ...DEFAULT_VOICE_CALLS,
        autoArchiveTaskChatsAfterMinutes: 2880,
        hiddenUsageProviders: [],
      });
    }).pipe(Effect.provide(makeTestLayer(context)));
  },
);

it.effect(
  "team creation validates names and concurrent additions do not overwrite each other",
  () => {
    const context = makeContext();
    return Effect.gen(function* () {
      const service = yield* PersonalBotService.PersonalBotService;
      for (const name of ["", " ", "x".repeat(61), "dev", "Dev team", "ASSISTANT'S TEAM"]) {
        const failure = yield* Effect.flip(
          service.setProfile({ teamChange: { operation: "create", name } }),
        );
        expect(failure.message.length).toBeGreaterThan(0);
      }
      yield* Effect.all(
        ["Research", "Finance"].map((name) =>
          service.setProfile({ teamChange: { operation: "create", name } }),
        ),
        { concurrency: "unbounded" },
      );
      expect((yield* service.getProfile()).customTeams?.toSorted()).toEqual([
        "Finance",
        "Research",
      ]);
    }).pipe(Effect.provide(makeTestLayer(context)));
  },
);

it.effect(
  "a bot stored under a different case of the team name still blocks the team's removal",
  () => {
    const context = makeContext();
    return Effect.gen(function* () {
      const service = yield* PersonalBotService.PersonalBotService;
      const repository = yield* PersonalBotRepository.PersonalBotRepository;
      yield* service.setProfile({ teamChange: { operation: "create", name: "Research" } });
      const bot = yield* service.create({ ...botInput("research-case"), team: "Research" });

      // A row written before the team existed, or by an older client: the
      // stored string differs from the registered team only in case. The
      // duplicate check is case-insensitive, so this bot IS on "Research".
      yield* repository.updateBot({
        botId: bot.botId,
        team: "RESEARCH",
        updatedAt: yield* DateTime.now,
      });

      const failure = yield* Effect.flip(
        service.setProfile({ teamChange: { operation: "delete", name: "Research" } }),
      );
      expect(failure.message).toContain("Move the team's bots");
      expect((yield* service.getProfile()).customTeams).toEqual(["Research"]);
    }).pipe(Effect.provide(makeTestLayer(context)));
  },
);

it.effect("create and update refuse a team that is not a built-in or registered team", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;
    yield* service.setProfile({ teamChange: { operation: "create", name: "Research" } });

    const typo = yield* Effect.flip(service.create({ ...botInput("typo"), team: "Reserch" }));
    expect(typo.message).toContain("'Reserch' is not a team");
    expect(typo.message).toContain("Research");
    expect(typo.message).toContain("Dev team");
    expect((yield* service.list()).bots.some((bot) => bot.botId === "typo")).toBe(false);

    // No team named is still the assistant's team, and a registered team is
    // accepted under the spelling it was registered with.
    const defaulted = yield* service.create(botInput("defaulted"));
    expect(defaulted.team).toBe("assistant");
    const joined = yield* service.create({ ...botInput("joined"), team: "research" });
    expect(joined.team).toBe("Research");

    const moved = yield* Effect.flip(service.update({ botId: joined.botId, team: "Marketing" }));
    expect(moved.message).toContain("'Marketing' is not a team");
    expect((yield* service.list()).bots.find((bot) => bot.botId === "joined")?.team).toBe(
      "Research",
    );

    const back = yield* service.update({ botId: joined.botId, team: "assistant" });
    expect(back.team).toBe("assistant");
  }).pipe(Effect.provide(makeTestLayer(context)));
});

it.effect("an undecodable customTeams row still serves the profile", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;
    const repository = yield* PersonalBotRepository.PersonalBotRepository;
    yield* service.setProfile({ displayName: "Harout" });
    yield* repository.setMeta({ key: "customTeams", value: "{not json" });

    // The greeting name is a separate row and must survive a corrupt one.
    expect(yield* service.getProfile()).toEqual({
      displayName: "Harout",
      autoArchiveTaskChats: true,
      ...DEFAULT_VOICE_CALLS,
      autoArchiveTaskChatsAfterMinutes: 2880,
      hiddenUsageProviders: [],
    });

    // And the user can register a team again, which rewrites the bad row.
    yield* service.setProfile({ teamChange: { operation: "create", name: "Research" } });
    expect(yield* service.getProfile()).toEqual({
      displayName: "Harout",
      customTeams: ["Research"],
      autoArchiveTaskChats: true,
      ...DEFAULT_VOICE_CALLS,
      autoArchiveTaskChatsAfterMinutes: 2880,
      hiddenUsageProviders: [],
    });
  }).pipe(Effect.provide(makeTestLayer(context)));
});

it.live(
  "updateThread pins, snoozes, wakes and marks unread; refuses archived chats and a snooze past a year",
  () => {
    const context = makeContext();
    return Effect.gen(function* () {
      const service = yield* PersonalBotService.PersonalBotService;
      const created = yield* service.create(botInput("bot-extras"));
      const threadId = ThreadId.make("thread-extras");
      yield* service.createThread({ botId: created.botId, threadId });

      yield* service.updateThread({ threadId, pinned: true });
      const inAnHour = DateTime.makeUnsafe(DateTime.toEpochMillis(DateTime.nowUnsafe()) + 3600_000);
      yield* service.updateThread({ threadId, snoozedUntil: inAnHour });
      let link = (yield* service.list()).threads.find((entry) => entry.threadId === threadId)!;
      expect(link.pinnedAt).toBeDefined();
      expect(
        link.snoozedUntil === undefined ? null : DateTime.toEpochMillis(link.snoozedUntil),
      ).toBe(DateTime.toEpochMillis(inAnHour));

      // Wake now ends the snooze at once; the chat is back, marked unread.
      yield* service.updateThread({ threadId, snoozedUntil: null });
      link = (yield* service.list()).threads.find((entry) => entry.threadId === threadId)!;
      expect(link.snoozedUntil).toBeUndefined();
      expect(link.pinnedAt).toBeDefined();

      yield* service.updateThread({ threadId, pinned: false, markUnread: true });
      link = (yield* service.list()).threads.find((entry) => entry.threadId === threadId)!;
      expect(link.pinnedAt).toBeUndefined();
      expect(link.markedUnread).toBe(true);

      const tooFar = DateTime.makeUnsafe(
        DateTime.toEpochMillis(DateTime.nowUnsafe()) + 400 * 24 * 3600_000,
      );
      const tooFarExit = yield* Effect.exit(
        service.updateThread({ threadId, snoozedUntil: tooFar }),
      );
      expect(tooFarExit._tag).toBe("Failure");

      yield* service.archiveThread({ threadId, archived: true });
      const oldClient = yield* service.list();
      expect(oldClient.threads.some((entry) => entry.threadId === threadId)).toBe(true);
      const slim = yield* service.list({ omitArchived: true });
      expect(slim.threads.some((entry) => entry.threadId === threadId)).toBe(false);
      // The mock engine does not create a projection shell, so it is not a visible row.
      expect(slim.archivedCounts?.[created.botId]).toBeUndefined();
      const botArchive = yield* service.list({ omitArchived: true, archivedBotId: created.botId });
      expect(botArchive.threads.some((entry) => entry.threadId === threadId)).toBe(true);
      const deepLink = yield* service.list({ omitArchived: true, archivedThreadId: threadId });
      expect(deepLink.threads.some((entry) => entry.threadId === threadId)).toBe(true);
      const otherBot = yield* service.list({ omitArchived: true, archivedBotId: "another" });
      expect(otherBot.threads.some((entry) => entry.threadId === threadId)).toBe(false);
      const archivedExit = yield* Effect.exit(service.updateThread({ threadId, pinned: true }));
      expect(archivedExit._tag).toBe("Failure");
      const missing = yield* Effect.exit(
        service.updateThread({ threadId: ThreadId.make("nope"), pinned: true }),
      );
      expect(missing._tag).toBe("Failure");
    }).pipe(Effect.provide(makeTestLayer(context)));
  },
);

it.live("archiving a chat closes its open goals: done when finished, else dropped", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;
    const created = yield* service.create(botInput("bot-goal-lead"));
    const archived = ThreadId.make("thread-goal-archived");
    const kept = ThreadId.make("thread-goal-kept");
    yield* service.createThread({ botId: created.botId, threadId: archived });
    yield* service.createThread({ botId: created.botId, threadId: kept });
    const goals = yield* Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      const finished = yield* projects.update({
        leadBotId: created.botId,
        threadId: archived,
        name: "Finished goal",
        steps: [{ label: "Ship", state: "done" }],
      });
      const overdue = yield* projects.update({
        leadBotId: created.botId,
        threadId: archived,
        name: "Garmin UK Transit Nav",
        steps: [
          { label: "Build", state: "done" },
          { label: "Test", state: "doing" },
        ],
        minutesLeft: 30,
      });
      const elsewhere = yield* projects.update({
        leadBotId: created.botId,
        threadId: kept,
        name: "Other chat goal",
        steps: [{ label: "Build", state: "doing" }],
      });
      return { finished, overdue, elsewhere };
    }).pipe(Effect.provide(PersonalProjectRepository.layer));

    yield* service.archiveThread({ threadId: archived, archived: true });

    const after = yield* Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      return {
        finished: yield* projects.get(goals.finished.projectId),
        overdue: yield* projects.get(goals.overdue.projectId),
        elsewhere: yield* projects.get(goals.elsewhere.projectId),
        open: yield* projects.listOpenForLead(created.botId),
      };
    }).pipe(Effect.provide(PersonalProjectRepository.layer));
    expect(after.finished?.state.kind).toBe("done");
    expect(after.overdue?.state.kind).toBe("dropped");
    expect(after.elsewhere?.state.kind).toBe("open");
    expect(after.open.map((goal) => goal.name)).toEqual(["Other chat goal"]);

    // Unarchiving does not reopen a goal; archiving again changes nothing.
    yield* service.archiveThread({ threadId: archived, archived: false });
    yield* service.archiveThread({ threadId: archived, archived: true });
    const again = yield* Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      return yield* projects.get(goals.overdue.projectId);
    }).pipe(Effect.provide(PersonalProjectRepository.layer));
    expect(again?.state.kind).toBe("dropped");
    expect(again?.state.kind === "open" ? null : again?.state.closedAt).toEqual(
      after.overdue?.state.kind === "open" ? null : after.overdue?.state.closedAt,
    );

    // The task sweep's auto-archive keeps the chat's goals open.
    yield* service.archiveThread({ threadId: kept, archived: true, keepGoals: true });
    const autoArchived = yield* Effect.gen(function* () {
      const projects = yield* PersonalProjectRepository.PersonalProjectRepository;
      return yield* projects.get(goals.elsewhere.projectId);
    }).pipe(Effect.provide(PersonalProjectRepository.layer));
    expect(autoArchived?.state.kind).toBe("open");
  }).pipe(Effect.provide(makeTestLayer(context)));
});

it.live("searchMessages ignores a too-short query and returns one hit per chat", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;
    expect(yield* service.searchMessages({ query: "a " })).toEqual({ hits: [], capped: false });
    expect(yield* service.searchMessages({ query: "nothing here" })).toEqual({
      hits: [],
      capped: false,
    });
  }).pipe(Effect.provide(makeTestLayer(context)));
});

it.effect(
  "every bot has the usage-limit fallback on with Sonnet 5.5 High 1M by default; the form can change it",
  () => {
    const context = makeContext();
    return Effect.gen(function* () {
      const service = yield* PersonalBotService.PersonalBotService;
      const created = yield* service.create(botInput("bot-fb-default"));
      expect(created.fallback).toEqual({
        enabled: true,
        modelSelection: {
          instanceId: "claudeAgent",
          model: "claude-sonnet-5-5",
          options: [
            { id: "effort", value: "high" },
            { id: "contextWindow", value: "1m" },
          ],
        },
      });
      expect(created.fallbackActive).toBeUndefined();

      const off = yield* service.update({ botId: created.botId, fallback: { enabled: false } });
      expect(off.fallback?.enabled).toBe(false);
      // The model it would switch to stays what it was.
      expect(off.fallback?.modelSelection.model).toBe("claude-sonnet-5-5");

      const picked = yield* service.update({
        botId: created.botId,
        fallback: {
          enabled: true,
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "medium" }],
          },
        },
      });
      expect(picked.fallback).toMatchObject({
        enabled: true,
        modelSelection: { model: "claude-opus-5-5" },
      });

      const withFallback = yield* service.create({
        ...botInput("bot-fb-created"),
        fallback: { enabled: false },
      });
      expect(withFallback.fallback?.enabled).toBe(false);
    }).pipe(Effect.provide(makeTestLayer(context)));
  },
);

it.effect("saving a new main model ends a fallback the bot was running on", () => {
  const context = makeContext();
  return Effect.gen(function* () {
    const service = yield* PersonalBotService.PersonalBotService;
    const repository = yield* PersonalBotRepository.PersonalBotRepository;
    const created = yield* service.create(botInput("bot-fb-model"));
    yield* repository.startFallback({
      botId: created.botId,
      fallbackModel: created.fallback!.modelSelection,
      fromInstanceId: "codex",
      fromProvider: "Codex",
      reason: null,
      startedAt: "2026-10-06T15:00:00.000Z",
      resetAt: null,
      noticeThreadId: null,
    });
    const listed = (yield* service.list()).bots.find((bot) => bot.botId === created.botId);
    expect(listed?.fallbackActive?.fromProvider).toBe("Codex");

    // Editing something else keeps it; a new main model ends it.
    const renamed = yield* service.update({ botId: created.botId, name: "Renamed" });
    expect(renamed.fallbackActive).toBeDefined();
    const moved = yield* service.update({
      botId: created.botId,
      modelSelection: created.modelSelection,
    });
    expect(moved.fallbackActive).toBeUndefined();
    expect((yield* repository.listFallbackStates()).length).toBe(0);
  }).pipe(Effect.provide(makeTestLayer(context)));
});

it.effect(
  "a model schedule saves, merges field by field, and refuses what the form refuses",
  () => {
    const context = makeContext();
    return Effect.gen(function* () {
      const service = yield* PersonalBotService.PersonalBotService;
      const created = yield* service.create(botInput("bot-schedule"));
      expect(created.schedule).toBeUndefined();

      const other = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-haiku-5-5",
        options: [{ id: "effort", value: "low" }],
      };
      const saved = yield* service.update({
        botId: created.botId,
        schedule: { from: "22:00", to: "07:00", modelSelection: other },
      });
      // Given its times and a model it is on, with no explicit enabled.
      expect(saved.schedule).toEqual({
        enabled: true,
        from: "22:00",
        to: "07:00",
        modelSelection: other,
      });

      // One field at a time: the rest stays.
      const moved = yield* service.update({ botId: created.botId, schedule: { to: "06:30" } });
      expect(moved.schedule).toEqual({
        enabled: true,
        from: "22:00",
        to: "06:30",
        modelSelection: other,
      });

      // Off keeps the times and the model.
      const off = yield* service.update({ botId: created.botId, schedule: { enabled: false } });
      expect(off.schedule).toEqual({
        enabled: false,
        from: "22:00",
        to: "06:30",
        modelSelection: other,
      });

      // From = To and the bot's own model are refused, in plain words.
      const same = yield* service
        .update({ botId: created.botId, schedule: { enabled: true, from: "08:00", to: "08:00" } })
        .pipe(Effect.flip);
      expect(same.message).toBe("From and To can't be the same time.");
      const own = yield* service
        .update({
          botId: created.botId,
          schedule: { enabled: true, modelSelection: created.modelSelection },
        })
        .pipe(Effect.flip);
      expect(own.message).toBe("Pick a different model from the bot's own.");
      // Neither refused edit changed anything.
      const listed = (yield* service.list()).bots.find((bot) => bot.botId === created.botId);
      expect(listed?.schedule?.enabled).toBe(false);
      expect(listed?.schedule?.to).toBe("06:30");

      // A bot made with a schedule; and one with no model for it is refused.
      const withSchedule = yield* service.create({
        ...botInput("bot-schedule-created"),
        schedule: { from: "09:00", to: "17:00", modelSelection: other },
      });
      expect(withSchedule.schedule?.enabled).toBe(true);
      const incomplete = yield* service
        .create({ ...botInput("bot-schedule-bad"), schedule: { from: "09:00", to: "17:00" } })
        .pipe(Effect.flip);
      expect(incomplete.message).toBe("A model schedule needs a From time, a To time and a model.");
    }).pipe(Effect.provide(makeTestLayer(context)));
  },
);

// regression: 1.67.85 a new bot ("Bla", OpenCode Hy4 flash, high) answered "I'm Neon". Every way a
// bot comes to exist must give its chats its own name, model and effort, never another bot's.
describe("a new bot's chats carry its own identity", () => {
  const opencode = ProviderInstanceId.make("opencode-v2");
  const effortModel = (slug: string, efforts: ReadonlyArray<string>) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "variant",
          label: "Variant",
          type: "select",
          options: efforts.map((id) => ({ id, label: id })),
        },
      ],
    },
  });
  const opencodeSnapshot = () =>
    ({
      instanceId: opencode,
      driver: ProviderDriverKind.make("opencode"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-05T00:00:00.000Z",
      models: [
        effortModel("opencode/deepseek-v4.1-flash-free", ["high", "max"]),
        effortModel("opencode/hy4-flash-free", ["medium", "high"]),
      ],
    }) as unknown as ServerProvider;
  const neonInput = {
    botId: PersonalBotId.make("bot-identity-neon"),
    name: "Neon",
    title: "",
    description: "",
    instructions: "You are Neon, Harout's orchestrator bot running on Gemini 4 Neon (high).",
    avatarShape: "blob" as const,
    avatarColor: "#1A73E8",
    modelSelection: {
      instanceId: opencode,
      model: "opencode/deepseek-v4.1-flash-free",
      options: [{ id: "variant", value: "max" }],
    },
    lead: true,
  } as const;
  const leadLayer = (context: PersonalBotsTestContext) =>
    PersonalLeadBotService.layer.pipe(
      Layer.provideMerge(makeTestLayer(context)),
      Layer.provideMerge(
        Layer.mock(PersonalRoutineService)({
          list: () => Effect.succeed({ routines: [], occurrences: [] }),
        }),
      ),
    );

  const identityOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const repository = yield* PersonalBotRepository.PersonalBotRepository;
      const persona = yield* repository.getInstructionsForThread({ threadId });
      expect(Option.isSome(persona)).toBe(true);
      return personalBotSystemInstructions(Option.getOrThrow(persona));
    });

  const expectOwnIdentity = (prompt: string, name: string, runsOn: string) => {
    expect(prompt.startsWith(`You are ${name}, one of the user's personal bots.`)).toBe(true);
    expect(prompt).toContain(`You run on ${runsOn}.`);
    expect(prompt).not.toContain("You are Neon");
    expect(prompt).not.toContain("deepseek");
  };

  it.effect("created from the app's new-bot form (personal bots create RPC)", () => {
    const context = makeContext([opencodeSnapshot()]);
    return Effect.gen(function* () {
      const service = yield* PersonalBotService.PersonalBotService;
      yield* service.create(neonInput);
      yield* service.createThread({
        botId: neonInput.botId,
        threadId: ThreadId.make("thread-identity-neon"),
      });
      // What the app's form sends for a new bot: its own fields, nothing from another bot.
      const bla = yield* service.create({
        botId: PersonalBotId.make("bot-identity-bla"),
        name: "Bla",
        title: "",
        description: "",
        instructions: "You do everything as I say.",
        avatarShape: "blob",
        avatarColor: "#1A73E8",
        modelSelection: {
          instanceId: opencode,
          model: "opencode/hy4-flash-free",
          options: [{ id: "variant", value: "high" }],
        },
      });
      const threadId = ThreadId.make("thread-identity-bla");
      yield* service.createThread({ botId: bla.botId, threadId });
      expectOwnIdentity(
        yield* identityOf(threadId),
        "Bla",
        "opencode/hy4-flash-free at high effort",
      );
      // The existing bot keeps its own identity too.
      const neon = yield* identityOf(ThreadId.make("thread-identity-neon"));
      expect(neon).toContain("You are Neon, one of the user's personal bots.");
      expect(neon).toContain("You run on opencode/deepseek-v4.1-flash-free at max effort.");
    }).pipe(Effect.provide(makeTestLayer(context)));
  });

  it.effect("created by a team lead with the create_bot tool", () => {
    const context = makeContext([opencodeSnapshot()]);
    return Effect.gen(function* () {
      const service = yield* PersonalBotService.PersonalBotService;
      const leads = yield* PersonalLeadBotService.PersonalLeadBotService;
      yield* service.create(neonInput);
      const created = yield* leads.create(
        { botId: neonInput.botId, threadId: ThreadId.make("thread-identity-neon-lead") },
        { name: "Bla", provider: "opencode-v2", model: "opencode/hy4-flash-free", effort: "high" },
      );
      const threadId = ThreadId.make("thread-identity-bla-tool");
      yield* service.createThread({ botId: PersonalBotId.make(created.botId), threadId });
      expectOwnIdentity(
        yield* identityOf(threadId),
        "Bla",
        "opencode/hy4-flash-free at high effort",
      );
      // The lead's own instructions never become the new bot's.
      expect(yield* identityOf(threadId)).not.toContain("orchestrator bot");
    }).pipe(Effect.provide(leadLayer(context)));
  });

  it.effect("brought back after a lead removed it (restore)", () => {
    const context = makeContext([opencodeSnapshot()]);
    return Effect.gen(function* () {
      const service = yield* PersonalBotService.PersonalBotService;
      const leads = yield* PersonalLeadBotService.PersonalLeadBotService;
      yield* service.create(neonInput);
      const caller = {
        botId: neonInput.botId,
        threadId: ThreadId.make("thread-identity-neon-restore"),
      };
      const created = yield* leads.create(caller, {
        name: "Bla",
        provider: "opencode-v2",
        model: "opencode/hy4-flash-free",
        effort: "medium",
      });
      yield* leads.remove(caller, created.botId, "Not needed now.");
      const restored = yield* leads.restore({ botId: created.botId });
      const threadId = ThreadId.make("thread-identity-bla-restored");
      yield* service.createThread({ botId: PersonalBotId.make(created.botId), threadId });
      expectOwnIdentity(
        yield* identityOf(threadId),
        restored.bot.name,
        "opencode/hy4-flash-free at medium effort",
      );
    }).pipe(Effect.provide(leadLayer(context)));
  });
});
