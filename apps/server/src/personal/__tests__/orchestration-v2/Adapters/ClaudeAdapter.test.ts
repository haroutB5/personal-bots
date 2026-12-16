// hbots: personal tests for orchestration-v2/Adapters/ClaudeAdapter.test.ts, moved out of upstream's file (phase 3 step 2).

import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, describe, it } from "@effect/vitest";
import {
  ClaudeSettings,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderThread,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";

import { type ClaudeModelCatalog } from "../../../../provider/ClaudeModelCatalog.ts";
import * as ProviderInstallationGate from "../../../../provider/ProviderInstallationGate.ts";
import * as ClaudeAdapter from "../../../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  ClaudeSdkFrames,
  makeFakeClaudeQueryRunner,
  type FakeClaudeQueryController,
  type FakeClaudeQueryOptions,
} from "../../../../orchestration-v2/Adapters/ClaudeQueryFake.ts";

const layerAdapterTest = AdapterHarness.testLayer();

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const CLAUDE_TEST_MODEL_SELECTION: ModelSelection = {
  instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
  model: "claude-sonnet-4-6",
  options: [{ id: "effort", value: "ultrathink" }],
};
const CLAUDE_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const NATIVE_SESSION = "11111111-1111-4111-8111-111111111111";
const NOOP_RESOLVE_SETTINGS: typeof ClaudeSdk.resolveSettings = async () => ({
  effective: {},
  provenance: {},
  sources: [],
});

const F = ClaudeSdkFrames;

interface ClaudeHarnessOptions {
  readonly settings?: ClaudeSettings;
  readonly environment?: NodeJS.ProcessEnv;
  readonly modelCatalog?: Effect.Effect<ClaudeModelCatalog>;
  readonly routeModelCatalog?: ClaudeAdapter.ClaudeAdapterOptions["routeModelCatalog"];
  readonly onSessionInit?: ClaudeAdapter.ClaudeAdapterOptions["onSessionInit"];
  readonly installationGate?: ProviderInstallationGate.ProviderInstallationGate["Service"];
  readonly resolveSettings?: typeof ClaudeSdk.resolveSettings;
  readonly fileSystem?: FileSystem.FileSystem;
  readonly query?: FakeClaudeQueryOptions;
  readonly threadId?: ThreadId;
  readonly title?: string;
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
  readonly promptSuggestions?: boolean;
  readonly backgroundCompaction?: boolean;
  /** A personal bot's session, as the session manager passes it. */
  readonly personal?: ProviderAdapter.ProviderAdapterPersonalSession;
  /** The adapter's personal config, as `createClaudeAdapter` passes it; null leaves it out. */
  readonly personalConfig?: ClaudeAdapter.ClaudeAdapterOptions["personalConfig"] | null;
}

interface ClaudeTurnOptions {
  readonly attemptId?: RunAttemptId;
  readonly runId?: RunId;
  readonly providerTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly title?: string;
  readonly attachments?: ProviderAdapter.ProviderAdapterTurnMessage["attachments"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
  readonly providerThread?: OrchestrationV2ProviderThread;
  readonly appThread?: Partial<OrchestrationV2AppThread>;
  readonly appContext?: ProviderAdapter.ProviderAdapterTurnInput["appContext"];
  readonly inlineContextLength?: number;
  readonly createdBy?: ProviderAdapter.ProviderAdapterTurnMessage["createdBy"];
  readonly creationSource?: ProviderAdapter.ProviderAdapterTurnMessage["creationSource"];
}

const makeClaudeHarness = Effect.fn("ClaudeAdapter.test.makeHarness")(function* (
  options: ClaudeHarnessOptions = {},
) {
  const fileSystem = options.fileSystem ?? (yield* FileSystem.FileSystem);
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-v2-" });
  const fake = yield* makeFakeClaudeQueryRunner({
    sessionId: NATIVE_SESSION,
    manual: true,
    ...options.query,
  });

  const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const continuationChanges = yield* PubSub.unbounded<void>();
  const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
    instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
    settings: options.settings ?? DEFAULT_CLAUDE_SETTINGS,
    environment: options.environment ?? {},
    attachmentsDir,
    fileSystem,
    path,
    random,
    idAllocator,
    queryRunner: fake.runner,
    resolveSettings: options.resolveSettings ?? NOOP_RESOLVE_SETTINGS,
    ...(options.personalConfig === null
      ? {}
      : {
          personalConfig: options.personalConfig ?? {
            baseDir: attachmentsDir,
            protectedPaths: {
              stateDir: "/state",
              dbPath: "/state/state.sqlite",
              secretsDir: "/state/secrets",
              logsDir: "/state/logs",
            },
          },
        }),
    ...(options.modelCatalog === undefined ? {} : { modelCatalog: options.modelCatalog }),
    ...(options.routeModelCatalog === undefined
      ? {}
      : { routeModelCatalog: options.routeModelCatalog }),
    ...(options.onSessionInit === undefined ? {} : { onSessionInit: options.onSessionInit }),
    ...(options.installationGate === undefined
      ? {}
      : { installationGate: options.installationGate }),
    continuationRequests: {
      offer: (request) =>
        Effect.sync(() => {
          continuationRequests.push(request);
        }).pipe(Effect.andThen(PubSub.publish(continuationChanges, undefined)), Effect.asVoid),
    },
  });

