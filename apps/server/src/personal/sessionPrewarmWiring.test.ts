/**
 * The websocket prewarmer is built from layers the server has already built, so
 * it sees what they saw then. Placed wrong on the stack, the personal group
 * never gets the turn context and every prewarm answers "unsupported".
 */
import { PersonalBotId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect, it } from "@effect/vitest";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import { RuntimePolicyV2 } from "../orchestration-v2/RuntimePolicy.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { PersonalEngine } from "./engine/PersonalEngine.ts";
import { layer as PersonalPrewarmSessionLayer } from "./engine/PersonalPrewarmSession.ts";
import { PersonalGroupService } from "./groups/PersonalGroupService.ts";
import { PersonalBotRepository } from "./PersonalBotRepository.ts";
import { providePersonalGroup } from "./PersonalServerLayerLive.ts";
import type { PersonalSessionPrewarmOutcome } from "./sessionPrewarm.ts";
import { PersonalTurnContext } from "./turnContext/PersonalTurnContext.ts";
import { makePersonalWsSessionPrewarmer } from "./ws/services.ts";

const threadId = ThreadId.make("thread-wiring");
const selection = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus" };

/** What the orchestration runtime under the personal group gives it. */
const beneath = Layer.mergeAll(
  Layer.mock(PersonalBotRepository)({
    getThreadLink: () => Effect.succeed(Option.some({ botId: "bot-1", archivedAt: null } as never)),
    getBotById: () =>
      Effect.succeed(
        Option.some({ botId: PersonalBotId.make("bot-1"), modelSelection: selection } as never),
      ),
  }),
  Layer.mock(PersonalGroupService)({
    groupNameForMemberThread: () => Effect.succeed(Option.none()),
  }),
  Layer.mock(PersonalEngine)({
    getThread: () => Effect.succeed(Option.some({ modelSelection: selection } as never)),
  }),
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(ProviderInstanceRegistry)({}),
  Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getThread: () =>
      Effect.succeed({
        id: threadId,
        deletedAt: null,
        archivedAt: null,
        activeProviderThreadId: null,
        lineage: { relationshipToParent: null },
        delegatedFrom: null,
      }),
    getThreadRecords: () =>
      Effect.succeed({
        providerThreads: [
          {
            id: "provider-thread-1",
            driver: "claudeAgent",
            providerInstanceId: "claudeAgent",
            providerSessionId: "provider-session-1",
            status: "idle",
            nativeThreadRef: null,
          },
        ],
        providerSessions: [],
        runs: [],
        providerTurns: [],
      }),
  } as never),
  Layer.mock(RuntimePolicyV2)({ resolve: () => Effect.succeed({}) } as never),
  Layer.mock(ProviderSessionManagerV2)({
    isLive: () => Effect.succeed(false),
    open: () => Effect.succeed({}),
  } as never),
);

const turnContext = Layer.mock(PersonalTurnContext)({
  sessionInstructions: () => Effect.succeed(Option.none()),
  sessionPersonal: () => Effect.succeed({ personalBot: false }),
} as never);

describe("session prewarm on the server's layer stack", () => {
  it.effect("reaches a session start from a websocket connection", () => {
    const outcomes: Array<PersonalSessionPrewarmOutcome> = [];
    const connection = Layer.effectDiscard(
      Effect.gen(function* () {
        const prewarmer = yield* makePersonalWsSessionPrewarmer;
        outcomes.push(yield* prewarmer.prewarm(threadId));
      }),
    );
    const server = connection.pipe(
      providePersonalGroup(turnContext, PersonalPrewarmSessionLayer),
      Layer.provide(beneath),
    );
    return Layer.build(server).pipe(
      Effect.scoped,
      Effect.map(() => expect(outcomes).toEqual(["started"])),
    );
  });
});
