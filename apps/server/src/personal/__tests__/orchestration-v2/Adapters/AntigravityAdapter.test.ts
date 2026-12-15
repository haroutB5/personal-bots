// hbots: personal tests for orchestration-v2/Adapters/AntigravityAdapterV2.test.ts, moved out of upstream's file (phase 3 step 2).

import { assert, describe, it } from "@effect/vitest";
import {
  type ModelSelection,
  ProviderInstanceId,
  ProviderSessionId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { makeAcpAdapterV2, type AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";
import {
  defaultAcpInitializeResult,
  makeFakeAcpRuntime,
  type FakeAcpRuntimeAttachment,
  type FakeAcpRuntimeController,
  type FakeAcpRuntimeOptions,
} from "@t3tools/provider-acp/testing";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import { normalizeAntigravitySessionUpdate } from "../../../../provider/acp/AntigravityProtocol.ts";
import {
  type AntigravityAdapterV2Options,
  makeAntigravityAcpAdapterFlavor,
  makeAntigravityAdapterV2,
} from "../../../../orchestration-v2/Adapters/AntigravityAdapterV2.ts";

const layerSession = AdapterHarness.testLayer();
const SESSION_ID = "mock-session-1";
const END_TURN = { stopReason: "end_turn" as const };
const AGY_USAGE = { sessionUpdate: "usage_update", used: 9000, size: 1048576 } as const;
const AGY_MODELS = [
  { modelId: "gemini-test-low", name: "Gemini Test Low" },
  { modelId: "gemini-test-high", name: "Gemini Test High" },
] as const;

const agyConfigOptions = (): ReadonlyArray<EffectAcpSchema.SessionConfigOption> => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-test-low",
    options: AGY_MODELS.map((m) => ({ value: m.modelId, name: m.name })),
  },
];

const agyModes = () => ({
  currentModeId: "default",
  availableModes: [
    { id: "default", name: "Default" },
    { id: "auto_edit", name: "Auto edit" },
    { id: "yolo", name: "YOLO" },
  ],
});

const agyModels = () => ({ currentModelId: "gemini-test-low", availableModels: [...AGY_MODELS] });

const agyInit = (version = "1.5.11", overrides: Partial<EffectAcpSchema.InitializeResponse> = {}) =>
  defaultAcpInitializeResult({
    agentInfo: { name: "Antigravity ACP Server", version },
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { resume: {} },
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
    },
    ...overrides,
  });

const u = {
  msg: (text: string): EffectAcpSchema.SessionUpdate => ({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  }),
  thought: (text: string): EffectAcpSchema.SessionUpdate => ({
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text },
  }),
  tc: (
    toolCallId: string,
    title: string,
    kind: EffectAcpSchema.ToolKind,
    status: EffectAcpSchema.ToolCallStatus,
    rawInput?: Record<string, unknown>,
    rawOutput?: unknown,
  ) =>
    ({
      sessionUpdate: "tool_call",
      toolCallId,
      title,
      kind,
      status,
      ...(rawInput === undefined ? {} : { rawInput }),
      ...(rawOutput === undefined ? {} : { rawOutput }),
    }) as EffectAcpSchema.SessionUpdate,
  tcu: (
    toolCallId: string,
    status: EffectAcpSchema.ToolCallStatus,
    extra: Record<string, unknown> = {},
  ) =>
    ({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status,
      ...extra,
    }) as EffectAcpSchema.SessionUpdate,
  cmdDone: (cmd: Record<string, unknown>, output = "Command exited with code 0.", exitCode = 0) =>
    ({
      sessionUpdate: "tool_call_update",
      ...cmd,
      status: "completed",
      rawOutput: { output, exit_code: exitCode },
    }) as EffectAcpSchema.SessionUpdate,
};

interface OpenAgyOptions {
  readonly instanceId?: ProviderInstanceId;
  readonly threadId?: ThreadId;
  readonly cwd?: string;
  readonly profileDirectory?: string;
  readonly agentVersion?: string;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: "default" | "plan";
  readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterV2RuntimePolicy>;
  readonly modelSelection?: ModelSelection;
  readonly initialNativeThreadId?: string;
  readonly supportsNativeGoals?: Effect.Effect<boolean>;
  readonly onSessionEvent?: AntigravityAdapterV2Options["onSessionEvent"];
  readonly flavorOverrides?: Partial<AcpAdapterV2Flavor>;
  readonly enableContinuation?: boolean;
  readonly ensureThread?: boolean;
  readonly runtime?:
    | FakeAcpRuntimeOptions
    | ((index: number, input: FakeAcpRuntimeAttachment) => FakeAcpRuntimeOptions);
}