  const threadId = options.threadId ?? ThreadId.make("thread-claude-test");
  const baseModelSelection = options.modelSelection ?? CLAUDE_TEST_MODEL_SELECTION;
  const baseRuntimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    ...CLAUDE_TEST_RUNTIME_POLICY,
    ...options.runtimePolicy,
  });

  const personal = options.personal;
  const harness = yield* AdapterHarness.open(
    personal === undefined
      ? adapter
      : {
          ...adapter,
          openSession: (input: Parameters<typeof adapter.openSession>[0]) =>
            adapter.openSession({ ...input, personal }),
        },
    {
      threadId,
      providerSessionId: ProviderSessionId.make("provider-session-claude-test"),
      modelSelection: baseModelSelection,
      runtimePolicy: baseRuntimePolicy,
      promptSuggestions: Effect.succeed(options.promptSuggestions === true),
      backgroundCompaction: Effect.succeed(options.backgroundCompaction === true),
    },
  );
  const thread = yield* harness.ensureThread({
    threadId,
    title: options.title ?? "Claude test thread",
    modelSelection: baseModelSelection,
    runtimePolicy: baseRuntimePolicy,
  });

  let nextOrdinal = 0;
  const buildTurnInput = (text: string, opts: ClaudeTurnOptions = {}) =>
    Effect.gen(function* () {
      const ordinal = opts.providerTurnOrdinal ?? ++nextOrdinal;
      const attemptId = opts.attemptId ?? RunAttemptId.make(`attempt-${threadId}-${ordinal}`);
      const runId = opts.runId ?? RunId.make(`run-${attemptId}`);
      const policy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        ...baseRuntimePolicy,
        ...opts.runtimePolicy,
      });
      const modelSelection = opts.modelSelection ?? baseModelSelection;
      const providerThread = opts.providerThread ?? thread.currentProviderThread();
      const now = yield* DateTime.now;
      const appThread: OrchestrationV2AppThread = {
        ...thread.appThread,
        title: opts.title ?? thread.appThread.title,
        runtimeMode: policy.runtimeMode,
        interactionMode: policy.interactionMode,
        modelSelection,
        activeProviderThreadId: providerThread.id,
        updatedAt: now,
        ...opts.appThread,
      };
      return {
        appThread,
        threadId: appThread.id,
        runId,
        runOrdinal: ordinal,
        providerTurnOrdinal: ordinal,
        attemptId,
        rootNodeId: NodeId.make(`node-${attemptId}`),
        providerThread,
        message: {
          createdBy: opts.createdBy ?? "user",
          creationSource: opts.creationSource ?? "web",
          messageId: MessageId.make(`message-${attemptId}`),
          text,
          attachments: opts.attachments ?? [],
        },
        modelSelection,
        runtimePolicy: policy,
        ...(opts.nativeThreadHasTurns === undefined
          ? {}
          : { nativeThreadHasTurns: opts.nativeThreadHasTurns }),
        ...(opts.appContext === undefined ? {} : { appContext: opts.appContext }),
        ...(opts.inlineContextLength === undefined
          ? {}
          : { inlineContextLength: opts.inlineContextLength }),
      } satisfies ProviderAdapter.ProviderAdapterTurnInput;
    });

  const startTurn = (text: string, opts: ClaudeTurnOptions = {}) =>
    Effect.gen(function* () {
      const input = yield* buildTurnInput(text, opts);
      yield* harness.session.startTurn(input);
      return input;
    });

  const startWakeTurn = (text = "Background task completed.", opts: ClaudeTurnOptions = {}) =>
    startTurn(text, { createdBy: "agent", creationSource: "provider", ...opts });

  const steerTurn = (
    turn: ProviderAdapter.ProviderAdapterTurnInput,
    text: string,
    opts: {
      readonly messageId?: MessageId;
      readonly attachments?: ProviderAdapter.ProviderAdapterTurnMessage["attachments"];
      readonly modelSelection?: ModelSelection;
      readonly appContext?: ProviderAdapter.ProviderAdapterTurnInput["appContext"];
    } = {},
  ) =>
    harness.session.steerTurn({
      threadId: turn.threadId,
      runId: turn.runId,
      providerThread: turn.providerThread,
      providerTurnId: idAllocator.derive.providerTurn({
        driver: ClaudeAdapter.CLAUDE_PROVIDER,
        nativeTurnId: `turn:${turn.attemptId}`,
      }),
      message: {
        createdBy: "user",
        creationSource: "web",
        messageId:
          opts.messageId ??
          MessageId.make(`steer-${turn.attemptId}-${fake.controller.offers().length}`),
        text,
        attachments: opts.attachments ?? [],
      },
      ...(opts.modelSelection === undefined ? {} : { modelSelection: opts.modelSelection }),
      ...(opts.appContext === undefined ? {} : { appContext: opts.appContext }),
    });

  const awaitTerminal = (count: number) =>
    harness
      .awaitMatchingEvent(() => harness.terminals().length >= count, `terminal #${count}`)
      .pipe(Effect.map(() => harness.terminals()[count - 1]!));

  const awaitContinuation = (count: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const sub = yield* PubSub.subscribe(continuationChanges);
        while (continuationRequests.length < count) yield* PubSub.take(sub);
        return continuationRequests[count - 1]!;
      }),
    );

  const lastProviderThread = (): OrchestrationV2ProviderThread =>
    harness.eventsOf("provider_thread.updated").at(-1)?.providerThread ??
    thread.currentProviderThread();

  const lastProviderTurn = () => {
    const event = harness.eventsOf("provider_turn.updated").at(-1);
    if (event === undefined) throw new Error("Expected a provider_turn.updated event.");
    return event.providerTurn;
  };

  const publishedRoster = (): ReadonlyArray<OrchestrationV2PendingBackgroundTask> =>
    harness.eventsOf("provider_thread.updated").at(-1)?.providerThread.pendingBackgroundTasks ?? [];

  const finishTurn = (resultText = "Done.") =>
    Effect.gen(function* () {
      const target = harness.terminals().length + 1;
      yield* fake.controller.emitAndWait(F.result({ result: resultText }));
      return yield* awaitTerminal(target);
    });

  return {
    adapter,
    harness,
    runtime: harness.session,
    thread,
    threadId,
    providerThread: thread.currentProviderThread(),
    attachmentsDir,
    claude: fake.controller as FakeClaudeQueryController,
    continuationRequests,
    hasPendingBackgroundWork: harness.session.hasPendingBackgroundWork!,
    buildTurnInput,
    startTurn,
    startWakeTurn,
    steerTurn,
    finishTurn,
    awaitTerminal,
    awaitContinuation,
    lastProviderThread,
    lastProviderTurn,
    publishedRoster,
  };
});

