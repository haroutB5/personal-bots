// hbots: the personal layer's part of a provider turn start (bot persona, task chat tail).
import { describe, it } from "@effect/vitest";
import { PersonalTaskId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { personalTaskMessageContext } from "../tasks/taskShared.ts";
import type { PersonalTurnContextShape } from "../turnContext/PersonalTurnContext.ts";
import {
  makePersonalProviderLaunchHooks,
  ProviderLaunchHooks,
} from "../providerHooks/ProviderLaunchHooks.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";

const personalTurnContext: PersonalTurnContextShape = {
  sessionInstructions: () => Effect.succeedSome("BOT PERSONA"),
  sessionPersonal: () =>
    Effect.succeed({
      personalBot: true,
      personalBotId: "bot-1",
      personalTaskChat: false,
      secretEnvironment: undefined,
    }),
  isPersonalBotThread: () => Effect.succeed(true),
  uniqueTitle: ({ title }) => Effect.succeed(title),
  prepareTurn: (turn) =>
    Effect.succeed({
      text: turn.text,
      extraContext: undefined,
      memoryBlock: undefined,
      memoryPreferencesBlock: undefined,
      callContext: "",
      onSent: () => Effect.void,
      onDropped: Effect.void,
    }),
};

// The personal provider hooks over the fake turn context and the scenario's projections.
const extraLayer = Layer.effect(
  ProviderLaunchHooks,
  Effect.map(ProjectionStore.ProjectionStoreV2, (projectionStore) =>
    makePersonalProviderLaunchHooks({ turnContext: personalTurnContext, projectionStore }),
  ),
).pipe(Layer.provide(ProjectionStore.layer));

describe("Spec: Personal provider turn startup", () => {
  it.effect("passes the personal bot instructions to the provider session open", () => {
    const thread = Thread.ref("personal-bot");
    return Story.make({
      name: "personal-session-instructions",
      providers: { codex: { scriptOpenSession: true } },
      extraLayer,
    })(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "What is the main thread doing?")),
      Story.call(Provider.openSession, { threadId: thread, systemInstructions: "BOT PERSONA" }),
      Story.succeed(Provider.openSession),
      Story.turnStarts(thread, "What is the main thread doing?"),
    );
  });

  it.effect("a fresh task session carries the chat tail within the task handoff budget", () => {
    const thread = Thread.ref("personal-task-chat");
    const rounds = [0, 1, 2, 3].flatMap((round) => [
      Story.when(Thread.send(thread, round === 0 ? "Earlier question" : `Question ${round}`)),
      Story.call(Provider.startTurn, { threadId: thread }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(thread)),
      Story.emit(
        Provider.assistantMessage(
          thread,
          `${round === 3 ? "LASTMARK" : `reply-${round}`} ${"x".repeat(4_000)}`,
        ),
      ),
      Story.emit(Provider.turnCompleted(thread)),
    ]);
    return Story.make({ name: "personal-task-handoff", extraLayer })(
      Story.when(Thread.create(thread)),
      ...rounds,
      Story.runs(thread, ["completed", "completed", "completed", "completed"]),

      Story.when(
        Thread.send(thread, "Continue the task", {
          freshContext: true,
          context: personalTaskMessageContext({
            taskId: PersonalTaskId.make("task-1"),
            attempt: 2,
            turn: "continuation",
            source: "user",
            title: "Long task",
            delegatorBotId: null,
            fresh: true,
            children: [],
          }),
        }),
      ),
      // The tail is bounded (header to footer within 6000 characters), newest messages win, and
      // the oldest message no longer fits.
      Story.turnStarts(
        thread,
        /^(?=[\s\S]*Earlier in this chat[\s\S]{0,5950}End of earlier messages)(?=[\s\S]*LASTMARK)(?![\s\S]*Owner: Earlier question)[\s\S]*Continue the task/,
      ),
    );
  });
});
