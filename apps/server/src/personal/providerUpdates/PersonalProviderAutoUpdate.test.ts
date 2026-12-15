import {
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationThreadShell,
  type PersonalBot,
  type ProviderSession,
  type ServerProvider,
  type ServerProviderSmokeCheck,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ANTIGRAVITY_VERIFY_MESSAGE } from "../../provider/acp/AntigravityTurnOutcome.ts";
import { autoUpdateMetaKey } from "./providerAutoUpdate.ts";
import { makeWith, type PersonalProviderUpdatesDeps } from "./PersonalProviderUpdates.ts";

const CLAUDE = ProviderInstanceId.make("claudeAgent");
const BOT_THREAD = ThreadId.make("thread-bot");
const NOW = "2026-11-04T10:00:00.000Z";

const advisory = (version: string, latest: string, overrides: Record<string, unknown> = {}) => ({
  status: latest === version ? ("current" as const) : ("behind_latest" as const),
  currentVersion: version,
  latestVersion: latest,
  updateCommand: "mise install claude@latest",
  canUpdate: true,
  canInstallVersion: true,
  checkedAt: NOW,
  message: null,
  ...overrides,
});

const claude = (version: string | null, latest: string): ServerProvider => ({
  instanceId: CLAUDE,
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: NOW,
  models: [
    {
      slug: "claude-opus-5",
      name: "Opus 5",
      isDefault: true,
      capabilities: [],
    } as never,
  ],
  slashCommands: [],
  skills: [],
  versionAdvisory: advisory(version ?? latest, latest),
});

const session = (
  threadId: ThreadId,
  overrides: Partial<ProviderSession> = {},
): ProviderSession => ({
  provider: ProviderDriverKind.make("claudeAgent"),
  providerInstanceId: CLAUDE,
  status: "ready",
  runtimeMode: "full-access",
  threadId,
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const shell = (overrides: Record<string, unknown> = {}) =>
  ({
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    latestTurn: null,
    session: null,
    ...overrides,
  }) as unknown as OrchestrationThreadShell;

const bot = {
  modelSelection: { instanceId: CLAUDE, model: "claude-opus-5" },
  sortOrder: 0,
} as unknown as PersonalBot;

const makeHarness = (meta = new Map<string, string>()) => {
  const state = {
    providers: [claude("2.1.310", "2.1.317")] as Array<ServerProvider>,
    sessions: [] as Array<ProviderSession>,
    shells: new Map<ThreadId, OrchestrationThreadShell>(),
    meta,
    smokeModels: [] as Array<string>,
    /** The instance each test message ran on. */
    smokeInstances: [] as Array<string>,
    /** Runs while the test message is in flight (to open a sign-in mid-test). */
    duringSmoke: undefined as (() => void) | undefined,
    smokeFailure: null as string | null,
    smokeTestAvailable: true,
    /** Makes starting the test crash, as when the runtime refuses to begin it. */
    crashSmokeTest: false,
    bots: [bot],
    updates: [] as Array<{ readonly targetVersion?: string; readonly rollback: boolean }>,
    autoUpdates: [] as Array<unknown>,
    projections: [] as Array<ServerProviderSmokeCheck | null>,
    pushes: [] as Array<{ instanceId: string; label: string; version: string }>,
    /** Instances with a sign-in flow open. */
    signingIn: new Set<string>(),
    /** What the updater leaves installed; undefined means it honoured the target. */
    updateLandsAs: undefined as string | null | undefined,
  };
  const setProvider = (version: string | null, latest: string) => {
    state.providers = [claude(version, latest)];
  };
  const deps: PersonalProviderUpdatesDeps = {
    getProviders: Effect.sync(() => state.providers),
    providerChanges: Stream.empty,
    refreshInstance: () => Effect.sync(() => state.providers),
    setSmokeCheck: (instanceId, smokeCheck) =>
      Effect.sync(() => {
        if (state.crashSmokeTest && smokeCheck?.status === "checking") {
          throw new Error("the test message could not start");
        }
        state.projections.push(smokeCheck);
        state.providers = state.providers.map((provider) => {
          if (provider.instanceId !== instanceId) return provider;
          const next = { ...provider };
          if (smokeCheck === null) delete next.smokeCheck;
          else next.smokeCheck = smokeCheck;
          return next;
        });
      }),
    setAutoUpdate: (instanceId, autoUpdate) =>
      Effect.sync(() => {
        state.autoUpdates.push(autoUpdate);
        state.providers = state.providers.map((provider) => {
          if (provider.instanceId !== instanceId) return provider;
          const next = { ...provider };
          if (autoUpdate === null) delete next.autoUpdate;
          else next.autoUpdate = autoUpdate;
          return next;
        });
      }),
    updateProvider: (input) =>
      Effect.gen(function* () {
        if (input.rollback === true) {
          const previous = state.providers[0]?.smokeCheck?.previousVersion;
          if (previous !== input.targetVersion) {
            return yield* Effect.fail({
              _tag: "ProviderUpdateError",
              reason:
                "This version is no longer recommended or this installer cannot install a specific version.",
            });
          }
        }
        state.updates.push({
          ...(input.targetVersion === undefined ? {} : { targetVersion: input.targetVersion }),
          rollback: input.rollback === true,
        });
        const target =
          input.targetVersion ??
          input.provider.versionAdvisory?.latestVersion ??
          input.provider.version ??
          "2.1.317";
        const landed =
          input.rollback === true || state.updateLandsAs === undefined
            ? target
            : state.updateLandsAs;
        setProvider(landed, target === "2.1.310" ? "2.1.317" : target);
        return state.providers;
      }),
    runtimeEvents: Stream.empty,
    listSessions: Effect.sync(() => state.sessions),
    stopSession: () => Effect.void,
    threadShell: (threadId) => Effect.sync(() => Option.fromNullishOr(state.shells.get(threadId))),
    isPersonalThread: () => Effect.succeed(true),
    listBots: Effect.sync(() => state.bots),
    getMeta: (key) => Effect.sync(() => Option.fromNullishOr(state.meta.get(key))),
    setMeta: (key, value) => Effect.sync(() => void state.meta.set(key, value)),
    smokeTestFor: (instanceId) =>
      Effect.succeed(
        state.smokeTestAvailable
          ? Option.some((model: string) =>
              Effect.suspend(() => {
                state.smokeModels.push(model);
                state.smokeInstances.push(instanceId);
                state.duringSmoke?.();
                return state.smokeFailure === null
                  ? Effect.void
                  : Effect.fail({ detail: state.smokeFailure });
              }),
            )
          : Option.none(),
      ),
    notifyBroken: (input) => Effect.sync(() => void state.pushes.push(input)),
    signInOpen: (instanceId) => Effect.sync(() => state.signingIn.has(instanceId)),
  };
  return { state, deps, setProvider };
};

it.effect("auto-updates a behind provider once, tests the new version and shows it", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    const service = yield* makeWith(deps);

    yield* service.autoUpdatePass;

    assert.deepEqual(state.updates, [{ rollback: false }]);
    assert.equal(state.providers[0]?.version, "2.1.317");
    assert.deepEqual(state.smokeModels, ["claude-opus-5"]);
    assert.equal(state.providers[0]?.autoUpdate?.status, "updated");
    assert.equal(state.providers[0]?.autoUpdate?.fromVersion, "2.1.310");
    assert.equal(state.providers[0]?.autoUpdate?.toVersion, "2.1.317");
    assert.equal(state.providers[0]?.autoUpdate?.message, "Updated automatically.");
    assert.include(state.meta.get(autoUpdateMetaKey(CLAUDE)) ?? "", '"toVersion":"2.1.317"');

    yield* service.autoUpdatePass;
    assert.equal(state.updates.length, 1);
  }).pipe(Effect.scoped),
);