const makeMcpSession = (
  threadId: ThreadId,
  overrides: Partial<McpProviderSession.McpProviderSessionConfig> = {},
): McpProviderSession.McpProviderSessionConfig => ({
  environmentId: EnvironmentId.make(`environment-${threadId}`),
  threadId,
  providerSessionId: `mcp-session-${threadId}`,
  providerInstanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader: "Bearer secret-claude-token",
  browserToolsAvailable: true,
  ...overrides,
});

describe("ClaudeAdapter query policy, launch args, MCP config & redaction", () => {
  it("keeps the MCP token off the command line unless PERSONAL_MCP_TOKEN_ON_ARGV=1", () => {
    const session = makeMcpSession(ThreadId.make("thread-claude-mcp-token"));
    const offArgv = McpProviderSession.claudeMcpAuthorization(session, {});
    assert.equal(offArgv.header, "Bearer ${T3_MCP_TOKEN}");
    assert.deepEqual(offArgv.environment, { T3_MCP_TOKEN: "secret-claude-token" });

    const onArgv = McpProviderSession.claudeMcpAuthorization(session, {
      PERSONAL_MCP_TOKEN_ON_ARGV: "1",
    });
    assert.equal(onArgv.header, "Bearer secret-claude-token");
    assert.deepEqual(onArgv.environment, {});
  });
});