const openAgyHarness = Effect.fn("openAgyHarness")(function* (options: OpenAgyOptions = {}) {
  const instanceId = options.instanceId ?? ProviderInstanceId.make("antigravity-test");
  const threadId = options.threadId ?? ThreadId.make("thread-antigravity-test");
  const selfInvocation = yield* resolveSelfInvocation();
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const scheduledFinalizes = yield* Queue.unbounded<Duration.Input>();
  const promptSettledWithBackgroundWork = yield* Queue.unbounded<void>();
  const promptCallbacks = yield* Queue.unbounded<void>();
  const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
  const controllers: Array<FakeAcpRuntimeController> = [];
  let spawnCount = 0;

  const adapterOptions: AntigravityAdapterV2Options = {
    instanceId,
    selfInvocation,
    withProcess: (_stop, task) => task,
    defaultModel: Effect.undefined,
    ...(options.profileDirectory ? { profileDirectory: options.profileDirectory } : {}),
    ...(options.supportsNativeGoals ? { supportsNativeGoals: options.supportsNativeGoals } : {}),
    ...(options.onSessionEvent ? { onSessionEvent: options.onSessionEvent } : {}),
    ...(options.enableContinuation === false
      ? {}
      : {
          continuationRequests: {
            offer: (request) => Effect.sync(() => void offers.push(request)),
          },
        }),
    makeRuntime: (runtimeInput) =>
      Effect.gen(function* () {
        const index = spawnCount++;
        const overrides =
          typeof options.runtime === "function"
            ? options.runtime(index, runtimeInput)
            : (options.runtime ?? {});
        const fake = yield* makeFakeAcpRuntime({
          sessionId: SESSION_ID,
          initializeResult: agyInit(options.agentVersion),
          configOptions: agyConfigOptions(),
          modes: agyModes(),
          models: agyModels(),
          onPrompt: () => Effect.succeed(END_TURN),
          ...overrides,
        });
        controllers.push(fake.controller);
        yield* Effect.addFinalizer(() => fake.controller.close());
        return fake.attach(runtimeInput);
      }),
  };

  const needsCustomFlavor =
    options.flavorOverrides !== undefined || options.enableContinuation !== false;
  const adapter = needsCustomFlavor
    ? yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation,
        flavor: {
          ...makeAntigravityAcpAdapterFlavor({
            ...adapterOptions,
            random: yield* SecureRandom.SecureRandom,
            fileSystem: yield* FileSystem.FileSystem,
            path: yield* Path.Path,
            host: yield* ProviderHost.ProviderHost,
          }),
          ...options.flavorOverrides,
        },
        ...(adapterOptions.continuationRequests
          ? { continuationRequests: adapterOptions.continuationRequests }
          : {}),
        testHooks: {
          afterPromptCallback: () => Queue.offer(promptCallbacks, undefined),
          onDeferredFinalizeScheduled: (debounce) => Queue.offer(scheduledFinalizes, debounce),
          afterPromptSettledWithBackgroundWork: () =>
            Queue.offer(promptSettledWithBackgroundWork, undefined),
          onPromptInactivityCheck: (outcome) => Queue.offer(inactivityChecks, outcome),
        },
      })
    : yield* makeAntigravityAdapterV2(adapterOptions);

  const modelSelection: ModelSelection = options.modelSelection ?? {
    instanceId,
    model: "gemini-test-low",
  };
  const harness = yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-antigravity-test"),
    modelSelection,
    runtimeMode: options.runtimeMode ?? "full-access",
    interactionMode: options.interactionMode ?? "default",
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.runtimePolicy ? { runtimePolicy: options.runtimePolicy } : {}),
    ...(options.initialNativeThreadId
      ? { initialNativeThreadId: options.initialNativeThreadId }
      : {}),
  });
  const thread = options.ensureThread === false ? undefined : yield* harness.ensureThread();
  const send = (update: EffectAcpSchema.SessionUpdate, target?: FakeAcpRuntimeController) =>
    (target ?? controllers.at(-1)!).emitSessionUpdate(
      normalizeAntigravitySessionUpdate({ sessionId: SESSION_ID, update }).update,
    );

  return {
    adapter,
    harness,
    thread: thread!,
    instanceId,
    threadId,
    modelSelection,
    controller: () => controllers.at(-1)!,
    spawnCount: () => spawnCount,
    send,
    offers,
    scheduledFinalizes,
    promptSettledWithBackgroundWork,
    promptCallbacks,
    inactivityChecks,
    continuation: { createdBy: "agent" as const, creationSource: "provider" as const },
  };
});