it.effect("waits for a turn on the provider to finish", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    const service = yield* makeWith(deps);
    state.sessions = [session(BOT_THREAD, { status: "running", activeTurnId: "turn-1" as never })];
    state.shells.set(BOT_THREAD, shell({ latestTurn: { state: "running" } }));

    yield* service.autoUpdatePass;
    assert.deepEqual(state.updates, []);

    state.sessions = [session(BOT_THREAD)];
    state.shells.set(BOT_THREAD, shell({ latestTurn: { state: "completed" } }));
    yield* service.autoUpdatePass;
    assert.equal(state.updates.length, 1);
    assert.equal(state.providers[0]?.version, "2.1.317");
  }).pipe(Effect.scoped),
);

it.effect("rolls back to the previous version when the new one fails its test", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    const service = yield* makeWith(deps);
    state.smokeFailure = "API Error: 500";

    yield* service.autoUpdatePass;

    assert.deepEqual(state.updates, [
      { rollback: false },
      { targetVersion: "2.1.310", rollback: true },
    ]);
    assert.equal(state.providers[0]?.version, "2.1.310");
    assert.equal(state.providers[0]?.autoUpdate?.status, "rolled_back");
    assert.equal(state.providers[0]?.autoUpdate?.toVersion, "2.1.317");
    assert.include(state.providers[0]?.autoUpdate?.message ?? "", "2.1.310");
    assert.include(state.providers[0]?.autoUpdate?.message ?? "", "API Error: 500");
    assert.equal(state.providers[0]?.smokeCheck, undefined);
  }).pipe(Effect.scoped),
);

it.effect("tests and rolls back when the updater delivers a different version", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    const service = yield* makeWith(deps);
    state.updateLandsAs = "2.1.316";

    yield* service.autoUpdatePass;

    assert.deepEqual(state.updates, [
      { rollback: false },
      { targetVersion: "2.1.310", rollback: true },
    ]);
    assert.deepEqual(state.smokeModels, ["claude-opus-5"]);
    assert.equal(state.providers[0]?.version, "2.1.310");
    assert.equal(state.providers[0]?.autoUpdate?.status, "failed");
    assert.equal(state.providers[0]?.autoUpdate?.toVersion, "2.1.317");
    assert.include(state.providers[0]?.autoUpdate?.message ?? "", "2.1.316");
    assert.include(state.providers[0]?.autoUpdate?.message ?? "", "2.1.317");
    assert.include(state.providers[0]?.autoUpdate?.message ?? "", "Went back to 2.1.310");
  }).pipe(Effect.scoped),
);

