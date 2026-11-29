import {
  EnvironmentId,
  PersonalBotId,
  PersonalRoutineId,
  PersonalRoutinesError,
  ProviderInstanceId,
  ThreadId,
  type PersonalBot,
  type PersonalRoutine,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";

import * as ServerConfig from "../../../config.ts";
import { PersonalBotRepository } from "../../../personal/PersonalBotRepository.ts";
import { PersonalBrowser } from "../../../personal/browser/PersonalBrowser.ts";
import { PersonalMemoryService } from "../../../personal/memory/PersonalMemoryService.ts";
import { PersonalRoutineService } from "../../../personal/routines/PersonalRoutineService.ts";
import { PersonalSessionAccess } from "../../../personal/secrets/PersonalSessionAccess.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";
import { PersonalToolkitHandlersLive } from "./handlers.ts";
import { PersonalToolkit } from "./tools.ts";
import { mcpThreadScope } from "../../../personal/testing/mcpThreadScope.ts";

const encodeResult = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const epoch = DateTime.makeUnsafe("2026-09-23T00:00:00.000Z");
const nextDue = DateTime.makeUnsafe("2026-09-24T06:00:00.000Z");

const bot = (botId: string, name: string): PersonalBot => ({
  botId: PersonalBotId.make(botId),
  name,
  title: "",
  description: "",
  instructions: "",
  avatarShape: "blob",
  avatarColor: "#1A73E8",
  modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-5-5" },
  enabled: true,
  sortOrder: 0,
  createdAt: epoch,
  updatedAt: epoch,
});
const BOTS = [bot("scheduler", "Scheduler"), bot("sync", "Sync reports")];

const routine = (
  fields: Omit<Partial<PersonalRoutine>, "routineId"> & { readonly routineId: string },
): PersonalRoutine => ({
  botId: PersonalBotId.make("scheduler"),
  title: "Morning briefing",
  prompt: "Brief me.",
  trigger: "schedule",
  schedule: { kind: "daily", time: "07:00" },
  eventLabel: null,
  hookToken: null,
  lastFiredAt: null,
  timeZone: "Europe/London",
  enabled: true,
  missedPolicy: "coalesce",
  nextDueAt: nextDue,
  lastOccurrenceLocal: null,
  createdAt: epoch,
  updatedAt: epoch,
  ...fields,
  routineId: PersonalRoutineId.make(fields.routineId),
});

/** An in-memory routine service with the real service's observable rules. */
function fakeRoutines(initial: ReadonlyArray<PersonalRoutine>) {
  const store = new Map<string, PersonalRoutine>(initial.map((entry) => [entry.routineId, entry]));
  const missing = (routineId: string) =>
    new PersonalRoutinesError({ message: `Routine '${routineId}' was not found.` });
  const read = (routineId: string): Effect.Effect<PersonalRoutine, PersonalRoutinesError> => {
    const found = store.get(routineId);
    return found === undefined ? Effect.fail(missing(routineId)) : Effect.succeed(found);
  };
  const write = (next: PersonalRoutine) => {
    store.set(next.routineId, next);
    return next;
  };
  return {
    store,
    layer: Layer.mock(PersonalRoutineService)({
      list: () => Effect.succeed({ routines: [...store.values()], occurrences: [] }),
      create: (input) =>
        Effect.sync(() => {
          const isEvent = input.trigger === "event";
          return write(
            routine({
              routineId: input.routineId,
              botId: input.botId,
              title: input.title,
              prompt: input.prompt,
              trigger: isEvent ? "event" : "schedule",
              schedule: isEvent ? null : (input.schedule ?? { kind: "daily", time: "07:00" }),
              eventLabel: isEvent ? (input.eventLabel ?? null) : null,
              hookToken: isEvent ? "secret-hook-token-do-not-expose-1234567890" : null,
              nextDueAt: isEvent ? null : nextDue,
              delivery: input.delivery ?? "model",
              threadId: input.threadId ?? null,
              newChatEachRun: input.newChatEachRun === true,
              ...(input.notifyMode === undefined ? {} : { notifyMode: input.notifyMode }),
            }),
          );
        }),
      get: ({ routineId }) => read(routineId),
      update: (input) =>
        read(input.routineId).pipe(
          Effect.map((current) =>
            write({
              ...current,
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
              ...(input.botId === undefined ? {} : { botId: input.botId }),
              ...(input.schedule === undefined ? {} : { schedule: input.schedule }),
              ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }),
              ...(input.newChatEachRun === undefined
                ? {}
                : { newChatEachRun: input.newChatEachRun }),
              ...(input.notifyMode === undefined ? {} : { notifyMode: input.notifyMode }),
            }),
          ),
        ),
      pause: ({ routineId }) =>
        read(routineId).pipe(Effect.map((current) => write({ ...current, enabled: false }))),
      resume: ({ routineId }) =>
        read(routineId).pipe(Effect.map((current) => write({ ...current, enabled: true }))),
      remove: ({ routineId }) => Effect.sync(() => void store.delete(routineId)),
    }),
  };
}

