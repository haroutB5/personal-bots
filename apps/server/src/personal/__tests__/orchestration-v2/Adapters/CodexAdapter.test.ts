// hbots: personal tests for orchestration-v2/Adapters/CodexAdapter.test.ts, moved out of upstream's file (phase 3 step 2).
import {
  CodexSettings,
  type ModelSelection,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";

import * as ServerSettings from "../../../../serverSettings.ts";
import * as CodexSampleUsage from "../../../../usage/CodexSampleUsage.ts";
import { ServerConfig } from "../../../../config.ts";
import * as PortScanner from "../../../../preview/PortScanner.ts";
import * as ProviderReplayHarness from "../../../../../testkit/ProviderReplayHarness.ts";
import * as CodexAdapter from "../../../../orchestration-v2/Adapters/CodexAdapter.ts";
import { CODEX_DEFAULT_INSTANCE_ID } from "../../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import {
  makeFakeCodexClient,
  type FakeCodexClientOptions,
} from "../../../../orchestration-v2/Adapters/CodexFakeClient.ts";

const layerAdapterTest = Layer.merge(AdapterHarness.testLayer(), ServerSettings.layerTest());
const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const CODEX_TEST_MODEL_SELECTION = {
  instanceId: CODEX_DEFAULT_INSTANCE_ID,
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const openCodexHarness = Effect.fn("CodexAdapter.test.openCodexHarness")(function* (
  options: {
    readonly scenario?: string;
    readonly client?: FakeCodexClientOptions;
    readonly compatibility?: CodexAdapter.CodexAdapterOptions["compatibility"];
    readonly onUsageLimits?: CodexAdapter.CodexAdapterOptions["onUsageLimits"];
    readonly models?: CodexAdapter.CodexAdapterOptions["models"];
    readonly promptSuggestions?: Effect.Effect<boolean>;
    readonly backgroundCompaction?: Effect.Effect<boolean>;
    readonly attachmentsDir?: string;
    readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
    readonly ensureThread?: boolean;
    /** A personal bot's session, as the session manager passes it. */
    readonly personal?: ProviderAdapter.ProviderAdapterPersonalSession;
    readonly onOpenClient?: (environment: NodeJS.ProcessEnv) => void;
  } = {},
) {
  const scenario = options.scenario ?? "codex-test";
  const fake = yield* makeFakeCodexClient(options.client);
  const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const commandStopWatchers: Array<PortScanner.AgentCommandStopWatcher> = [];
  const continuationSignal =
    yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
  const baseServerConfig = yield* ProviderReplayHarness.makeReplayServerConfig(scenario).pipe(
    Effect.orDie,
  );
  const serverConfig = options.attachmentsDir
    ? { ...baseServerConfig, attachmentsDir: options.attachmentsDir }
    : baseServerConfig;
  const adapter = yield* CodexAdapter.makeCodexAdapter({
    instanceId: CODEX_DEFAULT_INSTANCE_ID,
    settings: DEFAULT_CODEX_SETTINGS,
    environment: {},
    clientFactory: {
      open: (openInput) =>
        Effect.sync(() => {
          options.onOpenClient?.(openInput.environment);
        }).pipe(Effect.as(fake.client)),
    },
    ...(options.compatibility === undefined ? {} : { compatibility: options.compatibility }),
    ...(options.onUsageLimits === undefined ? {} : { onUsageLimits: options.onUsageLimits }),
    ...(options.models === undefined ? {} : { models: options.models }),
    digest: yield* Digest.Digest,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    homeDirectory: "/home/test",
    idAllocator: yield* IdAllocator.IdAllocatorV2,
    serverConfig,
    sampleUsage: yield* CodexSampleUsage.CodexSampleUsage.pipe(
      Effect.provide(CodexSampleUsage.layer),
      Effect.provideService(ServerConfig, serverConfig),
    ),
    continuationRequests: {
      offer: (request) =>
        Effect.sync(() => {
          continuationRequests.push(request);
        }).pipe(Effect.andThen(Queue.offer(continuationSignal, request)), Effect.asVoid),
    },
    watchCommandStops: (watcher) =>
      Effect.sync(() => {
        commandStopWatchers.push(watcher);
      }),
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
      threadId: ThreadId.make(`thread-${scenario}`),
      providerSessionId: ProviderSessionId.make(`provider-session-${scenario}`),
      modelSelection: CODEX_TEST_MODEL_SELECTION,
      runtimePolicy: { ...CODEX_TEST_RUNTIME_POLICY, ...options.runtimePolicy },
      promptSuggestions: options.promptSuggestions ?? Effect.succeed(false),
      backgroundCompaction: options.backgroundCompaction ?? Effect.succeed(false),
    },
  );
  const thread =
    options.ensureThread === false
      ? undefined
      : yield* harness.ensureThread({
          threadId: harness.defaultThreadId,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: { ...CODEX_TEST_RUNTIME_POLICY, ...options.runtimePolicy },
        });
  const hasPendingBackgroundWork =
    harness.session.hasPendingBackgroundWork ?? Effect.succeed(false);
  return {
    adapter,
    harness,
    thread: thread!,
    controller: fake.controller,
    serverConfig,
    continuationRequests,
    continuationSignal,
    commandStopWatchers,
    hasPendingBackgroundWork,
    nativeThreadId: () =>
      thread?.currentProviderThread().nativeThreadRef?.nativeId ?? "fake-codex-thread-1",
  };
});

describe("CodexAdapter runtime policy", () => {
  it.effect("carries the bot persona into the runtime context", () =>
    Effect.gen(function* () {
      const params = yield* CodexAdapter.buildCodexTurnStartParams({
        nativeThreadId: "native-persona",
        codexInput: [{ type: "text", text: "hello" }],
        runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        hasT3Mcp: true,
        systemInstructions: "BOT PERSONA",
      });

      assert.include(params.additionalContext?.["t3_code_bot_01"]?.value ?? "", "BOT PERSONA");
      assert.notInclude(params.additionalContext?.["t3_code_runtime"]?.value ?? "", "BOT PERSONA");
    }),
  );

  it.effect("names a bot's extra skill roots to Codex", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly method: string; readonly params: unknown }> = [];
      const client = {
        request: (method: string, params: unknown) =>
          Effect.sync(() => {
            calls.push({ method, params });
            return {};
          }),
      } as unknown as Parameters<typeof CodexAdapter.registerCodexExtraSkillRoots>[0];

      yield* CodexAdapter.registerCodexExtraSkillRoots(client, ["/skills/shared", "/skills/bot"]);

      assert.deepEqual(calls, [
        {
          method: "skills/extraRoots/set",
          params: { extraRoots: ["/skills/shared", "/skills/bot"] },
        },
      ]);
    }),
  );

  it.effect("logs a refused skill-root set and keeps the session running", () => {
    const lines: Array<string> = [];
    const sink = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel !== "Warn") return;
      const [text] = Array.isArray(message) ? message : [message];
      lines.push(String(text));
    });
    return Effect.gen(function* () {
      const client = {
        request: () => Effect.fail("refused"),
      } as unknown as Parameters<typeof CodexAdapter.registerCodexExtraSkillRoots>[0];

      yield* CodexAdapter.registerCodexExtraSkillRoots(client, ["/skills/bot"]);

      assert.deepEqual(lines, [
        "Codex refused this bot's own skill roots; its plugin skills will be missing.",
      ]);
    }).pipe(Effect.provide(Logger.layer([sink], { mergeWithExisting: false })));
  });
});