it.effect("rolls back when the updater leaves no version to test", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    const service = yield* makeWith(deps);
    state.updateLandsAs = null;

    yield* service.autoUpdatePass;

    assert.deepEqual(state.updates, [
      { rollback: false },
      { targetVersion: "2.1.310", rollback: true },
    ]);
    assert.deepEqual(state.smokeModels, []);
    assert.equal(state.providers[0]?.version, "2.1.310");
    assert.equal(state.providers[0]?.autoUpdate?.status, "failed");
    assert.include(state.providers[0]?.autoUpdate?.message ?? "", "no version");
    assert.include(state.providers[0]?.autoUpdate?.message ?? "", "2.1.317");
  }).pipe(Effect.scoped),
);

it.effect("runs at most once a day per provider", () =>
  Effect.gen(function* () {
    const { state, deps, setProvider } = makeHarness();
    const service = yield* makeWith(deps);

    yield* service.autoUpdatePass;
    assert.equal(state.providers[0]?.version, "2.1.317");

    setProvider("2.1.317", "2.1.318");
    yield* service.autoUpdatePass;
    assert.equal(state.updates.length, 1);

    yield* TestClock.adjust("25 hours");
    yield* service.autoUpdatePass;
    assert.equal(state.updates.length, 2);
    assert.equal(state.providers[0]?.version, "2.1.318");
  }).pipe(Effect.scoped),
);

it.effect("does not loop when the installer's latest is 2.1.317 and npm says 2.1.318", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    const service = yield* makeWith(deps);

    yield* service.autoUpdatePass;
    assert.equal(state.providers[0]?.version, "2.1.317");
    assert.equal(state.providers[0]?.versionAdvisory?.latestVersion, "2.1.317");

    yield* TestClock.adjust("25 hours");
    yield* service.autoUpdatePass;
    assert.equal(state.updates.length, 1);
  }).pipe(Effect.scoped),
);

it.effect("never retries a version that failed and was rolled back", () =>
  Effect.gen(function* () {
    const { state, deps, setProvider } = makeHarness();
    const service = yield* makeWith(deps);
    state.smokeFailure = "API Error: 500";

    yield* service.autoUpdatePass;
    const attempted = state.updates.length;
    assert.equal(attempted, 2);

    yield* TestClock.adjust("25 hours");
    yield* service.autoUpdatePass;
    assert.equal(state.updates.length, attempted);

    state.smokeFailure = null;
    setProvider("2.1.310", "2.1.318");
    yield* service.autoUpdatePass;
    assert.equal(state.updates.length, attempted + 1);
    assert.equal(state.providers[0]?.version, "2.1.318");
  }).pipe(Effect.scoped),
);

it.effect("retries a release an older build rolled back when no test could run", () =>
  Effect.gen(function* () {
    const meta = new Map([
      [
        autoUpdateMetaKey(CLAUDE),
        JSON.stringify({
          status: "rolled_back",
          fromVersion: "2.1.310",
          toVersion: "2.1.317",
          message: "2.1.317 failed the test: The test message could not run. Went back to 2.1.310.",
          attemptedAt: "1970-01-01T00:00:00.000Z",
          finishedAt: "1970-01-01T00:00:01.000Z",
        }),
      ],
    ]);
    const { state, deps } = makeHarness(meta);
    const service = yield* makeWith(deps);
    yield* TestClock.adjust("25 hours");

    yield* service.autoUpdatePass;

    assert.deepEqual(state.updates, [{ rollback: false }]);
    assert.deepEqual(state.smokeModels, ["claude-opus-5"]);
    assert.equal(state.providers[0]?.version, "2.1.317");
    assert.equal(state.providers[0]?.autoUpdate?.status, "updated");
    assert.equal(state.providers[0]?.autoUpdate?.message, "Updated automatically.");
    assert.include(state.meta.get(autoUpdateMetaKey(CLAUDE)) ?? "", '"status":"updated"');
  }).pipe(Effect.scoped),
);

it.effect("records why a provider cannot update itself instead of updating it", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    const service = yield* makeWith(deps);
    state.providers = [
      {
        ...claude("2.1.310", "2.1.317"),
        versionAdvisory: advisory("2.1.310", "2.1.317", {
          canUpdate: false,
          updateCommand: null,
        }),
      },
    ];

    yield* service.autoUpdatePass;

    assert.deepEqual(state.updates, []);
    assert.deepEqual(state.providers[0]?.autoUpdate, {
      status: "blocked",
      message: "This provider updates outside the app. Update it on your computer.",
      fromVersion: null,
      toVersion: null,
      finishedAt: null,
      nextAttemptAt: null,
    });
  }).pipe(Effect.scoped),
);

