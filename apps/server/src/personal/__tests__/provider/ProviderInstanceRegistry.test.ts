// hbots: personal tests for apps/server/src/provider/ProviderInstanceRegistry.test.ts, moved out of upstream's file (phase 3 step 2).
import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as CodexInstallation from "../../../provider/CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../../../provider/CodexManagedTokenBroker.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type ClaudeSettings,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { ClaudeDriver } from "../../../provider/Drivers/ClaudeDriver.ts";
import * as ModelManifest from "../../../provider/ModelManifest.ts";
import * as ResetCreditCoordinator from "../../../provider/resetCreditCoordinator.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeProviderInstanceRegistry } from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderInstallationGate from "../../../provider/ProviderInstallationGate.ts";
import * as ProviderOrchestrationAdapterInfrastructure from "../../../provider/ProviderOrchestrationAdapterInfrastructure.ts";
import * as PortScanner from "../../../preview/PortScanner.ts";
import * as ProviderHostLive from "../../../provider/ProviderHostLive.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";

import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const layerTestHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
);

// The mock CLIs from makeTildeProviderFixtures are scripts Windows cannot execute.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");

const layerBackgroundPolicyAlwaysRun = Layer.mock(BackgroundPolicy.BackgroundPolicy)({
  reportClientActivity: () => Effect.void,
  removeRpcClient: () => Effect.void,
  snapshot: Effect.succeed({
    hostPower: {
      source: "unknown",
      idle: "unknown",
      idleSeconds: null,
      locked: "unknown",
      suspended: false,
      onBattery: "unknown",
      lowPowerMode: "unknown",
      thermalState: "unknown",
      stale: true,
      updatedAt: TEST_EPOCH,
    },
    leases: [],
    activeForegroundLeaseCount: 0,
    activeScopeKeys: [],
    shouldRunOpportunisticWork: true,
    updatedAt: TEST_EPOCH,
  }),
  shouldRunScopeWork: () => Effect.succeed(true),
  shouldRunOpportunisticWork: Effect.succeed(true),
});

const makeClaudeConfig = (overrides: Partial<ClaudeSettings>): ClaudeSettings => ({
  enabled: false,
  binaryPath: "claude",
  homePath: "",
  customModels: [],
  launchArgs: "",
  autoCompactWindow: "",
  idleCompaction: "default",
  ...overrides,
});