function call(
  routines: ReturnType<typeof fakeRoutines>,
  tool:
    | "create_routine"
    | "update_routine"
    | "set_routine_enabled"
    | "delete_routine"
    | "list_routines",
  params: Record<string, unknown>,
  options?: { readonly baseDir?: string },
) {
  const baseLayer = PersonalToolkitHandlersLive.pipe(
    Layer.provide(Layer.mock(PersonalBrowser)({ sensitiveExposure: () => Effect.succeed([]) })),
    Layer.provide(Layer.mock(PersonalBotRepository)({ listBots: () => Effect.succeed(BOTS) })),
    Layer.provide(routines.layer),
    Layer.provide(
      Layer.mock(PersonalMemoryService)({
        botForThread: () => Effect.succeed(Option.some(PersonalBotId.make("scheduler"))),
      }),
    ),
    Layer.provide(Layer.mock(PersonalSessionAccess)({})),
  );
  const layer =
    options?.baseDir === undefined
      ? baseLayer
      : baseLayer.pipe(
          Layer.provide(
            Layer.succeed(ServerConfig.ServerConfig, {
              baseDir: options.baseDir,
              port: 3773,
            } as ServerConfig.ServerConfig["Service"]),
          ),
        );
  return Effect.gen(function* () {
    const toolkit = yield* PersonalToolkit;
    const result = yield* toolkit
      // The params are each tool's own input; the union of names needs a widening cast.
      .handle(tool as "update_routine", params as never)
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.catch((error) => Effect.succeed(String(error))),
      );
    return encodeResult(result);
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(
      McpInvocationContext,
      mcpThreadScope({
        environmentId: EnvironmentId.make("env"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        capabilities: new Set(["personal" as const]),
        issuedAt: 1,
      }),
    ),
  );
}

describe("routine management tools", () => {
  it.effect("update_routine changes the prompt, schedule and bot, leaving the rest", () =>
    Effect.gen(function* () {
      const routines = fakeRoutines([routine({ routineId: "r1" })]);
      yield* call(routines, "update_routine", {
        routineId: "r1",
        prompt: "Brief me on markets.",
        frequency: "weekly",
        days: ["monday"],
        time: "08:30",
        botName: "sync reports",
      });
      const updated = routines.store.get("r1");
      expect(updated?.prompt).toBe("Brief me on markets.");
      expect(updated?.schedule).toEqual({ kind: "weekly", days: [1], time: "08:30" });
      expect(updated?.botId).toBe("sync");
      expect(updated?.title).toBe("Morning briefing");
    }),
  );

  it.effect("update_routine refuses a schedule for a routine a webhook starts", () =>
    Effect.gen(function* () {
      const routines = fakeRoutines([
        routine({
          routineId: "hook",
          trigger: "event",
          schedule: null,
          eventLabel: "Upstream sync",
          nextDueAt: null,
        }),
      ]);
      const result = yield* call(routines, "update_routine", {
        routineId: "hook",
        frequency: "daily",
        time: "09:00",
      });
      expect(result).toContain("no schedule to change");
      expect(routines.store.get("hook")?.schedule).toBeNull();
    }),
  );

  it.effect("update_routine and set_routine_enabled pause and resume", () =>
    Effect.gen(function* () {
      const routines = fakeRoutines([routine({ routineId: "r1" })]);
      const paused = yield* call(routines, "set_routine_enabled", {
        routineId: "r1",
        enabled: false,
      });
      expect(routines.store.get("r1")?.enabled).toBe(false);
      expect(paused).toContain("Paused");
      yield* call(routines, "update_routine", { routineId: "r1", enabled: true });
      expect(routines.store.get("r1")?.enabled).toBe(true);
    }),
  );

  it.effect("delete_routine removes only the routine its id and title both name", () =>
    Effect.gen(function* () {
      const routines = fakeRoutines([
        routine({ routineId: "r1" }),
        routine({ routineId: "r2", title: "Upstream probe" }),
      ]);
      const mismatch = yield* call(routines, "delete_routine", {
        routineId: "r1",
        title: "Upstream probe",
      });
      expect(mismatch).toContain("Nothing was deleted");
      expect([...routines.store.keys()]).toEqual(["r1", "r2"]);

      const unknown = yield* call(routines, "delete_routine", {
        routineId: "r9",
        title: "Morning briefing",
      });
      expect(unknown).toContain("list_routines");
      expect([...routines.store.keys()]).toEqual(["r1", "r2"]);

      const deleted = yield* call(routines, "delete_routine", {
        routineId: "r2",
        title: "Upstream probe",
      });
      expect(deleted).toContain("Deleted the routine 'Upstream probe'");
      expect([...routines.store.keys()]).toEqual(["r1"]);
    }),
  );

  it.effect("list_routines hands back the id and prompt the other tools need", () =>
    Effect.gen(function* () {
      const routines = fakeRoutines([routine({ routineId: "r1" })]);
      const listed = yield* call(routines, "list_routines", {});
      expect(listed).toContain('"routineId":"r1"');
      expect(listed).toContain('"prompt":"Brief me."');
    }),
  );
});

describe("routines run in the chat they were created from", () => {
  it.effect("create_routine records the calling chat and refuses a new chat per run", () =>
    Effect.gen(function* () {
      const routines = fakeRoutines([]);
      const inChat = yield* call(routines, "create_routine", {
        title: "Confirm release",
        prompt: "Check it.",
        frequency: "once",
        date: "2026-09-25",
        time: "16:20",
      });
      const [first] = [...routines.store.values()];
      expect([first?.threadId, first?.newChatEachRun]).toEqual(["thread", false]);
      expect(inChat).toContain("Each run is posted in this chat.");
      const refused = yield* call(routines, "create_routine", {
        title: "Nightly",
        prompt: "Report.",
        frequency: "daily",
        time: "04:00",
        newChatEachRun: true,
      });
      expect(refused).toContain("A new chat per run is not offered.");
      expect(routines.store.size).toBe(1);
    }),
  );

  it.effect("list_routines says where each routine's runs go", () =>
    Effect.gen(function* () {
      const routines = fakeRoutines([
        routine({ routineId: "here", threadId: ThreadId.make("thread") }),
        routine({ routineId: "elsewhere", threadId: ThreadId.make("other-chat") }),
        routine({
          routineId: "opted-out",
          threadId: ThreadId.make("thread"),
          newChatEachRun: true,
        }),
        routine({ routineId: "screen" }),
      ]);
      // The encoded tool result, fields in schema order.
      const rows = yield* call(routines, "list_routines", {});
      for (const [routineId, newChat, here] of [
        ["here", false, true],
        ["elsewhere", false, false],
        ["opted-out", true, false],
        ["screen", true, false],
      ] as const) {
        const pattern = new RegExp(
          `"routineId":"${routineId}"[^}]*"newChatEachRun":${newChat},"runsInThisChat":${here}`,
        );
        expect(rows).toMatch(pattern);
      }
    }),
  );

  it.effect(
    "update_routine refuses a new chat per run, keeps false, and refuses a chat for a screen-made one",
    () =>
      Effect.gen(function* () {
        const routines = fakeRoutines([
          routine({ routineId: "r1", threadId: ThreadId.make("thread"), newChatEachRun: true }),
          routine({ routineId: "screen" }),
        ]);
        const out = yield* call(routines, "update_routine", {
          routineId: "r1",
          newChatEachRun: true,
        });
        expect(out).toContain("A new chat per run is not offered.");
        expect(routines.store.get("r1")?.newChatEachRun).toBe(true);
        const back = yield* call(routines, "update_routine", {
          routineId: "r1",
          newChatEachRun: false,
        });
        expect(routines.store.get("r1")?.newChatEachRun).toBe(false);
        expect(back).toContain("Each run is posted in this chat.");
        const refused = yield* call(routines, "update_routine", {
          routineId: "screen",
          newChatEachRun: false,
        });
        expect(refused).toContain("was not created from a chat");
      }),
  );
});

describe("routine notification mode tools", () => {
  it.effect("create_routine passes notifyMode on and says so; without it nothing changes", () =>
    Effect.gen(function* () {
      const routines = fakeRoutines([]);
      const decides = yield* call(routines, "create_routine", {
        title: "Price watch",
        prompt: "Check the price.",
        frequency: "every_n_hours",
        everyHours: 1,
        notifyMode: "bot_decides",
      });
      const plain = yield* call(routines, "create_routine", {
        title: "Briefing",
        prompt: "Brief me.",
        frequency: "daily",
        time: "07:00",
      });
      const [first, second] = [...routines.store.values()];
      expect(first?.notifyMode).toBe("bot_decides");
      expect(second?.notifyMode).toBeUndefined();
      expect(decides).toContain("the bot decides each run");
      expect(plain).not.toContain("Notifications:");
    }),
  );

  it.effect(
    "update_routine sets the mode alone, and a never routine says its runs are silent",
    () =>
      Effect.gen(function* () {
        const routines = fakeRoutines([routine({ routineId: "r1" })]);
        const out = yield* call(routines, "update_routine", {
          routineId: "r1",
          notifyMode: "never",
        });
        expect(routines.store.get("r1")?.notifyMode).toBe("never");
        expect(routines.store.get("r1")?.prompt).toBe("Brief me.");
        expect(out).toContain("finished runs are silent");
        const back = yield* call(routines, "update_routine", {
          routineId: "r1",
          notifyMode: "always",
        });
        expect(routines.store.get("r1")?.notifyMode).toBe("always");
        expect(back).not.toContain("Notifications:");
      }),
  );

  it.effect("list_routines shows each routine's notifyMode, 'always' when it has none", () =>
    Effect.gen(function* () {
      const routines = fakeRoutines([
        routine({ routineId: "old" }),
        routine({ routineId: "watch", notifyMode: "bot_decides" }),
      ]);
      const rows = yield* call(routines, "list_routines", {});
      expect(rows).toMatch(/"routineId":"old"[^}]*"notifyMode":"always"/);
      expect(rows).toMatch(/"routineId":"watch"[^}]*"notifyMode":"bot_decides"/);
    }),
  );

  it.effect("a notifyMode outside the three is refused", () =>
    Effect.gen(function* () {
      const routines = fakeRoutines([routine({ routineId: "r1" })]);
      yield* call(routines, "update_routine", { routineId: "r1", notifyMode: "sometimes" });
      expect(routines.store.get("r1")?.notifyMode).toBeUndefined();
    }),
  );
});