it.effect(
  "a provider with no test message finishes the update without a test instead of waiting to retry",
  () =>
    Effect.gen(function* () {
      const { state, deps } = makeHarness();
      state.smokeTestAvailable = false;
      const service = yield* makeWith(deps);

      yield* service.autoUpdatePass;

      assert.deepEqual(state.updates, [{ rollback: false }]);
      assert.equal(state.providers[0]?.version, "2.1.317");
      assert.deepEqual(state.smokeModels, []);
      assert.deepEqual(state.pushes, []);
      assert.equal(state.providers[0]?.smokeCheck, undefined);
      assert.equal(state.providers[0]?.autoUpdate?.status, "updated");
      assert.equal(
        state.providers[0]?.autoUpdate?.message,
        "Updated automatically. Not tested: this provider has no test message.",
      );
      const persisted = state.meta.get(autoUpdateMetaKey(CLAUDE)) ?? "";
      assert.include(persisted, '"status":"updated"');
      assert.include(persisted, '"toVersion":"2.1.317"');
      assert.notInclude(persisted, '"status":"updating"');

      // No retry loop: later passes neither test nor roll back the update.
      yield* service.autoUpdatePass;
      assert.equal(state.updates.length, 1);
      assert.equal(
        state.providers[0]?.autoUpdate?.message,
        "Updated automatically. Not tested: this provider has no test message.",
      );
    }).pipe(Effect.scoped),
);

it.effect(
  "a test that cannot start keeps the installed update, never rolls back or blacklists it, and tests it later",
  () =>
    Effect.gen(function* () {
      const { state, deps } = makeHarness();
      // 10 Dec: OpenCode installed its update but no test message could start.
      // That is not a failed test and must not undo the update.
      state.crashSmokeTest = true;
      const service = yield* makeWith(deps);

      yield* service.autoUpdatePass;

      assert.deepEqual(state.updates, [{ rollback: false }]);
      assert.equal(state.providers[0]?.version, "2.1.317");
      assert.deepEqual(state.smokeModels, []);
      assert.deepEqual(state.pushes, []);
      assert.equal(state.providers[0]?.smokeCheck, undefined);
      const waiting = state.meta.get(autoUpdateMetaKey(CLAUDE)) ?? "";
      assert.include(waiting, '"status":"updating"');
      assert.include(waiting, '"toVersion":"2.1.317"');
      assert.equal(state.providers[0]?.autoUpdate?.status, "updating");
      assert.include(state.providers[0]?.autoUpdate?.message ?? "", "could not run");

      // Still unable to start on the next check (which finishes the
      // interrupted update): the update stays, with no rollback or alert.
      yield* service.autoUpdatePass;
      assert.deepEqual(state.updates, [{ rollback: false }]);
      assert.equal(state.providers[0]?.version, "2.1.317");
      assert.deepEqual(state.smokeModels, []);
      assert.deepEqual(state.pushes, []);
      assert.include(state.meta.get(autoUpdateMetaKey(CLAUDE)) ?? "", '"status":"updating"');

      // Once a test can start, it tests the installed version and finishes.
      state.crashSmokeTest = false;
      yield* service.autoUpdatePass;
      assert.deepEqual(state.smokeModels, ["claude-opus-5"]);
      assert.deepEqual(state.updates, [{ rollback: false }]);
      assert.equal(state.providers[0]?.version, "2.1.317");
      assert.equal(state.providers[0]?.autoUpdate?.status, "updated");
      assert.equal(state.providers[0]?.autoUpdate?.message, "Updated automatically.");
      assert.include(state.meta.get(autoUpdateMetaKey(CLAUDE)) ?? "", '"status":"updated"');
    }).pipe(Effect.scoped),
);

it.effect("does not update a version that already failed its test", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    state.providers = [
      {
        ...claude("2.1.310", "2.1.317"),
        smokeCheck: {
          status: "failed",
          version: "2.1.310",
          checkedAt: NOW,
          message: "claude-opus-5-5: API Error: 500",
        },
      },
    ];
    const service = yield* makeWith(deps);

    yield* service.autoUpdatePass;

    assert.deepEqual(state.updates, []);
    assert.equal(state.providers[0]?.autoUpdate?.status, "blocked");
    assert.equal(
      state.providers[0]?.autoUpdate?.message,
      "The current version failed its test. Fix it before updates can run.",
    );
  }).pipe(Effect.scoped),
);

it.effect("an errored session does not block a provider update forever", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    state.sessions = [session(BOT_THREAD, { status: "error" })];
    const service = yield* makeWith(deps);

    yield* service.autoUpdatePass;

    assert.equal(state.updates.length, 1);
    assert.equal(state.providers[0]?.version, "2.1.317");
  }).pipe(Effect.scoped),
);

it.effect("finishes an update a restart interrupted", () =>
  Effect.gen(function* () {
    const meta = new Map<string, string>([
      [
        autoUpdateMetaKey(CLAUDE),
        JSON.stringify({
          status: "updating",
          fromVersion: "2.1.310",
          toVersion: "2.1.317",
          message: "Updating to 2.1.317.",
          attemptedAt: "1970-01-01T00:00:00.000Z",
          finishedAt: null,
        }),
      ],
    ]);
    const { state, deps } = makeHarness(meta);
    state.providers = [claude("2.1.317", "2.1.317")];
    const service = yield* makeWith(deps);

    yield* service.autoUpdatePass;

    assert.deepEqual(state.updates, []);
    assert.deepEqual(state.smokeModels, ["claude-opus-5"]);
    assert.equal(state.providers[0]?.autoUpdate?.status, "updated");
  }).pipe(Effect.scoped),
);