describe("CodexAdapter session lifecycle & initialize", () => {
  it.effect(
    "forwards personal env-mode PB_SECRET_* variables into Codex process env and thread shell policy without shadowing T3CODE_THREAD_ID",
    () =>
      Effect.gen(function* () {
        const scenario = "personal-secrets-env";
        const requests: Array<{ readonly config?: Record<string, unknown> }> = [];
        let openedEnvironment: NodeJS.ProcessEnv | undefined;
        yield* openCodexHarness({
          scenario,
          personal: {
            personalBot: true,
            personalTaskChat: false,
            secretEnvironment: {
              PB_SECRET_COOLIFY_API_TOKEN: "coolify-codex-token",
              T3CODE_THREAD_ID: "should-not-override-thread-id",
            },
          },
          onOpenClient: (environment) => {
            openedEnvironment = environment;
          },
          client: {
            onRequest: (method, params, _ctrl, fallback) => {
              if (method === "thread/start") {
                requests.push(params as { readonly config?: Record<string, unknown> });
              }
              return fallback();
            },
          },
        });
        assert.equal(openedEnvironment?.PB_SECRET_COOLIFY_API_TOKEN, "coolify-codex-token");
        assert.equal(
          requests[0]?.config?.["shell_environment_policy.set.PB_SECRET_COOLIFY_API_TOKEN"],
          "coolify-codex-token",
        );
        assert.equal(
          requests[0]?.config?.["shell_environment_policy.set.T3CODE_THREAD_ID"],
          `thread-${scenario}`,
        );
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );
});