describe("bot-creatable webhook/event routines and delivery modes", () => {
  it.effect(
    "create_routine supports frequency='event' with relay delivery, omits threadId, returns hookEnvPath, and never leaks hookToken",
    () =>
      Effect.gen(function* () {
        const routines = fakeRoutines([]);
        const out = yield* call(
          routines,
          "create_routine",
          {
            title: "Battery alert",
            prompt: "Relay battery alert.",
            frequency: "event",
            eventLabel: "Battery low",
            delivery: "relay",
          },
          { baseDir: "/tmp/hbots-test-base" },
        );
        const [created] = [...routines.store.values()];
        expect(created?.trigger).toBe("event");
        expect(created?.eventLabel).toBe("Battery low");
        expect(created?.delivery).toBe("relay");
        expect(created?.threadId).toBeNull();
        expect(out).toContain(
          `"hookEnvPath":"/tmp/hbots-test-base/personal/routine-hooks/${created?.routineId}.env"`,
        );
        expect(out).toContain("Delivery: relay");
        expect(out).not.toContain("secret-hook-token-do-not-expose");
      }),
  );

  it.effect(
    "create_routine with frequency='event' defaults to model delivery and keeps the calling thread",
    () =>
      Effect.gen(function* () {
        const routines = fakeRoutines([]);
        const out = yield* call(
          routines,
          "create_routine",
          {
            title: "PR hook",
            prompt: "Summarise the merged PR.",
            frequency: "event",
            eventLabel: "PR merged",
          },
          { baseDir: "/tmp/hbots-test-base" },
        );
        const [created] = [...routines.store.values()];
        expect(created?.trigger).toBe("event");
        expect(created?.delivery).toBe("model");
        expect(created?.threadId).toBe("thread");
        expect(out).toContain(
          `"hookEnvPath":"/tmp/hbots-test-base/personal/routine-hooks/${created?.routineId}.env"`,
        );
        expect(out).not.toContain("secret-hook-token-do-not-expose");
      }),
  );

  it.effect(
    "create_routine refuses event routines missing eventLabel or supplying schedule fields",
    () =>
      Effect.gen(function* () {
        const routines = fakeRoutines([]);
        const noLabel = yield* call(routines, "create_routine", {
          title: "Missing label",
          prompt: "Do it.",
          frequency: "event",
        });
        expect(noLabel).toContain("eventLabel");
        expect(routines.store.size).toBe(0);

        const withTime = yield* call(routines, "create_routine", {
          title: "With time",
          prompt: "Do it.",
          frequency: "event",
          eventLabel: "Battery low",
          time: "09:00",
        });
        expect(withTime).toContain("not a schedule");
        expect(routines.store.size).toBe(0);
      }),
  );

  it.effect(
    "create_routine refuses eventLabel on scheduled routines and passes delivery through",
    () =>
      Effect.gen(function* () {
        const routines = fakeRoutines([]);
        const refused = yield* call(routines, "create_routine", {
          title: "Bad daily",
          prompt: "Ping.",
          frequency: "daily",
          time: "09:00",
          eventLabel: "Not an event",
        });
        expect(refused).toContain("Scheduled routines do not use eventLabel");
        expect(routines.store.size).toBe(0);

        const relayed = yield* call(routines, "create_routine", {
          title: "Daily reminder",
          prompt: "Stretch!",
          frequency: "daily",
          time: "10:00",
          delivery: "relay",
        });
        const [created] = [...routines.store.values()];
        expect(created?.trigger).toBe("schedule");
        expect(created?.delivery).toBe("relay");
        expect(created?.threadId).toBeNull();
        expect(relayed).not.toContain("hookEnvPath");
      }),
  );
});

// 1.67.73: a bot asked for a reminder reached for a session-only scheduler; the routine tool's
// own words now say it is the one for reminders and one-off or recurring jobs at a time.
describe("create_routine is the reminder tool", () => {
  it("names reminders, one-off and recurring jobs at a time, and how a reminder is set", () => {
    const description = PersonalToolkit.tools.create_routine.description ?? "";
    for (const words of ["reminder", "one-off", "recurring", "at a time", "frequency='once'"]) {
      expect(description).toContain(words);
    }
    expect(description).toContain("delivery='relay'");
  });
});