it.effect(
  "finishes an interrupted update without a test when the provider has no test message",
  () =>
    Effect.gen(function* () {
      const meta = new Map<string, string>([
        [
          autoUpdateMetaKey(CLAUDE),
          JSON.stringify({
            status: "updating",
            fromVersion: "2.1.310",
            toVersion: "2.1.317",
            message: "Updating to 2.1.317.",
            attemptedAt: "1970-01-01T00:00:00.000Z",
            finishedAt: null,
          }),
        ],
      ]);
      const { state, deps } = makeHarness(meta);
      state.providers = [claude("2.1.317", "2.1.317")];
      state.smokeTestAvailable = false;
      const service = yield* makeWith(deps);

      yield* service.autoUpdatePass;

      assert.deepEqual(state.updates, []);
      assert.deepEqual(state.smokeModels, []);
      assert.equal(state.providers[0]?.autoUpdate?.status, "updated");
      assert.equal(
        state.providers[0]?.autoUpdate?.message,
        "Updated automatically. Not tested: this provider has no test message.",
      );
      assert.include(state.meta.get(autoUpdateMetaKey(CLAUDE)) ?? "", '"status":"updated"');
    }).pipe(Effect.scoped),
);

// hbots 1.67.93: a sign-in wins over an update, and the test uses the updated account.

const SECOND = ProviderInstanceId.make("claudeAgent-second");
const SIGN_IN_SETUP = { canAuthenticate: true, canInstall: true };

it.effect("does not auto-update an account that is not signed in yet or signed out", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    const service = yield* makeWith(deps);
    const behind = claude("2.1.310", "2.1.317");

    // Just added, before its first sign-in: auth is unknown.
    state.providers = [{ ...behind, auth: { status: "unknown" }, setup: SIGN_IN_SETUP }];
    yield* service.autoUpdatePass;
    assert.deepEqual(state.updates, []);
    assert.equal(state.providers[0]?.autoUpdate?.status, "blocked");
    assert.equal(
      state.providers[0]?.autoUpdate?.message,
      "The sign-in isn't confirmed yet. Updates run once the account has been used.",
    );

    // A failed usage read is no proof of a working account either.
    state.providers = [
      {
        ...behind,
        auth: { status: "unknown" },
        setup: SIGN_IN_SETUP,
        usageLimits: { checkedAt: NOW, windows: [], unavailable: { reason: "probeFailed" } },
      },
    ];
    yield* service.autoUpdatePass;
    assert.deepEqual(state.updates, []);

    state.providers = [{ ...behind, auth: { status: "unauthenticated" }, setup: SIGN_IN_SETUP }];
    yield* service.autoUpdatePass;
    assert.deepEqual(state.updates, []);
    assert.equal(state.providers[0]?.autoUpdate?.message, "Sign in before updates can run.");

    state.providers = [{ ...behind, setup: SIGN_IN_SETUP }];
    yield* service.autoUpdatePass;
    assert.deepEqual(state.updates, [{ rollback: false }]);
  }).pipe(Effect.scoped),
);

it.effect("a provider with no sign-in of its own still updates while its auth is unknown", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    const service = yield* makeWith(deps);
    state.providers = [{ ...claude("2.1.310", "2.1.317"), auth: { status: "unknown" } }];

    yield* service.autoUpdatePass;

    assert.deepEqual(state.updates, [{ rollback: false }]);
    assert.equal(state.providers[0]?.autoUpdate?.status, "updated");
  }).pipe(Effect.scoped),
);

it.effect("waits while a sign-in is open on this account or another of the same provider", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    const service = yield* makeWith(deps);
    state.providers = [
      claude("2.1.310", "2.1.317"),
      { ...claude("2.1.317", "2.1.317"), instanceId: SECOND, auth: { status: "unknown" } },
    ];

    state.signingIn.add(SECOND);
    yield* service.autoUpdatePass;
    assert.deepEqual(state.updates, []);
    assert.equal(state.providers[0]?.autoUpdate?.status, "blocked");
    assert.equal(
      state.providers[0]?.autoUpdate?.message,
      "Sign-in is in progress. Updates wait until it finishes.",
    );

    state.signingIn = new Set([CLAUDE]);
    yield* service.autoUpdatePass;
    assert.deepEqual(state.updates, []);

    state.signingIn.clear();
    yield* service.autoUpdatePass;
    assert.deepEqual(state.updates, [{ rollback: false }]);
    assert.deepEqual(state.smokeInstances, [CLAUDE]);
  }).pipe(Effect.scoped),
);