/** Opens an Antigravity harness whose first prompt emits a running command or detached child. */
const openRunningCommand = Effect.fn("openRunningCommand")(function* (
  commandInput: Record<string, unknown>,
  options: {
    readonly profileDirectory?: string;
    readonly detachedChild?: boolean;
    readonly agentVersion?: string;
    readonly holdsFirstPrompt?: boolean;
    readonly initialToolCalls?: ReadonlyArray<EffectAcpSchema.SessionUpdate>;
    readonly skipInitialReply?: boolean;
    readonly skipInitialUsage?: boolean;
    readonly hasPendingReply?: () => Effect.Effect<boolean>;
    readonly onFollowUpPrompt?: (input: {
      readonly attempt: number;
      readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
      readonly send: (
        update: EffectAcpSchema.SessionUpdate,
      ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    }) => Effect.Effect<EffectAcpSchema.PromptResponse | undefined, EffectAcpErrors.AcpError>;
  } = {},
) {
  const command = {
    toolCallId: "call_fetch",
    kind: "execute",
    title: "node fetch_throughput.mjs",
    rawInput: { CommandLine: "node fetch_throughput.mjs", ...commandInput },
  } as const;
  const steered = yield* Deferred.make<void>();
  const releaseSteer = yield* Deferred.make<void>();
  const prompts: Array<{
    readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
    readonly released: Deferred.Deferred<void> | undefined;
  }> = [];

  const agy = yield* openAgyHarness({
    ...(options.profileDirectory ? { profileDirectory: options.profileDirectory } : {}),
    ...(options.agentVersion ? { agentVersion: options.agentVersion } : {}),
    ...(options.hasPendingReply
      ? { flavorOverrides: { hasPendingReply: () => options.hasPendingReply!() } }
      : {}),
    runtime: {
      onPrompt: Effect.fn("runningCmd.onPrompt")(function* (payload, promptOptions, ctrl) {
        const emitNorm = (update: EffectAcpSchema.SessionUpdate) =>
          ctrl.emitSessionUpdate(
            normalizeAntigravitySessionUpdate({ sessionId: SESSION_ID, update }).update,
          );
        prompts.push({ prompt: payload.prompt, released: promptOptions?.released });
        if (prompts.length > 1) {
          yield* Deferred.succeed(steered, undefined);
          if (options.onFollowUpPrompt) {
            const handled = yield* options.onFollowUpPrompt({
              attempt: prompts.length - 1,
              prompt: payload.prompt,
              send: emitNorm,
            });
            if (handled !== undefined) return handled;
          }
          yield* Deferred.await(releaseSteer);
          return END_TURN;
        }
        if (options.initialToolCalls !== undefined) {
          for (const toolUpdate of options.initialToolCalls) yield* emitNorm(toolUpdate);
        } else {
          yield* emitNorm(
            options.detachedChild
              ? u.tc("call_research", "Run invoke_subagent", "other", "completed", {
                  TypeName: "research",
                  Role: "Researcher",
                  Prompt: "Read it",
                })
              : ({
                  sessionUpdate: "tool_call",
                  ...command,
                  status: "in_progress",
                } as EffectAcpSchema.SessionUpdate),
          );
        }
        if (options.skipInitialReply !== true)
          yield* emitNorm(u.msg("I'll render once the fetch finishes."));
        if (options.skipInitialUsage !== true) yield* emitNorm(AGY_USAGE);
        if (options.holdsFirstPrompt === true) yield* Deferred.await(steered);
        return END_TURN;
      }),
    },
  });

  const awaitPromptSettled = () =>
    agy.harness.awaitEventOf(
      "turn_item.updated",
      (e) => e.turnItem.type === "assistant_message" && e.turnItem.status === "completed",
      "prompt settled",
    );

  return {
    ...agy,
    command,
    prompts,
    awaitPromptSettled,
    releaseSteer: Deferred.succeed(releaseSteer, undefined),
  };
});

describe("AntigravityAdapterV2 flavor", () => {
  // hbots: the personal-bot deferred MCP tools default on, with T3CODE_PERSONAL_MCP_DEFER=off as the kill switch.
  it.effect("defers MCP tools by default and honors T3CODE_PERSONAL_MCP_DEFER=off", () =>
    Effect.gen(function* () {
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-defer-test"),
        random: yield* SecureRandom.SecureRandom,
        fileSystem: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
        host: undefined as never,
        selfInvocation: undefined as never,
        makeRuntime: () => Effect.die("unused"),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const previous = process.env.T3CODE_PERSONAL_MCP_DEFER;
      try {
        delete process.env.T3CODE_PERSONAL_MCP_DEFER;
        assert.equal(flavor.deferMcpTools, "proxy");
        process.env.T3CODE_PERSONAL_MCP_DEFER = "off";
        assert.isFalse(flavor.deferMcpTools);
      } finally {
        if (previous === undefined) {
          delete process.env.T3CODE_PERSONAL_MCP_DEFER;
        } else {
          process.env.T3CODE_PERSONAL_MCP_DEFER = previous;
        }
      }
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 work after the prompt ends", () => {
  // hbots 1.67.94: agy holds session/prompt open while a background command runs; each completed
  // reply ends with usage_update and must settle immediately and promote to final_answer once
  // quiet, including after a steered "Update me" while background stdout keeps arriving.
  it.effect(
    "settles and promotes replies to final_answer while a background command holds the prompt open",
    () =>
      Effect.gen(function* () {
        const agy = yield* openRunningCommand(
          {},
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
        );
        const turn = yield* agy.thread.startTurn("chart");
        const settled = yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.type === "assistant_message" &&
            e.turnItem.status === "completed" &&
            !e.turnItem.streaming,
          "reply settled",
        );
        assert.equal(
          settled.turnItem.type === "assistant_message" && settled.turnItem.text,
          "I'll render once the fetch finishes.",
        );
        // Progress stdout on the already-running background command must not cancel promotion.
        yield* agy.send({
          sessionUpdate: "tool_call_update",
          ...agy.command,
          status: "in_progress",
          rawOutput: { combinedOutput: "running step 1/5..." },
        });
        yield* TestClock.adjust("2 seconds");
        const promoted = yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.type === "assistant_message" &&
            e.turnItem.phase === "final_answer" &&
            e.turnItem.text === "I'll render once the fetch finishes.",
          "reply promoted",
        );
        assert.equal(promoted.turnItem.type, "assistant_message");

        // The user steers "Update me" mid-run; the agent replies while the command keeps running.
        // That reply must also settle and promote to final_answer.
        yield* turn.steer("Update me");
        yield* agy.send({
          sessionUpdate: "tool_call",
          toolCallId: "call_status",
          kind: "other",
          title: "Running manage_task",
          status: "completed",
        });
        yield* agy.send(u.msg("Here's where things stand right now."));
        yield* agy.send(AGY_USAGE);
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.type === "assistant_message" &&
            e.turnItem.status === "completed" &&
            !e.turnItem.streaming &&
            e.turnItem.text === "Here's where things stand right now.",
          "steer reply settled",
        );
        yield* TestClock.adjust("2 seconds");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.type === "assistant_message" &&
            e.turnItem.phase === "final_answer" &&
            e.turnItem.text === "Here's where things stand right now.",
          "steer reply promoted",
        );

        yield* agy.send(u.cmdDone(agy.command));
        yield* agy.releaseSteer;
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
      }).pipe(Effect.provide(layerSession)),
  );

  // Commentary followed immediately by a new tool_call (even when usage_update arrives right
  // before the tool_call) must settle cleanly without being promoted to final_answer.
  it.effect(
    "does not promote commentary to final_answer when a new tool_call follows usage_update",
    () =>
      Effect.gen(function* () {
        const agy = yield* openRunningCommand(
          {},
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
        );
        yield* agy.thread.startTurn("chart");
        yield* agy.awaitPromptSettled();
        yield* agy.send(u.msg("Let me check the diff first."));
        yield* agy.send(AGY_USAGE);
        // The tool call arrives shortly after usage_update, cancelling the confirmation.
        yield* TestClock.adjust("200 millis");
        yield* agy.send({
          sessionUpdate: "tool_call",
          toolCallId: "call_diff",
          kind: "read",
          title: "Read diff",
          status: "completed",
        });
        yield* TestClock.adjust("5 seconds");
        yield* agy.send(u.cmdDone(agy.command));
        yield* agy.releaseSteer;
        // The first prompt only ends once a steer arrives (holdsFirstPrompt), so wait for the
        // command to complete instead of the turn's terminal state.
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "command_execution" && e.turnItem.status === "completed",
          "command completed",
        );
        const promotedCommentary = agy.harness
          .eventsOf("turn_item.updated")
          .filter(
            (e) =>
              e.turnItem.type === "assistant_message" &&
              e.turnItem.text === "Let me check the diff first." &&
              e.turnItem.phase === "final_answer",
          );
        assert.lengthOf(promotedCommentary, 0);
      }).pipe(Effect.provide(layerSession)),
  );
});