describe("ClaudeAdapter streaming, thinking, tool outputs, errors, usage & compaction", () => {
  it.effect("keeps a Bash call's short description beside its command, for the live status", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness();
      const describedId = "toolu_01BashDescribed";
      const plainId = "toolu_01BashPlain";
      yield* h.startTurn("Build it.");
      yield* h.claude.emitAll([
        F.assistantToolUse([
          {
            id: describedId,
            name: "Bash",
            input: {
              command: "cd apps/mobile && TOKEN=abc ./gradlew assembleRelease",
              description: "  Build the APK  ",
            },
          },
          { id: plainId, name: "Bash", input: { command: "git status" } },
        ]),
        F.toolResult([
          { toolUseId: describedId, content: "BUILD SUCCESSFUL" },
          { toolUseId: plainId, content: "On branch main" },
        ]),
        F.result({ result: "Done." }),
      ]);
      yield* h.awaitTerminal(1);

      const commandItems = (toolUseId: string) =>
        h.harness
          .eventsOf("turn_item.updated")
          .flatMap((event) =>
            event.turnItem.nativeItemRef?.nativeId === toolUseId &&
            event.turnItem.type === "command_execution"
              ? [event.turnItem]
              : [],
          );
      const described = commandItems(describedId);
      assert.isAbove(described.length, 0);
      for (const item of described) {
        assert.equal(item.description, "Build the APK");
        assert.equal(item.input, "cd apps/mobile && TOKEN=abc ./gradlew assembleRelease");
      }
      const plain = commandItems(plainId);
      assert.isAbove(plain.length, 0);
      for (const item of plain) assert.isFalse("description" in item);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "labels a personal bot's model-less helpers with the model and effort they run on",
    () =>
      Effect.gen(function* () {
        const GENERAL_TOOL_USE_ID = "toolu-personal-default-general";
        const EXPLORE_TOOL_USE_ID = "toolu-personal-default-explore";
        const NAMED_TOOL_USE_ID = "toolu-personal-default-named";
        const opusSelection = {
          instanceId: CLAUDE_TEST_MODEL_SELECTION.instanceId,
          model: "claude-opus-5-5",
          options: [{ id: "effort", value: "high" }],
        } satisfies ModelSelection;
        const h = yield* makeClaudeHarness({
          personal: { personalBot: true, personalTaskChat: false },
          modelSelection: opusSelection,
        });
        yield* h.startTurn("Spawn helpers without naming a model.");
        const agentCall = (id: string, input: Record<string, string>) => ({
          id,
          name: "Agent",
          input: { description: id, prompt: "Check one thing.", ...input },
        });
        yield* h.claude.emitAll([
          F.assistantToolUse([
            agentCall(GENERAL_TOOL_USE_ID, {}),
            agentCall(EXPLORE_TOOL_USE_ID, { subagent_type: "Explore" }),
            agentCall(NAMED_TOOL_USE_ID, {
              subagent_type: "general-purpose",
              model: "claude-opus-5-5",
            }),
          ]),
          ...[GENERAL_TOOL_USE_ID, EXPLORE_TOOL_USE_ID, NAMED_TOOL_USE_ID].map((id) =>
            F.taskStarted({
              taskId: `task-${id}`,
              toolUseId: id,
              description: id,
              taskType: "local_agent",
            }),
          ),
          F.result({ result: "Spawned the helpers." }),
        ]);
        yield* h.awaitTerminal(1);

        const selections = Object.fromEntries(
          h.harness
            .eventsOf("subagent.updated")
            .map((event) => [
              event.subagent.nativeTaskRef?.nativeId,
              event.subagent.modelSelection,
            ]),
        );
        const instanceId = opusSelection.instanceId;
        assert.deepEqual(selections, {
          [`task-${GENERAL_TOOL_USE_ID}`]: {
            instanceId,
            model: "claude-sonnet-5-5",
            options: [{ id: "effort", value: "high" }],
          },
          [`task-${EXPLORE_TOOL_USE_ID}`]: {
            instanceId,
            model: "claude-haiku-5-5",
            options: [{ id: "effort", value: "medium" }],
          },
          [`task-${NAMED_TOOL_USE_ID}`]: {
            instanceId,
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "high" }],
          },
        });
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("refuses to open a bot's query when the adapter has no personal config", () =>
    Effect.gen(function* () {
      const h = yield* makeClaudeHarness({
        personal: { personalBot: true, personalTaskChat: false },
        personalConfig: null,
      });
      const exit = yield* Effect.exit(h.startTurn("Hello."));
      if (Exit.isSuccess(exit)) {
        const terminal = yield* h.awaitTerminal(1);
        assert.equal(terminal.status, "failed");
      } else {
        assert.include(Cause.pretty(exit.cause), "PersonalBotLaunchConfigMissingError");
      }
      assert.equal(h.claude.processCount(), 0);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("reads the reset a 5-hour limit names only in its text", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-14T02:36:01.000Z"));
      const h = yield* makeClaudeHarness();
      yield* h.startTurn("Continue.");
      const text = "You've hit your 5-hour limit · resets 5:50am (Europe/London)";
      yield* h.claude.emitAll([
        F.assistantError("rate_limit", { text }),
        F.result({ result: text, isError: true, terminalReason: "api_error", apiErrorStatus: 429 }),
      ]);
      const terminal = yield* h.awaitTerminal(1);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.equal(terminal.failure.class, "usage_limit");
      assert.equal(terminal.failure.message, "Claude API rate limit reached. Try again later.");
      assert.equal(terminal.failure.resetAt, "2026-11-14T05:50:00.000Z");
    }).pipe(Effect.provide(layerAdapterTest)),
  );
});