it.effect(
  "a sign-in that cuts the test short wins: no alert, no going back, a fresh test after",
  () =>
    Effect.gen(function* () {
      const { state, deps } = makeHarness();
      const service = yield* makeWith(deps);
      // As the real runtime does: the sign-in stops the test's turn.
      state.smokeFailure = "Antigravity sign-in or sign-out is in progress.";
      state.duringSmoke = () => void state.signingIn.add(CLAUDE);

      yield* service.autoUpdatePass;
      assert.deepEqual(state.updates, [{ rollback: false }]);
      assert.equal(state.providers[0]?.version, "2.1.317");
      // The record still says "updating" and no verdict was saved.
      assert.include(state.meta.get(autoUpdateMetaKey(CLAUDE)) ?? "", '"status":"updating"');
      assert.notEqual(state.providers[0]?.smokeCheck?.status, "failed");
      assert.deepEqual(state.pushes, []);

      // Still signing in: nothing moves and nothing is tested.
      yield* service.autoUpdatePass;
      assert.deepEqual(state.updates, [{ rollback: false }]);
      assert.deepEqual(state.smokeModels, ["claude-opus-5"]);

      state.duringSmoke = undefined;
      state.smokeFailure = null;
      state.signingIn.clear();
      yield* service.autoUpdatePass;
      assert.deepEqual(state.smokeModels, ["claude-opus-5", "claude-opus-5"]);
      assert.deepEqual(state.updates, [{ rollback: false }]);
      assert.equal(state.providers[0]?.version, "2.1.317");
      assert.equal(state.providers[0]?.autoUpdate?.status, "updated");
      assert.deepEqual(state.pushes, []);
    }).pipe(Effect.scoped),
);

it.effect("a sign-in that opens after a real failure: going back waits for it to end", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    const service = yield* makeWith({
      ...deps,
      // The sign-in opens between the verdict and going back.
      notifyBroken: (input) =>
        Effect.sync(() => {
          state.pushes.push(input);
          state.signingIn.add(CLAUDE);
        }),
    });
    state.smokeFailure = "API Error: 500";

    yield* service.autoUpdatePass;
    assert.deepEqual(state.updates, [{ rollback: false }]);
    assert.equal(state.pushes.length, 1);
    assert.include(state.meta.get(autoUpdateMetaKey(CLAUDE)) ?? "", '"status":"updating"');

    yield* service.autoUpdatePass;
    assert.deepEqual(state.updates, [{ rollback: false }]);

    state.signingIn.clear();
    yield* service.autoUpdatePass;
    assert.deepEqual(state.updates, [
      { rollback: false },
      { targetVersion: "2.1.310", rollback: true },
    ]);
    assert.equal(state.providers[0]?.version, "2.1.310");
    assert.equal(state.providers[0]?.autoUpdate?.status, "rolled_back");
    // The test ran once; the later pass reused its verdict, and one alert went out.
    assert.deepEqual(state.smokeModels, ["claude-opus-5"]);
    assert.equal(state.pushes.length, 1);
  }).pipe(Effect.scoped),
);

it.effect("a sign-in that opens while the update waits for its turn check stops the install", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    const service = yield* makeWith({
      ...deps,
      // Read between the first sign-in check and the install.
      listSessions: Effect.sync(() => {
        state.signingIn.add(CLAUDE);
        return state.sessions;
      }),
    });

    yield* service.autoUpdatePass;
    assert.deepEqual(state.updates, []);
    assert.equal(
      state.providers[0]?.autoUpdate?.message,
      "Sign-in is in progress. Updates wait until it finishes.",
    );
  }).pipe(Effect.scoped),
);

it.effect("a signed-in account the server has not checked since it started still updates", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    const service = yield* makeWith(deps);
    // Antigravity says "unknown" after every restart until a bot session
    // starts; its usage read shows the account works.
    state.providers = [
      {
        ...claude("2.1.310", "2.1.317"),
        auth: { status: "unknown" },
        setup: SIGN_IN_SETUP,
        usageLimits: {
          checkedAt: NOW,
          windows: [{ id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent: 10 }],
        },
      } as ServerProvider,
    ];
    yield* service.autoUpdatePass;
    assert.deepEqual(state.updates, [{ rollback: false }]);
  }).pipe(Effect.scoped),
);

it.effect("an update a restart interrupted is finished while auth is not checked yet", () =>
  Effect.gen(function* () {
    const meta = new Map([
      [
        autoUpdateMetaKey(CLAUDE),
        JSON.stringify({
          status: "updating",
          fromVersion: "2.1.310",
          toVersion: "2.1.317",
          message: "Updating to 2.1.317.",
          attemptedAt: NOW,
          finishedAt: null,
        }),
      ],
    ]);
    const { state, deps } = makeHarness(meta);
    const service = yield* makeWith(deps);
    // A newer release is out by now, and the account is not checked since the restart.
    state.providers = [
      { ...claude("2.1.317", "2.1.320"), auth: { status: "unknown" }, setup: SIGN_IN_SETUP },
    ];
    yield* service.autoUpdatePass;
    assert.deepEqual(state.smokeModels, ["claude-opus-5"]);
    assert.include(state.meta.get(autoUpdateMetaKey(CLAUDE)) ?? "", '"status":"updated"');
    // The next release still waits until the account is seen signed in.
    assert.deepEqual(state.updates, []);
  }).pipe(Effect.scoped),
);