const makeTildeProviderFixtures = Effect.fn(
  "ProviderInstanceRegistry.test.makeTildeProviderFixtures",
)(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homePath = yield* HostProcess.HomeDirectory;
  const fixtureDir = yield* fileSystem.makeTempDirectoryScoped({
    directory: homePath,
    prefix: ".t3-provider-path-test-",
  });
  yield* fileSystem.writeFileString(
    path.join(fixtureDir, "package.json"),
    JSON.stringify({ type: "commonjs" }),
  );
  const codexPath = path.join(fixtureDir, "codex");
  const claudePath = path.join(fixtureDir, "claude.mjs");
  const claudeHomePath = path.join(fixtureDir, "claude-home");
  const codexScriptPath = path.join(fixtureDir, "codex-script.json");
  const codexFixtureDir = path.join(import.meta.dirname, "../../../provider/testFixtures");

  yield* fileSystem.copyFile(path.join(codexFixtureDir, "codexCollabMockPeer.sh"), codexPath);
  yield* fileSystem.copyFile(
    path.join(codexFixtureDir, "codexCollabMockPeer.mjs"),
    path.join(fixtureDir, "codexCollabMockPeer.mjs"),
  );
  yield* fileSystem.copyFile(
    path.join(codexFixtureDir, "codexMultiAgentWire.json"),
    path.join(fixtureDir, "codexMultiAgentWire.json"),
  );
  yield* fileSystem.writeFileString(
    codexScriptPath,
    JSON.stringify({ rootThreadId: "probe-thread", notifications: [] }),
  );
  yield* fileSystem.chmod(codexPath, 0o755);

  yield* fileSystem.copyFile(
    yield* path.fromFileUrl(
      new URL(
        "../../../provider/testing/ProviderInstanceRegistryLive.fixture.mjs",
        import.meta.url,
      ),
    ),
    claudePath,
  );
  yield* fileSystem.chmod(claudePath, 0o755);
  yield* fileSystem.makeDirectory(claudeHomePath);

  const asTildePath = (filePath: string) => `~/${path.relative(homePath, filePath)}`;
  return {
    codexBinaryPath: asTildePath(codexPath),
    claudeBinaryPath: asTildePath(claudePath),
    claudeHomePath,
    codexScriptPath,
  };
});
describe("ProviderInstanceRegistry — multi-instance codex slice", () => {
  const layerBaseDeps = ServerConfig.layerTest(process.cwd(), {
    prefix: "provider-instance-registry-test",
  }).pipe(
    Layer.provideMerge(
      Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
        endpoint: Effect.succeed("unused-private-pipe"),
      }),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(
      Layer.mock(CodexInstallation.CodexInstallation)({
        managedDirectory: "unused-managed-installation",
      }),
    ),
    Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
    Layer.provideMerge(Layer.mock(SecretResolver.SecretResolver)({})),
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(
          EnvironmentId.make("00000000-0000-4000-8000-000000000001"),
        ),
      }),
    ),
    Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(layerTestHttpClient),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(
      Layer.succeed(
        ProviderEventLoggers.ProviderEventLoggers,
        ProviderEventLoggers.NoOpProviderEventLoggers,
      ),
    ),
    // A real lookup runs `npm view` with its cache in the temp base dir and can outlive that
    // dir's removal at teardown; no test here checks version advisories.
    Layer.provideMerge(
      Layer.succeed(ProviderLatestVersions.ProviderLatestVersions, {
        cached: () => Effect.succeed(null),
        lastKnown: () => Effect.succeed(null),
        invalidate: () => Effect.void,
        invalidateAll: Effect.void,
      }),
    ),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provideMerge(ProviderInstallationGate.layer),
    Layer.provideMerge(ModelManifest.layerTest),
    Layer.provideMerge(ResetCreditCoordinator.layerTest),
  );
  const layerBase = ProviderHostLive.layer.pipe(Layer.provideMerge(layerBaseDeps));
  const layerTest = ProviderOrchestrationAdapterInfrastructure.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provideMerge(PortScanner.layerTest),
    Layer.provideMerge(layerBase),
  );

  it.live.skipIf(windowsHost)(
    "keeps the last known Claude reset credit when the usage read is rate limited",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixtures = yield* makeTildeProviderFixtures();
        yield* fs.writeFileString(
          path.join(fixtures.claudeHomePath, ".credentials.json"),
          '{"claudeAiOauth":{"accessToken":"fake-token"}}',
        );
        yield* fs.writeFileString(
          path.join(fixtures.claudeHomePath, ".claude.json"),
          '{"oauthAccount":{"organizationUuid":"fake-org"}}',
        );
        const rateLimited = yield* Ref.make(false);
        const client = HttpClient.make((request) =>
          Effect.gen(function* () {
            if (request.url.endsWith("/api/oauth/usage")) {
              if (yield* Ref.get(rateLimited)) {
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({ error: "rate limited" }, { status: 429 }),
                );
              }
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  cedar_ember: {
                    eligible: true,
                    next_grant_id: "grant_a",
                    grants: [{ id: "grant_a", resets_left: 1, usable_now: true }],
                  },
                }),
              );
            }
            return HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }));
          }),
        );
        const instanceId = ProviderInstanceId.make("claude_reset_unreadable");
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [ClaudeDriver],
          configMap: {
            [instanceId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: makeClaudeConfig({
                enabled: true,
                binaryPath: fixtures.claudeBinaryPath,
                homePath: fixtures.claudeHomePath,
              }),
            },
          },
        }).pipe(Effect.provideService(HttpClient.HttpClient, client));
        const instance = yield* registry.getInstance(instanceId);
        expect(instance).toBeDefined();
        const known = yield* instance!.snapshot.refresh;
        expect(known.usageLimits?.resetCredits?.availableCount).toBe(1);

        yield* Ref.set(rateLimited, true);
        const unreadable = yield* instance!.snapshot.refresh;
        expect(unreadable.usageLimits?.resetCredits?.availableCount).toBe(1);
      }).pipe(
        // macOS logins live in the Keychain, where resets are never read.
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provide(layerTest),
      ),
  );

  const makeClaudeKeptCreditFixture = Effect.fnUntraced(function* (input: {
    readonly endsAtMs?: number;
    readonly claimResult?: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixtures = yield* makeTildeProviderFixtures();
    const credentialsPath = path.join(fixtures.claudeHomePath, ".credentials.json");
    const accountConfigPath = path.join(fixtures.claudeHomePath, ".claude.json");
    yield* fs.writeFileString(credentialsPath, '{"claudeAiOauth":{"accessToken":"fake-token"}}');
    yield* fs.writeFileString(accountConfigPath, '{"oauthAccount":{"organizationUuid":"org-a"}}');
    const unreadable = yield* Ref.make(false);
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        if (request.url.endsWith("/api/oauth/usage")) {
          if (yield* Ref.get(unreadable)) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ error: "rate limited" }, { status: 429 }),
            );
          }
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              cedar_ember: {
                eligible: true,
                next_grant_id: "grant_a",
                grants: [
                  {
                    id: "grant_a",
                    resets_left: 1,
                    usable_now: true,
                    ...(input.endsAtMs === undefined
                      ? {}
                      : { ends_at: DateTime.formatIso(DateTime.makeUnsafe(input.endsAtMs)) }),
                  },
                ],
              },
            }),
          );
        }
        if (request.url.endsWith("/reset_rate_limits")) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ result: input.claimResult ?? "reset" }),
          );
        }
        return HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }));
      }),
    );
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: () =>
            Promise.resolve({
              commands: [{ name: "compact", description: "", argumentHint: "" }],
              account: {
                email: "account-a@example.com",
                subscriptionType: "pro",
                tokenSource: "oauth",
              },
            }),
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
            rate_limits_available: true,
            rate_limits: {
              five_hour: { utilization: 12, resets_at: "2026-07-18T14:39:00Z" },
            },
          }),
        }) as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const instanceId = ProviderInstanceId.make("claude_kept_credit");
    const { registry } = yield* makeProviderInstanceRegistry({
      drivers: [ClaudeDriver],
      configMap: {
        [instanceId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          config: makeClaudeConfig({
            enabled: true,
            binaryPath: fixtures.claudeBinaryPath,
            homePath: fixtures.claudeHomePath,
          }),
        },
      },
    }).pipe(Effect.provideService(HttpClient.HttpClient, client));
    const instance = yield* registry.getInstance(instanceId);
    expect(instance).toBeDefined();
    return {
      instance: instance!,
      unreadable,
      fs,
      credentialsPath,
      accountConfigPath,
      refresh: instance!.snapshot.refresh,
      invalidateCaches: instance!.invalidateCaches ?? Effect.void,
    };
  });

  it.effect.skipIf(windowsHost)(
    "retires the kept Claude reset credit after a successful redeem",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeClaudeKeptCreditFixture({ claimResult: "reset" });
        expect((yield* fixture.refresh).usageLimits?.resetCredits?.availableCount).toBe(1);

        yield* Ref.set(fixture.unreadable, true);
        yield* fixture.invalidateCaches;
        expect((yield* fixture.refresh).usageLimits?.resetCredits?.availableCount).toBe(1);

        // The redeem's re-probe must land in a later millisecond than the read.
        yield* TestClock.adjust("1 second");
        yield* fixture.instance.consumeResetCredit!(undefined);
        yield* fixture.invalidateCaches;
        expect((yield* fixture.refresh).usageLimits?.resetCredits).toBeUndefined();
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.effect.skipIf(windowsHost)(
    "retires the kept Claude reset credit after an already redeemed answer",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeClaudeKeptCreditFixture({ claimResult: "already_used" });
        expect((yield* fixture.refresh).usageLimits?.resetCredits?.availableCount).toBe(1);

        yield* Ref.set(fixture.unreadable, true);
        yield* fixture.invalidateCaches;
        expect((yield* fixture.refresh).usageLimits?.resetCredits?.availableCount).toBe(1);

        // The redeem's re-probe must land in a later millisecond than the read.
        yield* TestClock.adjust("1 second");
        yield* fixture.instance.consumeResetCredit!(undefined);
        yield* fixture.invalidateCaches;
        expect((yield* fixture.refresh).usageLimits?.resetCredits).toBeUndefined();
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.effect.skipIf(windowsHost)(
    "retires the kept Claude reset credit when the account changes or signs out",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeClaudeKeptCreditFixture({});
        expect((yield* fixture.refresh).usageLimits?.resetCredits?.availableCount).toBe(1);

        yield* Ref.set(fixture.unreadable, true);
        yield* fixture.invalidateCaches;
        expect((yield* fixture.refresh).usageLimits?.resetCredits?.availableCount).toBe(1);

        yield* fixture.fs.writeFileString(
          fixture.accountConfigPath,
          '{"oauthAccount":{"organizationUuid":"org-b"}}',
        );
        yield* fixture.invalidateCaches;
        expect((yield* fixture.refresh).usageLimits?.resetCredits).toBeUndefined();

        yield* Ref.set(fixture.unreadable, false);
        yield* fixture.invalidateCaches;
        expect((yield* fixture.refresh).usageLimits?.resetCredits?.availableCount).toBe(1);

        yield* Ref.set(fixture.unreadable, true);
        yield* fixture.fs.remove(fixture.credentialsPath);
        yield* fixture.invalidateCaches;
        expect((yield* fixture.refresh).usageLimits?.resetCredits).toBeUndefined();
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.effect.skipIf(windowsHost)(
    "retires the kept Claude reset credit after its own expiry passes",
    () =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const fixture = yield* makeClaudeKeptCreditFixture({
          endsAtMs: now + 60 * 60 * 1000,
        });
        expect((yield* fixture.refresh).usageLimits?.resetCredits?.availableCount).toBe(1);

        yield* TestClock.adjust("2 hours");
        yield* Ref.set(fixture.unreadable, true);
        yield* fixture.invalidateCaches;
        expect((yield* fixture.refresh).usageLimits?.resetCredits).toBeUndefined();
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.effect.skipIf(windowsHost)(
    "retires the kept Claude reset credit after the six hour backstop",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeClaudeKeptCreditFixture({});
        expect((yield* fixture.refresh).usageLimits?.resetCredits?.availableCount).toBe(1);

        yield* TestClock.adjust(6 * 60 * 60 * 1000 + 1);
        yield* Ref.set(fixture.unreadable, true);
        yield* fixture.invalidateCaches;
        expect((yield* fixture.refresh).usageLimits?.resetCredits).toBeUndefined();
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  type RaceMode = "ok" | "429" | "nocredit";
  const raceFixture = Effect.fnUntraced(function* (input: {
    readonly endsAtMs?: number;
    readonly claim?: () => Response;
    readonly name: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixtures = yield* makeTildeProviderFixtures();
    const credentialsPath = path.join(fixtures.claudeHomePath, ".credentials.json");
    const accountConfigPath = path.join(fixtures.claudeHomePath, ".claude.json");
    yield* fs.writeFileString(credentialsPath, '{"claudeAiOauth":{"accessToken":"fake-token"}}');
    yield* fs.writeFileString(accountConfigPath, '{"oauthAccount":{"organizationUuid":"org-a"}}');
    const mode = yield* Ref.make<RaceMode>("ok");
    const armed = yield* Ref.make(false);
    const gate = yield* Deferred.make<void>();
    const blocked = yield* Deferred.make<void>();
    const events: string[] = [];
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        if (request.url.endsWith("/api/oauth/usage")) {
          if (yield* Ref.get(armed)) {
            yield* Ref.set(armed, false);
            events.push("usageA:start(blocked)");
            yield* Deferred.succeed(blocked, undefined);
            yield* Deferred.await(gate);
            events.push("usageA:end(returns 1 credit)");
            return HttpClientResponse.fromWeb(request, Response.json(grant(input.endsAtMs)));
          }
          const m = yield* Ref.get(mode);
          events.push(`usage:${m}`);
          if (m === "429")
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ error: "rl" }, { status: 429 }),
            );
          if (m === "nocredit") return HttpClientResponse.fromWeb(request, Response.json({}));
          return HttpClientResponse.fromWeb(request, Response.json(grant(input.endsAtMs)));
        }
        if (request.url.endsWith("/reset_rate_limits")) {
          events.push("claim");
          return HttpClientResponse.fromWeb(
            request,
            input.claim ? input.claim() : Response.json({ result: "reset" }),
          );
        }
        return HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }));
      }),
    );
    const grant = (endsAtMs?: number) => ({
      cedar_ember: {
        eligible: true,
        next_grant_id: "grant_a",
        grants: [
          {
            id: "grant_a",
            resets_left: 1,
            usable_now: true,
            ...(endsAtMs === undefined
              ? {}
              : { ends_at: DateTime.formatIso(DateTime.makeUnsafe(endsAtMs)) }),
          },
        ],
      },
    });
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: () =>
            Promise.resolve({
              commands: [{ name: "compact", description: "", argumentHint: "" }],
              account: { email: "a@example.com", subscriptionType: "pro", tokenSource: "oauth" },
            }),
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
            rate_limits_available: true,
            rate_limits: { five_hour: { utilization: 12, resets_at: "2026-07-18T14:39:00Z" } },
          }),
        }) as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const instanceId = ProviderInstanceId.make(input.name);
    const { registry } = yield* makeProviderInstanceRegistry({
      drivers: [ClaudeDriver],
      configMap: {
        [instanceId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          config: makeClaudeConfig({
            enabled: true,
            binaryPath: fixtures.claudeBinaryPath,
            homePath: fixtures.claudeHomePath,
          }),
        },
      },
    }).pipe(Effect.provideService(HttpClient.HttpClient, client));
    const instance = (yield* registry.getInstance(instanceId))!;
    const credits = (s: {
      readonly usageLimits?:
        | { readonly resetCredits?: { readonly availableCount: number } | undefined }
        | undefined;
    }) => s.usageLimits?.resetCredits?.availableCount ?? null;
    const refresh = Effect.gen(function* () {
      yield* instance.invalidateCaches ?? Effect.void;
      return credits(yield* instance.snapshot.refresh);
    });
    return {
      instance,
      mode,
      armed,
      gate,
      blocked,
      events,
      fs,
      credentialsPath,
      accountConfigPath,
      refresh,
      credits,
    };
  });

  // A read that started before a redeem answers with the pre-spend credit.
  // It must not bring the spent credit back.
  it.live.skipIf(windowsHost)(
    "ignores a usage read that started before a redeem retired the credit",
    () =>
      Effect.gen(function* () {
        const f = yield* raceFixture({ name: "claude_redeem_race" });
        expect(yield* f.refresh).toBe(1);
        yield* f.instance.invalidateCaches ?? Effect.void;
        yield* Ref.set(f.armed, true);
        const readBefore = yield* Effect.forkChild(f.instance.snapshot.refresh);
        yield* Deferred.await(f.blocked);
        yield* Ref.set(f.mode, "429");
        const redeem = yield* Effect.forkChild(
          f.instance.consumeResetCredit!(undefined).pipe(Effect.result),
        );
        yield* Effect.sleep("1500 millis");
        expect(f.events).toContain("claim");
        yield* Deferred.succeed(f.gate, undefined);
        expect(f.credits(yield* Fiber.join(readBefore))).toBeNull();
        yield* Fiber.join(redeem);
        expect(f.credits(yield* f.instance.snapshot.getSnapshot)).toBeNull();
        expect(yield* f.refresh).toBeNull();
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );
});