it.effect("an account no bot uses updates without a test and keeps the update", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    state.bots = [];
    const service = yield* makeWith(deps);

    yield* service.autoUpdatePass;

    assert.deepEqual(state.updates, [{ rollback: false }]);
    assert.deepEqual(state.smokeModels, []);
    assert.equal(state.providers[0]?.version, "2.1.317");
    assert.equal(state.providers[0]?.autoUpdate?.status, "updated");
    assert.include(state.providers[0]?.autoUpdate?.message ?? "", "Not tested: no bot uses it.");
    assert.deepEqual(state.pushes, []);
  }).pipe(Effect.scoped),
);

it.effect(
  "the after-update test runs on the updated account, not another of the same provider",
  () =>
    Effect.gen(function* () {
      const { state, deps } = makeHarness();
      state.providers = [
        claude("2.1.317", "2.1.317"),
        { ...claude("2.1.310", "2.1.317"), instanceId: SECOND },
      ];
      state.bots = [
        bot,
        {
          modelSelection: { instanceId: SECOND, model: "claude-opus-5" },
          sortOrder: 1,
        } as unknown as PersonalBot,
      ];
      const service = yield* makeWith({
        ...deps,
        updateProvider: (input) =>
          Effect.sync(() => {
            state.updates.push({ rollback: input.rollback === true });
            state.providers = state.providers.map((provider) =>
              provider.instanceId === input.provider.instanceId
                ? {
                    ...provider,
                    version: "2.1.317",
                    versionAdvisory: advisory("2.1.317", "2.1.317"),
                  }
                : provider,
            );
            return state.providers;
          }),
      });

      yield* service.autoUpdatePass;

      assert.deepEqual(state.updates, [{ rollback: false }]);
      assert.deepEqual(state.smokeInstances, [SECOND]);
      const second = state.providers.find((provider) => provider.instanceId === SECOND);
      assert.equal(second?.autoUpdate?.status, "updated");
    }).pipe(Effect.scoped),
);

/**
 * Two accounts on one shared runtime, as Antigravity's are: updating either
 * moves both. The first listed (UNUSED) has no bots; SECOND does.
 */
const UNUSED = ProviderInstanceId.make("claudeAgent-unused");
const sharedRuntime = (state: ReturnType<typeof makeHarness>["state"]) => {
  state.providers = [
    { ...claude("2.1.310", "2.1.317"), instanceId: UNUSED },
    { ...claude("2.1.310", "2.1.317"), instanceId: SECOND },
  ];
  state.bots = [
    {
      modelSelection: { instanceId: SECOND, model: "claude-opus-5" },
      sortOrder: 0,
    } as unknown as PersonalBot,
  ];
  return (input: Parameters<PersonalProviderUpdatesDeps["updateProvider"]>[0]) =>
    Effect.sync(() => {
      const target = input.targetVersion ?? input.provider.versionAdvisory?.latestVersion ?? "";
      state.updates.push({
        ...(input.targetVersion === undefined ? {} : { targetVersion: input.targetVersion }),
        rollback: input.rollback === true,
      });
      state.providers = state.providers.map((provider) => ({
        ...provider,
        version: target,
        versionAdvisory: advisory(target, "2.1.317"),
      }));
      return state.providers;
    });
};

it.effect("an unused account on a shared runtime is tested through the account bots use", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    const updateProvider = sharedRuntime(state);
    const service = yield* makeWith({ ...deps, updateProvider });

    yield* service.autoUpdatePass;

    // One install moved both accounts; the other account is not updated again.
    assert.deepEqual(state.updates, [{ rollback: false }]);
    assert.deepEqual(state.smokeInstances, [SECOND]);
    const unused = state.providers.find((provider) => provider.instanceId === UNUSED);
    assert.equal(unused?.autoUpdate?.status, "updated");
    assert.notInclude(unused?.autoUpdate?.message ?? "", "Not tested");
  }).pipe(Effect.scoped),
);

it.effect("a shared runtime that fails through the used account goes back for both accounts", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    const updateProvider = sharedRuntime(state);
    const service = yield* makeWith({ ...deps, updateProvider });
    state.smokeFailure = "API Error: 500";

    yield* service.autoUpdatePass;

    assert.deepEqual(state.updates, [
      { rollback: false },
      { targetVersion: "2.1.310", rollback: true },
    ]);
    assert.deepEqual(state.smokeInstances, [SECOND]);
    for (const instanceId of [UNUSED, SECOND]) {
      assert.include(state.meta.get(autoUpdateMetaKey(instanceId)) ?? "", '"status":"rolled_back"');
    }
    // Neither account tries the same release again.
    yield* service.autoUpdatePass;
    assert.equal(state.updates.length, 2);
  }).pipe(Effect.scoped),
);

it.effect("a signed-out account holds an installed update: no test, no alert, no going back", () =>
  Effect.gen(function* () {
    const updating = JSON.stringify({
      status: "updating",
      fromVersion: "2.1.310",
      toVersion: "2.1.317",
      message: "Updating to 2.1.317.",
      attemptedAt: NOW,
      finishedAt: null,
    });
    const { state, deps } = makeHarness(new Map([[autoUpdateMetaKey(CLAUDE), updating]]));
    const service = yield* makeWith(deps);
    // A sign-out ended while the update waited: on the new version, not behind.
    state.providers = [
      {
        ...claude("2.1.317", "2.1.317"),
        auth: { status: "unauthenticated" },
        setup: SIGN_IN_SETUP,
      },
    ];

    yield* service.autoUpdatePass;
    yield* service.autoUpdatePass;

    assert.deepEqual(state.smokeModels, []);
    assert.deepEqual(state.pushes, []);
    assert.deepEqual(state.updates, []);
    assert.equal(state.meta.get(autoUpdateMetaKey(CLAUDE)), updating);
    // Shown, not "Updating" forever: the owner sees what the test waits for.
    assert.equal(state.providers[0]?.autoUpdate?.status, "updating");
    assert.include(
      state.providers[0]?.autoUpdate?.message ?? "",
      "waits until the account is signed in",
    );

    state.providers = [claude("2.1.317", "2.1.317")];
    yield* service.autoUpdatePass;
    assert.deepEqual(state.smokeModels, ["claude-opus-5"]);
    assert.include(state.meta.get(autoUpdateMetaKey(CLAUDE)) ?? "", '"status":"updated"');
  }).pipe(Effect.scoped),
);

it.effect("a shared runtime whose used account is signed out waits to test through it", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    const updateProvider = sharedRuntime(state);
    state.providers = state.providers.map((provider) =>
      provider.instanceId === SECOND
        ? { ...provider, auth: { status: "unauthenticated" as const } }
        : provider,
    );
    const service = yield* makeWith({ ...deps, updateProvider });

    yield* service.autoUpdatePass;

    assert.deepEqual(state.updates, [{ rollback: false }]);
    assert.deepEqual(state.smokeInstances, []);
    assert.deepEqual(state.pushes, []);
    assert.include(state.meta.get(autoUpdateMetaKey(UNUSED)) ?? "", '"status":"updating"');

    // Once that account is signed in again, the update is tested through it.
    state.providers = state.providers.map((provider) =>
      provider.instanceId === SECOND
        ? { ...provider, auth: { status: "authenticated" as const } }
        : provider,
    );
    yield* service.autoUpdatePass;
    assert.deepEqual(state.smokeInstances, [SECOND]);
    assert.include(state.meta.get(autoUpdateMetaKey(UNUSED)) ?? "", '"status":"updated"');
    assert.equal(state.updates.length, 1);
  }).pipe(Effect.scoped),
);

it.effect("a turned-off account on a shared runtime does not hold its update", () =>
  Effect.gen(function* () {
    const { state, deps } = makeHarness();
    const updateProvider = sharedRuntime(state);
    state.providers = state.providers.map((provider) =>
      provider.instanceId === SECOND
        ? { ...provider, enabled: false, auth: { status: "unauthenticated" as const } }
        : provider,
    );
    const service = yield* makeWith({ ...deps, updateProvider });

    yield* service.autoUpdatePass;

    // No bot can run on it, so nothing waits for it: the update stays, untested.
    assert.deepEqual(state.updates, [{ rollback: false }]);
    assert.deepEqual(state.smokeInstances, []);
    assert.deepEqual(state.pushes, []);
    assert.include(state.meta.get(autoUpdateMetaKey(UNUSED)) ?? "", '"status":"updated"');
  }).pipe(Effect.scoped),
);

it.effect(
  "a test Google refuses for the account (plan, verify) waits: no alert, no going back",
  () =>
    Effect.gen(function* () {
      const { state, deps } = makeHarness();
      const service = yield* makeWith(deps);
      state.smokeFailure = ANTIGRAVITY_VERIFY_MESSAGE;

      yield* service.autoUpdatePass;
      yield* service.autoUpdatePass;

      assert.deepEqual(state.updates, [{ rollback: false }]);
      assert.equal(state.providers[0]?.version, "2.1.317");
      assert.deepEqual(state.pushes, []);
      assert.include(state.meta.get(autoUpdateMetaKey(CLAUDE)) ?? "", '"status":"updating"');
      assert.include(state.providers[0]?.autoUpdate?.message ?? "", "tries again every 30 minutes");
      assert.deepEqual(state.smokeModels, ["claude-opus-5"]);

      // The owner verifies the account outside the app; the update tests again later and stays.
      state.smokeFailure = null;
      yield* TestClock.adjust("29 minutes");
      yield* service.autoUpdatePass;
      assert.deepEqual(state.smokeModels, ["claude-opus-5"]);
      yield* TestClock.adjust("1 minute");
      yield* service.autoUpdatePass;
      assert.deepEqual(state.smokeModels, ["claude-opus-5", "claude-opus-5"]);
      assert.include(state.meta.get(autoUpdateMetaKey(CLAUDE)) ?? "", '"status":"updated"');
      assert.deepEqual(state.updates, [{ rollback: false }]);
      assert.deepEqual(state.pushes, []);
    }).pipe(Effect.scoped),
);
