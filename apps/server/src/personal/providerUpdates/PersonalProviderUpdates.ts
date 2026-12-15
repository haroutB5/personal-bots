/**
 * PersonalProviderUpdates - keeps personal bots on a working provider version.
 *
 * - Records the provider version each personal-bot session started on. When
 *   the installed version changes (a one-click update, or a self-update the
 *   next provider refresh notices), sessions still on the old binary are
 *   stopped once they are idle: never during a turn, an approval or a pending
 *   question. The binding keeps its resume cursor, so the next turn resumes
 *   the same conversation on the new binary through the reactor's normal
 *   start, with the bot's instructions and isolation.
 * - Runs one isolated test message per new installed version per provider
 *   (`ProviderInstance.smokeTest`), persists the verdict, projects it onto the
 *   provider snapshot (`ServerProvider.smokeCheck`) and sends one push when it
 *   fails. A later pass clears it. A failure is not retried automatically;
 *   "Check again" (`recheck`) re-runs it on request.
 * - Except a usage limit: when no model passed and every failure was a usage
 *   limit or an empty balance (`smokeLimit.ts`), the update is not blamed. The
 *   verdict is `waiting_for_limit` with a `retryAt` (the error's "try again at"
 *   time, else the provider's usage reset, else 30 minutes out), no push, and
 *   the same single worker runs the test again a minute after it. `retryAt` is
 *   persisted, so a restart re-arms the timer (or runs the test at once when the
 *   time has passed); a retry that meets the limit again waits again with the
 *   new time. A stored "failed" verdict whose message is a usage limit (written
 *   before this existed) reads back as waiting.
 *
 * @module personal/providerUpdates/PersonalProviderUpdates
 */
import type { PersonalServerProvider as ServerProvider } from "../engine/PersonalProviders.ts";
import {
  PersonalBotsError,
  type OrchestrationThreadShell,
  type PersonalBot,
  type ProviderInstanceId,
  type ProviderSession,
  type ServerProviderAutoUpdate,
  type ServerProviderSmokeCheck,
  type ThreadId,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  PersonalProviders,
  type PersonalSessionEvent,
  type PersonalSmokeTest,
} from "../engine/PersonalProviders.ts";
import { forkParked } from "../../serverActivation.ts";
import { ProviderMaintenanceRunner } from "../../provider/providerMaintenanceRunner.ts";
import * as PersonalBotRepository from "../PersonalBotRepository.ts";
import { PersonalEngine } from "../engine/PersonalEngine.ts";
import * as PersonalPushService from "../push/PersonalPushService.ts";
import { withStallJob } from "../../observability/stallJobs.ts";
import {
  autoUpdateBlockReason,
  autoUpdateMetaKey,
  autoUpdateProjection,
  autoUpdateRetryAtMs,
  canManageAutoUpdate,
  decodePersistedAutoUpdate,
  SIGN_IN_OPEN_REASON,
  encodePersistedAutoUpdate,
  type PersistedAutoUpdate,
} from "./providerAutoUpdate.ts";
import {
  isUsageLimitFailure,
  needsAccountAction,
  smokeLimitDueAtMs,
  smokeLimitResetMs,
  smokeLimitRetryAtMs,
  spentByReadings,
  type SmokeLimitFailure,
} from "./smokeLimit.ts";

/** Catches restarts the turn-end event raced (the projection lags the provider). */
const RESTART_SWEEP_INTERVAL = Duration.seconds(30);
/** A provider that was busy or only became due later gets another look. */
const AUTO_UPDATE_SWEEP_INTERVAL = Duration.minutes(1);
const MESSAGE_MAX_LENGTH = 500;
/** Added to a failure the usage readings explain; it reads as a usage limit everywhere. */
const SPENT_BY_READINGS_NOTE = "Its usage limit is used up, so the test waits for the reset.";
/** The verdict of a provider no bot uses: nothing to test it with, so the update stays. */
const UNTESTED = "untested" as const;
/** The provider has no test message at all: the update finishes without one instead of retrying. */
const NO_SMOKE_TEST = "no-smoke-test" as const;
const NO_SMOKE_TEST_RESULT = {
  status: "updated",
  message: "Updated automatically. Not tested: this provider has no test message.",
} as const;
/**
 * Older builds recorded this reason and rolled the update back when no test
 * could run; that rollback says nothing about the release, so retry it.
 */
const TEST_COULD_NOT_RUN_REASON = "The test message could not run.";
/**
 * The test did not count: a sign-in opened on the provider, which stops its
 * runtime and refuses new turns until it ends. Nothing is saved or alerted;
 * the test runs again once the sign-in is over.
 */
const SIGN_IN_DEFERRED = "sign-in-deferred" as const;
/** The account the test would run as is signed out: the installed update waits for a sign-in. */
const WAITS_FOR_SIGN_IN = "waits-for-sign-in" as const;
/** Google wants something of the account (a plan, a verification): the update waits for it. */
const WAITS_FOR_ACCOUNT = "waits-for-account" as const;
/** How long a test Google refused for the account stands before the update tests again. */
const ACCOUNT_RETEST_MS = 30 * 60_000;
const isAccountFailure = (verdict: unknown): boolean =>
  typeof verdict === "object" &&
  verdict !== null &&
  "status" in verdict &&
  verdict.status === "failed" &&
  "message" in verdict &&
  typeof verdict.message === "string" &&
  needsAccountAction(verdict.message);
const UNTESTED_RESULT = {
  status: "updated",
  message: "Updated automatically. Not tested: no bot uses it.",
} as const;

const PersistedSmokeCheck = Schema.Struct({
  version: Schema.String,
  // "baseline": the version seen the first time; nobody updated to it, so it is not tested.
  status: Schema.Literals(["baseline", "passed", "failed", "waiting_for_limit"]),
  checkedAt: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
  // Only on waiting_for_limit: when the limit is expected to be over.
  retryAt: Schema.optional(Schema.String),
  // The model that answered (passed) or that the last attempt used (failed).
  model: Schema.optional(Schema.String),
  durationMs: Schema.optional(Schema.Int),
  // The version that worked before this one ("Go back"); set on a failure after an update.
  previousVersion: Schema.optional(Schema.String),
  // Bot models the provider no longer lists; the default model answered instead.
  missingModels: Schema.optional(Schema.Array(Schema.String)),
  // The owner pressed Test: not about an update, so no alert and no "Update broke".
  manual: Schema.optional(Schema.Boolean),
  // An "Update broke" push already went out for this version, so a later
  // failure of the same version stays quiet even after a wait for a limit.
  alerted: Schema.optional(Schema.Boolean),
});
export type PersistedSmokeCheck = typeof PersistedSmokeCheck.Type;
const decodePersisted = Schema.decodeUnknownEffect(Schema.fromJsonString(PersistedSmokeCheck));
const encodePersisted = Schema.encodeSync(Schema.fromJsonString(PersistedSmokeCheck));

export const smokeCheckMetaKey = (instanceId: ProviderInstanceId) =>
  `provider-smoke-check:${instanceId}`;

/** The name bots use for a provider: Anthropic's runtime is "Claude Code". */
export function providerProductName(
  provider: Pick<ServerProvider, "driver" | "displayName" | "instanceId">,
): string {
  if (provider.driver === "claudeAgent") return "Claude Code";
  if (provider.driver === "codex") return "Codex";
  if (provider.driver === "opencode") return "OpenCode";
  return provider.displayName ?? provider.instanceId;
}

/**
 * A session may be restarted only between turns: the provider reports no
 * active turn, and the thread has no running turn, approval or pending input.
 */
export function isIdleForRestart(
  session: ProviderSession,
  shell: OrchestrationThreadShell | undefined,
): boolean {
  if (session.status !== "ready" || session.activeTurnId !== undefined) return false;
  if (shell === undefined) return true;
  if (shell.hasPendingApprovals || shell.hasPendingUserInput) return false;
  if (shell.latestTurn?.state === "running") return false;
  return shell.session?.status !== "running" && shell.session?.status !== "starting";
}

export type SmokeTest = (model: string) => Effect.Effect<void, { readonly detail: string }>;

/** Any tagged service error; the service logs and moves on rather than branching on them. */
interface DepFailure {
  readonly _tag: string;
}

/** What the service reads and drives; `layer` wires the real services. */
export interface PersonalProviderUpdatesDeps {
  readonly getProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;
  readonly providerChanges: Stream.Stream<ReadonlyArray<ServerProvider>>;
  readonly refreshInstance: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ReadonlyArray<ServerProvider>>;
  readonly setSmokeCheck: (
    instanceId: ProviderInstanceId,
    state: ServerProviderSmokeCheck | null,
  ) => Effect.Effect<void>;
  /**
   * Runs the provider's normal update path (lock, compatibility gate and
   * version verification included). `targetVersion` + `rollback` is the same
   * "go back" the Settings button uses.
   */
  readonly updateProvider: (input: {
    readonly provider: ServerProvider;
    readonly targetVersion?: string;
    readonly rollback?: boolean;
  }) => Effect.Effect<ReadonlyArray<ServerProvider>, DepFailure>;
  readonly setAutoUpdate: (
    instanceId: ProviderInstanceId,
    state: ServerProviderAutoUpdate | null,
  ) => Effect.Effect<void>;
  readonly runtimeEvents: Stream.Stream<PersonalSessionEvent>;
  readonly listSessions: Effect.Effect<ReadonlyArray<ProviderSession>>;
  readonly stopSession: (threadId: ThreadId) => Effect.Effect<void, DepFailure>;
  readonly threadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<OrchestrationThreadShell>, DepFailure>;
  readonly isPersonalThread: (threadId: ThreadId) => Effect.Effect<boolean, DepFailure>;
  readonly listBots: Effect.Effect<ReadonlyArray<PersonalBot>, DepFailure>;
  readonly getMeta: (key: string) => Effect.Effect<Option.Option<string>, DepFailure>;
  readonly setMeta: (key: string, value: string) => Effect.Effect<void, DepFailure>;
  readonly smokeTestFor: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<Option.Option<SmokeTest>>;
  readonly notifyBroken: (input: {
    readonly instanceId: string;
    readonly label: string;
    readonly version: string;
  }) => Effect.Effect<void>;
  /** The instance has a sign-in flow open (starting, waiting or verifying). */
  readonly signInOpen: (instanceId: ProviderInstanceId) => Effect.Effect<boolean>;
}

export interface PersonalProviderUpdatesShape {
  /** Subscribes to provider snapshots and runtime events; parks until server activation. */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  /**
   * "Test" on the provider page: one message on the given (else the default)
   * model, with or without bots on it. The verdict arrives on `smokeCheck`.
   */
  readonly testRun: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly model?: string;
  }) => Effect.Effect<void, PersonalBotsError>;
  /** "Check again": refreshes the instance, then re-runs the test message for its version. */
  readonly recheck: (input: {
    readonly instanceId: ProviderInstanceId;
  }) => Effect.Effect<void, PersonalBotsError>;
  readonly handleProviders: (providers: ReadonlyArray<ServerProvider>) => Effect.Effect<void>;
  readonly handleRuntimeEvent: (event: PersonalSessionEvent) => Effect.Effect<void>;
  readonly restartStaleSessions: Effect.Effect<void>;
  /** One look at every provider: update the due ones, record why the rest wait. */
  readonly autoUpdatePass: Effect.Effect<void>;
  /** Resolves when every queued test message has finished. */
  readonly drainChecks: Effect.Effect<void>;
}

export class PersonalProviderUpdates extends Context.Service<
  PersonalProviderUpdates,
  PersonalProviderUpdatesShape
>()("t3/personal/providerUpdates/PersonalProviderUpdates") {}

interface SessionVersion {
  readonly instanceId: ProviderInstanceId;
  /** Null when the provider did not report a version when the session started. */
  readonly version: string | null;
}

interface CheckRequest {
  readonly provider: ServerProvider;
  readonly version: string;
  readonly models: ReadonlyArray<string>;
  readonly test: SmokeTest;
  readonly previous: PersistedSmokeCheck | null;
  /** The owner asked for this test: no alert, and it is not blamed on an update. */
  readonly manual?: boolean;
}

const versionOf = (providers: ReadonlyArray<ServerProvider>, instanceId: ProviderInstanceId) =>
  providers.find((provider) => provider.instanceId === instanceId)?.version ?? null;

/**
 * Every distinct model the instance's bots use, in sort order.
 *
 * The check used to try only the first bot's model, so a single bot pinned to
 * a withdrawn model reported the whole provider as broken while every other
 * bot on it worked. The question this check answers is "did the update break
 * this provider", and one model cannot answer it alone.
 */
const botModelsFor = (
  bots: ReadonlyArray<PersonalBot>,
  instanceId: ProviderInstanceId,
): ReadonlyArray<string> => [
  ...new Set(
    bots
      .filter((bot) => bot.modelSelection.instanceId === instanceId)
      .toSorted((left, right) => left.sortOrder - right.sortOrder)
      .map((bot) => bot.modelSelection.model),
  ),
];

const projectionOf = (persisted: PersistedSmokeCheck): ServerProviderSmokeCheck | null =>
  persisted.status === "baseline"
    ? null
    : {
        status: persisted.status,
        version: persisted.version,
        checkedAt: persisted.checkedAt,
        message: persisted.message,
        ...(persisted.status === "waiting_for_limit" && persisted.retryAt !== undefined
          ? { retryAt: persisted.retryAt }
          : {}),
        ...(persisted.model !== undefined ? { model: persisted.model } : {}),
        ...(persisted.durationMs !== undefined ? { durationMs: persisted.durationMs } : {}),
        ...(persisted.previousVersion !== undefined
          ? { previousVersion: persisted.previousVersion }
          : {}),
        ...(persisted.missingModels !== undefined && persisted.missingModels.length > 0
          ? { missingModels: persisted.missingModels }
          : {}),
        ...(persisted.manual === true ? { manual: true } : {}),
      };

const sameProjection = (
  current: ServerProviderSmokeCheck | undefined,
  wanted: ServerProviderSmokeCheck | null,
) =>
  current === undefined
    ? wanted === null
    : wanted !== null &&
      current.status === wanted.status &&
      current.version === wanted.version &&
      current.checkedAt === wanted.checkedAt &&
      current.message === wanted.message &&
      current.retryAt === wanted.retryAt &&
      current.model === wanted.model &&
      current.durationMs === wanted.durationMs &&
      current.previousVersion === wanted.previousVersion &&
      current.manual === wanted.manual &&
      (current.missingModels ?? []).join("|") === (wanted.missingModels ?? []).join("|");

const failureDetail = (cause: Cause.Cause<{ readonly detail: string }>): string => {
  const failure = Cause.squash(cause);
  const raw =
    typeof failure === "object" &&
    failure !== null &&
    "detail" in failure &&
    typeof failure.detail === "string"
      ? failure.detail
      : failure instanceof Error
        ? failure.message
        : "";
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "The test message failed.";
  return trimmed.length <= MESSAGE_MAX_LENGTH ? trimmed : trimmed.slice(0, MESSAGE_MAX_LENGTH);
};

const providerUpdateFailureReason = (cause: Cause.Cause<unknown>): string => {
  const failure = Cause.squash(cause);
  const reason =
    typeof failure === "object" &&
    failure !== null &&
    "reason" in failure &&
    typeof failure.reason === "string"
      ? failure.reason
      : failure instanceof Error
        ? failure.message
        : "";
  const trimmed = reason.trim();
  if (trimmed.length === 0) return "The update command failed.";
  return trimmed.length <= MESSAGE_MAX_LENGTH ? trimmed : trimmed.slice(0, MESSAGE_MAX_LENGTH);
};

/**
 * The version that last worked before `version`: the previous record's version
 * when that one passed (or was the first sight of it), else what that record
 * already knew. Null when nobody knows.
 */
const previousWorkingVersion = (
  previous: PersistedSmokeCheck | null,
  version: string,
): string | undefined => {
  if (previous === null) return undefined;
  if (previous.version === version) return previous.previousVersion;
  return previous.status === "passed" || previous.status === "baseline"
    ? previous.version
    : previous.previousVersion;
};

export const makeWith = (
  deps: PersonalProviderUpdatesDeps,
): Effect.Effect<PersonalProviderUpdatesShape, never, Scope.Scope> =>
  Effect.gen(function* () {
    // In memory on purpose: provider sessions do not survive a server restart.
    const sessionVersions = new Map<ThreadId, SessionVersion>();
    const checking = new Set<ProviderInstanceId>();
    // One retry timer per provider waiting on a usage limit. In memory on
    // purpose: the persisted `retryAt` re-arms it after a server restart.
    const retryTimers = new Map<
      ProviderInstanceId,
      { readonly dueAtMs: number; readonly fiber: Fiber.Fiber<void> }
    >();
    const scope = yield* Effect.scope;
    const restartLock = yield* Semaphore.make(1);
    // One smoke check at a time, whether it came from the queue or from the
    // auto-updater, so two test turns cannot race on the same verdict.
    const checkLock = yield* Semaphore.make(1);
    const autoUpdateLock = yield* Semaphore.make(1);
    const autoUpdating = new Set<ProviderInstanceId>();

    const logFailure =
      (message: string, fields: Record<string, unknown> = {}) =>
      (cause: Cause.Cause<unknown>) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning(message, { ...fields, cause: Cause.pretty(cause) });

    /**
     * A sign-in is open on this instance or on another account of the same
     * provider. Accounts of one provider share its runtime (Antigravity keeps a
     * single managed runtime for every account), so replacing or restarting it
     * for one account cuts off a sign-in on another.
     */
    const signInOpenOn = (
      providers: ReadonlyArray<ServerProvider>,
      instanceId: ProviderInstanceId,
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const driver = providers.find((candidate) => candidate.instanceId === instanceId)?.driver;
        const related = providers.filter(
          (candidate) =>
            candidate.instanceId === instanceId ||
            (driver !== undefined && candidate.driver === driver),
        );
        const ids =
          related.length > 0 ? related.map((candidate) => candidate.instanceId) : [instanceId];
        for (const id of ids) {
          if (yield* deps.signInOpen(id)) return true;
        }
        return false;
      });

    const restartPass = Effect.gen(function* () {
      if (sessionVersions.size === 0) return;
      const providers = yield* deps.getProviders;
      const stale = Array.from(sessionVersions).filter(([, record]) => {
        const current = versionOf(providers, record.instanceId);
        return current !== null && current !== record.version;
      });
      if (stale.length === 0) return;
      const sessions = yield* deps.listSessions;
      for (const [threadId, record] of stale) {
        // A sign-in on this provider wins: the restart waits for the next sweep.
        if (yield* signInOpenOn(providers, record.instanceId)) continue;
        const live = sessions.find((session) => session.threadId === threadId);
        if (live === undefined) {
          // Already gone: its next start picks up the new binary.
          sessionVersions.delete(threadId);
          continue;
        }
        const shell = yield* Effect.exit(deps.threadShell(threadId));
        if (Exit.isFailure(shell)) continue;
        if (!isIdleForRestart(live, Option.getOrUndefined(shell.value))) continue;
        const stopped = yield* Effect.exit(deps.stopSession(threadId));
        if (Exit.isFailure(stopped)) {
          yield* Effect.logWarning("personal bot session restart failed", {
            threadId,
            cause: Cause.pretty(stopped.cause),
          });
          continue;
        }
        sessionVersions.delete(threadId);
        yield* Effect.logInfo(
          "personal bot session stopped at idle for a new provider version; its next turn resumes on it",
          {
            threadId,
            instanceId: record.instanceId,
            from: record.version ?? "not reported",
            to: versionOf(providers, record.instanceId),
          },
        );
      }
    });
    const restartStaleSessions = restartLock
      .withPermits(1)(restartPass)
      .pipe(Effect.catchCause(logFailure("personal provider restart pass failed")));

    const handleRuntimeEvent = (event: PersonalSessionEvent) =>
      Effect.gen(function* () {
        switch (event._tag) {
          case "SessionExited":
            sessionVersions.delete(event.threadId);
            return;
          case "TurnSettled":
            yield* restartStaleSessions;
            // A due update was waiting for this turn to end.
            yield* Effect.forkIn(scope)(autoUpdatePass);
            return;
          case "SessionStarted":
            break;
        }
        if (!(yield* deps.isPersonalThread(event.threadId))) return;
        const instanceId =
          event.instanceId ??
          (yield* deps.listSessions).find((session) => session.threadId === event.threadId)
            ?.providerInstanceId;
        if (instanceId === undefined) return;
        const version = versionOf(yield* deps.getProviders, instanceId);
        sessionVersions.set(event.threadId, { instanceId, version });
      }).pipe(
        Effect.catchCause(
          logFailure("personal provider runtime event failed", { type: event._tag }),
        ),
      );

    const readPersisted = (instanceId: ProviderInstanceId) =>
      deps.getMeta(smokeCheckMetaKey(instanceId)).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeed(null),
            onSome: (raw) => decodePersisted(raw).pipe(Effect.orElseSucceed(() => null)),
          }),
        ),
        Effect.orElseSucceed(() => null),
      );
    const writePersisted = (instanceId: ProviderInstanceId, value: PersistedSmokeCheck) =>
      deps
        .setMeta(smokeCheckMetaKey(instanceId), encodePersisted(value))
        .pipe(
          Effect.catchCause(
            logFailure("personal provider check could not be saved", { instanceId }),
          ),
        );

    /** Puts back what the row showed before a test that did not count. */
    const deferForSignIn = (request: CheckRequest) =>
      Effect.gen(function* () {
        const previous = request.previous;
        yield* deps.setSmokeCheck(
          request.provider.instanceId,
          previous !== null && previous.version === request.version ? projectionOf(previous) : null,
        );
        yield* Effect.logInfo("personal provider test message waits for a sign-in", {
          instanceId: request.provider.instanceId,
          version: request.version,
        });
        return SIGN_IN_DEFERRED;
      });

    const runCheckNow = (
      request: CheckRequest,
    ): Effect.Effect<PersistedSmokeCheck | null | typeof SIGN_IN_DEFERRED> =>
      Effect.gen(function* () {
        const { provider, version } = request;
        const instanceId = provider.instanceId;
        // Queued before a sign-in opened: the runtime is not there to test.
        if (yield* signInOpenOn(yield* deps.getProviders, instanceId)) {
          return yield* deferForSignIn(request);
        }
        yield* deps.setSmokeCheck(instanceId, {
          status: "checking",
          version,
          checkedAt: null,
          message: null,
        });
        yield* Effect.logInfo("personal provider test message started", { instanceId, version });
        // Stops at the first model that answers: one working model proves the
        // provider survived the update. Every model is tried only when things
        // are already failing, which is when the extra turns are worth it.
        const failures: Array<SmokeLimitFailure> = [];
        let passed = false;
        let answeredBy: string | undefined;
        let answeredInMs: number | undefined;
        const attempt = (model: string) =>
          Effect.gen(function* () {
            const startedMs = yield* Clock.currentTimeMillis;
            const outcome = yield* Effect.exit(request.test(model));
            const endedMs = yield* Clock.currentTimeMillis;
            if (Exit.isSuccess(outcome)) {
              passed = true;
              answeredBy = model;
              answeredInMs = Math.max(0, Math.round(endedMs - startedMs));
              return;
            }
            failures.push({ model, detail: failureDetail(outcome.cause) });
          });
        for (const model of request.models) {
          yield* attempt(model);
          if (passed) break;
        }
        // A model the provider no longer lists: a failure on it says nothing
        // about the provider. Try the provider's own default model; when that
        // answers the provider is fine and only the bots need a new model.
        const listed = (model: string) =>
          provider.models.length === 0 ||
          provider.models.some(
            (candidate) => candidate.slug === model || (candidate.aliases ?? []).includes(model),
          );
        const unlisted = failures.filter((failure) => !listed(failure.model));
        const missingModels = [...new Set(unlisted.map((failure) => failure.model))];
        if (!passed && failures.length > 0 && unlisted.length === failures.length) {
          const fallback =
            provider.models.find((candidate) => candidate.isDefault === true) ?? provider.models[0];
          if (fallback !== undefined && !failures.some((f) => f.model === fallback.slug)) {
            yield* attempt(fallback.slug);
          }
        }
        const lastFailure = failures.at(-1) ?? null;
        // A sign-in that opened during the test stops the runtime and refuses
        // new turns, so the failure says nothing about the update.
        if (!passed && (yield* signInOpenOn(yield* deps.getProviders, instanceId))) {
          return yield* deferForSignIn(request);
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
        // The newest usage readings: the snapshot the test was queued with can
        // predate the reading that shows the limit spent.
        const readings =
          (yield* deps.getProviders).find((candidate) => candidate.instanceId === instanceId) ??
          provider;
        // Out of usage is not a broken update: wait for the reset instead. The
        // error may say so itself, or the provider's own usage readings do.
        const spent = (failure: SmokeLimitFailure) => spentByReadings(readings, failure, nowMs);
        const limited =
          !passed &&
          failures.length > 0 &&
          failures.every((failure) => isUsageLimitFailure(failure.detail) || spent(failure));
        // Named, because "it failed" alone sends someone hunting an outage when
        // one bot simply points at a model that is gone.
        const message =
          lastFailure === null
            ? "No model could be tested."
            : `${lastFailure.model}: ${lastFailure.detail}${
                limited && spent(lastFailure) ? ` ${SPENT_BY_READINGS_NOTE}` : ""
              }`;
        const retryAtMs = limited
          ? smokeLimitRetryAtMs(
              smokeLimitResetMs({
                instanceId,
                provider: readings,
                failures,
                nowMs,
                failedAtMs: nowMs,
                allowPast: false,
              }),
              nowMs,
            )
          : null;
        const previousVersion = previousWorkingVersion(request.previous, version);
        // One alert per version: a re-check that fails again stays quiet, also
        // after a wait for a usage limit that followed the alert.
        const alreadyAlerted =
          request.previous?.version === version &&
          (request.previous.status === "failed" || request.previous.alerted === true);
        const accountAction =
          !passed && failures.length > 0 && failures.every((f) => needsAccountAction(f.detail));
        const alerts =
          !passed &&
          retryAtMs === null &&
          request.manual !== true &&
          !alreadyAlerted &&
          !accountAction;
        const common = {
          ...(alreadyAlerted || alerts ? { alerted: true } : {}),
          ...(request.manual === true ? { manual: true } : {}),
          ...(previousVersion !== undefined && request.manual !== true ? { previousVersion } : {}),
        };
        const next: PersistedSmokeCheck = passed
          ? {
              version,
              status: "passed",
              checkedAt,
              message: null,
              ...(answeredBy !== undefined ? { model: answeredBy } : {}),
              ...(answeredInMs !== undefined ? { durationMs: answeredInMs } : {}),
              ...(missingModels.length > 0 ? { missingModels } : {}),
              ...(request.manual === true ? { manual: true } : {}),
            }
          : retryAtMs !== null
            ? {
                version,
                status: "waiting_for_limit",
                checkedAt,
                message,
                retryAt: DateTime.formatIso(DateTime.makeUnsafe(retryAtMs)),
                ...(lastFailure !== null ? { model: lastFailure.model } : {}),
                ...common,
              }
            : {
                version,
                status: "failed",
                checkedAt,
                message,
                ...(lastFailure !== null ? { model: lastFailure.model } : {}),
                ...common,
              };
        yield* cancelRetry(instanceId);
        yield* writePersisted(instanceId, next);
        yield* deps.setSmokeCheck(instanceId, projectionOf(next));
        if (next.status === "passed") {
          yield* Effect.logInfo("personal provider test message passed", { instanceId, version });
          return next;
        }
        if (retryAtMs !== null) {
          // No alert and no "broke": the test runs again after the reset.
          yield* Effect.logInfo("personal provider test message waits for the usage limit", {
            instanceId,
            version,
            retryAt: next.retryAt,
            message: next.message,
          });
          yield* armRetry(instanceId, smokeLimitDueAtMs(retryAtMs), nowMs);
          return next;
        }
        yield* Effect.logWarning("personal provider test message failed", {
          instanceId,
          version,
          message: next.message,
        });
        if (alerts) {
          yield* deps.notifyBroken({ instanceId, label: providerProductName(provider), version });
        }
        return next;
      }).pipe(
        Effect.ensuring(Effect.sync(() => checking.delete(request.provider.instanceId))),
        Effect.catchCause((cause) =>
          logFailure("personal provider test message crashed", {
            instanceId: request.provider.instanceId,
          })(cause).pipe(Effect.as(null)),
        ),
      );
    // One check at a time, across providers: each spawns a CLI and a model turn.
    const worker = yield* makeDrainableWorker((request: CheckRequest) =>
      runCheckNow(request).pipe(Effect.asVoid),
    );

    const cancelRetry = (instanceId: ProviderInstanceId) =>
      Effect.gen(function* () {
        const existing = retryTimers.get(instanceId);
        if (existing === undefined) return;
        retryTimers.delete(instanceId);
        yield* Fiber.interrupt(existing.fiber);
      });

    /** Looks at one provider again, as if its snapshot had just changed. */
    const reconsider = (instanceId: ProviderInstanceId) =>
      Effect.gen(function* () {
        const provider = (yield* deps.getProviders).find(
          (candidate) => candidate.instanceId === instanceId,
        );
        if (provider === undefined) return;
        yield* considerSmoke(provider, yield* deps.listBots, false);
      });

    /** Runs the test again at `dueAtMs`; a timer for the same time is left alone. */
    const armRetry = (instanceId: ProviderInstanceId, dueAtMs: number, nowMs: number) =>
      Effect.gen(function* () {
        if (retryTimers.get(instanceId)?.dueAtMs === dueAtMs) return;
        yield* cancelRetry(instanceId);
        // The fiber waits for the registration below, so a delay of zero cannot
        // fire (and delete its entry) before the entry exists.
        const armed = yield* Deferred.make<void>();
        const fiber = yield* Deferred.await(armed).pipe(
          Effect.andThen(Effect.sleep(Duration.millis(Math.max(0, dueAtMs - nowMs)))),
          Effect.andThen(Effect.sync(() => void retryTimers.delete(instanceId))),
          Effect.andThen(reconsider(instanceId)),
          Effect.catchCause(
            logFailure("personal provider usage-limit retry failed", { instanceId }),
          ),
          Effect.forkIn(scope),
        );
        retryTimers.set(instanceId, { dueAtMs, fiber });
        yield* Deferred.succeed(armed, undefined);
      });

    /**
     * The stored verdict, with a "failed" one whose message is a usage limit read
     * as waiting (it was written before waiting existed; Harout's "Update broke
     * Codex" with "try again at Oct 16th, 2026 12:47 AM" was one). The change is
     * saved, so the retry time stays put instead of moving on every read.
     */
    const readVerdict = (provider: ServerProvider, nowMs: number) =>
      Effect.gen(function* () {
        const stored = yield* readPersisted(provider.instanceId);
        if (stored === null || stored.status !== "failed" || stored.message === null) {
          return stored;
        }
        const separator = stored.message.indexOf(": ");
        const storedModel =
          stored.model ?? (separator > 0 ? stored.message.slice(0, separator) : "");
        const spent =
          storedModel.length > 0 &&
          spentByReadings(provider, { model: storedModel, detail: stored.message }, nowMs);
        if (!isUsageLimitFailure(stored.message) && !spent) return stored;
        const checkedMs = stored.checkedAt === null ? Number.NaN : Date.parse(stored.checkedAt);
        const resetMs = smokeLimitResetMs({
          instanceId: provider.instanceId,
          provider,
          failures: [{ model: storedModel, detail: stored.message }],
          nowMs,
          failedAtMs: Number.isFinite(checkedMs) ? checkedMs : nowMs,
          allowPast: true,
        });
        const converted: PersistedSmokeCheck = {
          ...stored,
          ...(spent ? { message: `${stored.message} ${SPENT_BY_READINGS_NOTE}` } : {}),
          // Its "Update broke" push already went out when it was stored.
          ...(stored.manual !== true ? { alerted: true } : {}),
          status: "waiting_for_limit",
          retryAt: DateTime.formatIso(DateTime.makeUnsafe(smokeLimitRetryAtMs(resetMs, nowMs))),
        };
        yield* writePersisted(provider.instanceId, converted);
        yield* Effect.logInfo("personal provider test message failure was a usage limit", {
          instanceId: provider.instanceId,
          version: converted.version,
          retryAt: converted.retryAt,
        });
        return converted;
      });

    const considerSmoke = (
      provider: ServerProvider,
      bots: ReadonlyArray<PersonalBot>,
      force: boolean,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const instanceId = provider.instanceId;
        if (checking.has(instanceId)) return;
        const version = provider.version;
        if (version === null || !provider.installed || !provider.enabled) {
          // Nothing testable; a verdict about another version must not linger.
          yield* cancelRetry(instanceId);
          if (provider.smokeCheck !== undefined) yield* deps.setSmokeCheck(instanceId, null);
          return;
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const persisted = yield* readVerdict(provider, nowMs);
        if (!force) {
          if (persisted === null) {
            yield* writePersisted(instanceId, {
              version,
              status: "baseline",
              checkedAt: null,
              message: null,
            });
            return;
          }
          if (persisted.version === version) {
            const wanted = projectionOf(persisted);
            if (!sameProjection(provider.smokeCheck, wanted)) {
              yield* deps.setSmokeCheck(instanceId, wanted);
            }
            if (persisted.status !== "waiting_for_limit") return;
            // Waiting for a usage limit: the test runs once its time has come,
            // here or from the timer armed for it.
            const retryMs = Date.parse(persisted.retryAt ?? "");
            const dueAtMs = Number.isFinite(retryMs) ? smokeLimitDueAtMs(retryMs) : nowMs;
            if (dueAtMs > nowMs) {
              yield* armRetry(instanceId, dueAtMs, nowMs);
              return;
            }
          }
          // Signed out is not a broken update; the check runs once the account
          // is back. A sign-in in progress wins too.
          if (provider.auth.status === "unauthenticated") return;
          if (yield* signInOpenOn(yield* deps.getProviders, instanceId)) return;
        }
        const models = botModelsFor(bots, instanceId);
        if (models.length === 0) return;
        const test = yield* deps.smokeTestFor(instanceId);
        if (Option.isNone(test)) return;
        checking.add(instanceId);
        yield* worker.enqueue({ provider, version, models, test: test.value, previous: persisted });
      });

    const readAutoUpdate = (instanceId: ProviderInstanceId) =>
      deps.getMeta(autoUpdateMetaKey(instanceId)).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeed(null),
            onSome: (raw) => decodePersistedAutoUpdate(raw).pipe(Effect.orElseSucceed(() => null)),
          }),
        ),
        Effect.orElseSucceed(() => null),
      );
    const writeAutoUpdate = (instanceId: ProviderInstanceId, value: PersistedAutoUpdate) =>
      deps
        .setMeta(autoUpdateMetaKey(instanceId), encodePersistedAutoUpdate(value))
        .pipe(
          Effect.catchCause(
            logFailure("personal provider auto-update record could not be saved", { instanceId }),
          ),
        );

    const sameAutoUpdate = (
      left: ServerProviderAutoUpdate | undefined,
      right: ServerProviderAutoUpdate | undefined,
    ) =>
      left === undefined || right === undefined
        ? left === right
        : left.status === right.status &&
          left.message === right.message &&
          left.fromVersion === right.fromVersion &&
          left.toVersion === right.toVersion &&
          left.finishedAt === right.finishedAt &&
          left.nextAttemptAt === right.nextAttemptAt;

    const projectAutoUpdate = (
      provider: ServerProvider,
      blockReason: string | null,
      record: PersistedAutoUpdate | null,
      retryAtMs: number | null,
    ) =>
      Effect.gen(function* () {
        const next = autoUpdateProjection({ provider, record, blockReason, retryAtMs });
        if (sameAutoUpdate(provider.autoUpdate, next)) return;
        yield* deps.setAutoUpdate(provider.instanceId, next ?? null);
      });

    /**
     * Shown, not stored: the record keeps its state until the test can run.
     * Set directly, since the usual projection hides a signed-out or failing provider.
     */
    const projectWaiting = (
      provider: ServerProvider,
      record: PersistedAutoUpdate,
      message: string,
    ) =>
      Effect.gen(function* () {
        const next: ServerProviderAutoUpdate = {
          status: "updating",
          message,
          fromVersion: record.fromVersion,
          toVersion: record.toVersion,
          finishedAt: null,
          nextAttemptAt: null,
        };
        if (sameAutoUpdate(provider.autoUpdate, next)) return;
        yield* deps.setAutoUpdate(provider.instanceId, next);
      });
    const projectWaitingForSignIn = (
      provider: ServerProvider,
      record: PersistedAutoUpdate,
      waitsFor = "until the account is signed in",
    ) =>
      projectWaiting(
        provider,
        record,
        `Updated to ${record.toVersion}. Its test waits ${waitsFor}.`,
      );
    /**
     * The test message crashed before it could start: keep the installed
     * update and try the test again on a later check. A test that could not
     * run says nothing about the new version.
     */
    const projectWaitingForTest = (provider: ServerProvider, record: PersistedAutoUpdate) =>
      projectWaiting(
        provider,
        record,
        `Updated to ${record.toVersion}. Its test could not run yet. It tries again on the next check.`,
      );
    const ACCOUNT_WAIT =
      "for Google to accept the account (see the test result). It tries again every 30 minutes";

    const completeAutoUpdate = (provider: ServerProvider, record: PersistedAutoUpdate) =>
      Effect.gen(function* () {
        const finishedAt = DateTime.formatIso(yield* DateTime.now);
        const finished: PersistedAutoUpdate = { ...record, finishedAt };
        yield* writeAutoUpdate(provider.instanceId, finished);
        yield* projectAutoUpdate(
          provider,
          autoUpdateBlockReason(provider),
          finished,
          autoUpdateRetryAtMs(finished),
        );
        yield* Effect.logInfo("personal provider auto-update finished", {
          instanceId: provider.instanceId,
          status: finished.status,
          from: finished.fromVersion,
          to: finished.toVersion,
        });
      });

    /**
     * The update itself is safe; the restart afterwards is not, so it waits
     * for the reply to finish.
     */
    const hasRunningTurn = (instanceId: ProviderInstanceId) =>
      Effect.gen(function* () {
        const sessions = (yield* deps.listSessions).filter(
          (session) => session.providerInstanceId === instanceId,
        );
        for (const session of sessions) {
          if (session.status === "running" || session.activeTurnId !== undefined) {
            return true;
          }
          // A failed or stopped session is not a running turn; waiting on it
          // would block this provider's updates forever.
          if (session.status !== "ready") continue;
          const shell = yield* Effect.exit(deps.threadShell(session.threadId));
          if (Exit.isFailure(shell)) return true;
          const thread = Option.getOrUndefined(shell.value);
          if (thread === undefined) continue;
          if (thread.hasPendingApprovals || thread.hasPendingUserInput) return true;
          if (thread.latestTurn?.state === "running") return true;
          if (thread.session?.status === "running" || thread.session?.status === "starting") {
            return true;
          }
        }
        return false;
      });

    /**
     * The runner only allows a "Go back" to a version it has seen working, so
     * the version we are about to update from must be on record first. A
     * baseline is not tested; it only names the version the bots are on.
     */
    const ensureSmokeBaseline = (provider: ServerProvider) =>
      Effect.gen(function* () {
        const version = provider.version;
        if (version === null) return;
        const current = yield* readPersisted(provider.instanceId);
        if (current !== null && current.version === version) {
          return;
        }
        yield* writePersisted(provider.instanceId, {
          version,
          status: "baseline",
          checkedAt: null,
          message: null,
        });
      });

    /**
     * Who the after-update test runs as: this instance with its bots' models,
     * else another account of the same provider that bots use and that now
     * reports the same version (one shared runtime, as Antigravity's accounts
     * have, so this update reached its bots too). Null when no bot uses the
     * runtime at all. The provider's default model is never used: a
     * just-added account no bot uses yet was tested on it before it was
     * signed in, and rolled back for that. "held" when the accounts bots use
     * are signed out: the test waits for one of them. Accounts that are off
     * are skipped, since no bot of theirs can run.
     */
    const testTargetFor = (provider: ServerProvider, bots: ReadonlyArray<PersonalBot>) =>
      Effect.gen(function* () {
        const own = botModelsFor(bots, provider.instanceId);
        if (own.length > 0) return { target: provider, models: own };
        let held = false;
        for (const sibling of yield* deps.getProviders) {
          if (sibling.instanceId === provider.instanceId) continue;
          if (sibling.driver !== provider.driver || sibling.version !== provider.version) continue;
          const models = botModelsFor(bots, sibling.instanceId);
          if (models.length === 0 || !sibling.enabled || !sibling.installed) continue;
          if (sibling.auth.status === "unauthenticated") {
            held = true;
            continue;
          }
          return { target: sibling, models };
        }
        return held ? ("held" as const) : null;
      });

    /**
     * The smoke result for the version just installed. `null` means a test
     * existed but could not start, so the update stays and a later check tries
     * again; `NO_SMOKE_TEST` means the provider has no test message at all, so
     * the update finishes without a test; `UNTESTED` means no bot uses the
     * runtime, so there is nothing a broken update could break and the update
     * stays; `SIGN_IN_DEFERRED` means a sign-in is open, so the test waits for
     * it.
     */
    const autoUpdateCheck = (
      provider: ServerProvider,
      bots: ReadonlyArray<PersonalBot>,
    ): Effect.Effect<
      | PersistedSmokeCheck
      | null
      | typeof NO_SMOKE_TEST
      | typeof UNTESTED
      | typeof SIGN_IN_DEFERRED
      | typeof WAITS_FOR_SIGN_IN
      | typeof WAITS_FOR_ACCOUNT
    > =>
      Effect.gen(function* () {
        const version = provider.version;
        if (version === null) return null;
        if (yield* signInOpenOn(yield* deps.getProviders, provider.instanceId)) {
          return SIGN_IN_DEFERRED;
        }
        const chosen = yield* testTargetFor(provider, bots);
        if (chosen === null) return UNTESTED;
        // A signed-out account's test can only fail with "sign in": it waits instead.
        if (chosen === "held" || chosen.target.auth.status === "unauthenticated") {
          return WAITS_FOR_SIGN_IN;
        }
        const { target, models } = chosen;
        const instanceId = target.instanceId;
        // A snapshot change may already have queued the same test; wait for
        // whatever is running and reuse its verdict.
        yield* worker.drain;
        const existing = yield* checkLock.withPermits(1)(
          Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis;
            return yield* readVerdict(target, nowMs);
          }),
        );
        const forAccount = <A>(verdict: A) =>
          isAccountFailure(verdict) ? WAITS_FOR_ACCOUNT : verdict;
        // The owner fixes the account outside the app (a plan, a verify page), so try again later.
        const accountRetestDue =
          isAccountFailure(existing) &&
          !(
            (yield* Clock.currentTimeMillis) - Date.parse(existing?.checkedAt ?? "") <
            ACCOUNT_RETEST_MS
          );
        if (
          existing !== null &&
          existing.version === version &&
          existing.status !== "baseline" &&
          !accountRetestDue
        ) {
          return forAccount(existing);
        }
        const test = yield* deps.smokeTestFor(instanceId);
        if (Option.isNone(test)) return NO_SMOKE_TEST;
        checking.add(instanceId);
        return forAccount(
          yield* runCheckNow({
            provider: target,
            version,
            models,
            test: test.value,
            previous: existing,
          }).pipe(Effect.ensuring(Effect.sync(() => checking.delete(instanceId)))),
        );
      });

    const rollbackWaitsForSignIn = (instanceId: ProviderInstanceId, record: PersistedAutoUpdate) =>
      Effect.gen(function* () {
        if (!(yield* signInOpenOn(yield* deps.getProviders, instanceId))) return false;
        yield* Effect.logInfo("personal provider auto-update rollback waits for a sign-in", {
          instanceId,
          from: record.toVersion,
          to: record.fromVersion,
        });
        return true;
      });

    /**
     * Going back moved every account that shares this runtime back too. Each
     * of them gets the same result, so none of them tries the same bad
     * release again tomorrow (only a newer release is tried).
     */
    const recordSharedRollback = (
      provider: ServerProvider,
      result: PersistedAutoUpdate,
      providers: ReadonlyArray<ServerProvider>,
    ) =>
      Effect.gen(function* () {
        for (const sibling of providers) {
          if (sibling.instanceId === provider.instanceId) continue;
          if (sibling.driver !== provider.driver || sibling.version !== provider.version) continue;
          if (autoUpdating.has(sibling.instanceId)) continue;
          const current = yield* readAutoUpdate(sibling.instanceId);
          if (current?.status === "updating") continue;
          yield* completeAutoUpdate(sibling, {
            ...result,
            message:
              `${result.message ?? ""} Its accounts share one runtime, so this one went back too.`.trim(),
          });
        }
      });

    const rollBackAutoUpdate = (
      provider: ServerProvider,
      record: PersistedAutoUpdate,
      reason: string,
      options: {
        readonly status?: "rolled_back" | "failed";
        readonly summary?: string;
      } = {},
    ) =>
      Effect.gen(function* () {
        const instanceId = provider.instanceId;
        const fromVersion = record.fromVersion;
        const failureSummary = options.summary ?? `${record.toVersion} failed the test: ${reason}`;
        // A sign-in that opened since the test wins: going back replaces the
        // runtime under it. Nothing is written, so the record stays "updating"
        // and a later pass (once the sign-in is over) finishes this update.
        if (yield* rollbackWaitsForSignIn(instanceId, record)) return;
        if (fromVersion === null) {
          yield* completeAutoUpdate(provider, {
            ...record,
            status: "failed",
            message: `Could not go back: the previous version is unknown. ${failureSummary}`,
          });
          return;
        }
        // The runner only accepts a rollback to a version its smoke check
        // names as previousVersion. Reconcile whatever the test left behind,
        // and write the verdict when the test could not run at all.
        const verdict = yield* checkLock.withPermits(1)(
          Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis;
            const current = yield* readVerdict(provider, nowMs);
            if (current?.version === record.toVersion) {
              if (current.status === "passed") return "passed" as const;
              if (current.status === "waiting_for_limit") return "waiting" as const;
              if (current.status === "failed" && current.previousVersion === fromVersion) {
                return "failed" as const;
              }
              if (current.status === "failed") {
                const patched: PersistedSmokeCheck = {
                  ...current,
                  previousVersion: fromVersion,
                };
                yield* writePersisted(instanceId, patched);
                yield* deps.setSmokeCheck(instanceId, projectionOf(patched));
                return "failed" as const;
              }
            }
            const synthetic: PersistedSmokeCheck = {
              version: record.toVersion,
              status: "failed",
              checkedAt: DateTime.formatIso(yield* DateTime.now),
              message: reason,
              previousVersion: fromVersion,
            };
            yield* writePersisted(instanceId, synthetic);
            yield* deps.setSmokeCheck(instanceId, projectionOf(synthetic));
            return "failed" as const;
          }),
        );
        if (verdict === "passed") {
          yield* completeAutoUpdate(provider, {
            ...record,
            status: "updated",
            message: "Updated automatically.",
          });
          return;
        }
        if (verdict === "waiting") {
          yield* completeAutoUpdate(provider, {
            ...record,
            status: "waiting_for_limit",
            message: `Updated to ${record.toVersion}. The test is waiting for the usage limit.`,
          });
          return;
        }

        // Checked again right before the runtime is replaced.
        if (yield* rollbackWaitsForSignIn(instanceId, record)) return;
        // If the process dies during the rollback, this record stops the same
        // bad release from being tried again tomorrow.
        const goingBack: PersistedAutoUpdate = {
          ...record,
          status: "rolled_back",
          message: `Going back to ${fromVersion}.`,
        };
        yield* writeAutoUpdate(instanceId, goingBack);
        yield* projectAutoUpdate(provider, null, goingBack, null);

        const outcome = yield* Effect.exit(
          deps.updateProvider({ provider, targetVersion: fromVersion, rollback: true }),
        );
        const afterProviders = Exit.isSuccess(outcome) ? outcome.value : yield* deps.getProviders;
        const after =
          afterProviders.find((candidate) => candidate.instanceId === instanceId) ?? provider;
        if (after.version === fromVersion) {
          // The bad version is gone. Clear its failed verdict so the working
          // version is not shown as "Update broke" and is not tested again.
          yield* writePersisted(instanceId, {
            version: fromVersion,
            status: "baseline",
            checkedAt: null,
            message: null,
          });
          yield* deps.setSmokeCheck(instanceId, null);
          const wentBack: PersistedAutoUpdate = {
            ...goingBack,
            status: options.status ?? "rolled_back",
            message: `${failureSummary} Went back to ${fromVersion}.`,
          };
          yield* completeAutoUpdate(after, wentBack);
          yield* recordSharedRollback(after, wentBack, afterProviders);
          return;
        }
        const rollbackReason = Exit.isFailure(outcome)
          ? providerUpdateFailureReason(outcome.cause)
          : `it still reports ${after.version ?? "no version"}`;
        yield* completeAutoUpdate(after, {
          ...record,
          status: "failed",
          message: `Could not go back to ${fromVersion}. ${failureSummary} (${rollbackReason})`,
        });
      });

    const runAutoUpdate = (
      provider: ServerProvider,
      bots: ReadonlyArray<PersonalBot>,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const instanceId = provider.instanceId;
        const fromVersion = provider.version;
        const targetVersion = provider.versionAdvisory?.latestVersion;
        if (fromVersion === null || targetVersion === null || targetVersion === undefined) return;
        const attemptedAt = DateTime.formatIso(yield* DateTime.now);
        const updating: PersistedAutoUpdate = {
          status: "updating",
          fromVersion,
          toVersion: targetVersion,
          message: `Updating to ${targetVersion}.`,
          attemptedAt,
          finishedAt: null,
        };
        // Written before the command runs: a crash still counts against the
        // daily clock, and the next boot can finish the smoke test.
        yield* writeAutoUpdate(instanceId, updating);
        yield* projectAutoUpdate(provider, null, updating, autoUpdateRetryAtMs(updating));

        const outcome = yield* Effect.exit(deps.updateProvider({ provider }));
        if (Exit.isFailure(outcome)) {
          yield* completeAutoUpdate(provider, {
            ...updating,
            status: "failed",
            message: providerUpdateFailureReason(outcome.cause),
          });
          return;
        }
        const refreshed =
          outcome.value.find((candidate) => candidate.instanceId === instanceId) ??
          (yield* deps.getProviders).find((candidate) => candidate.instanceId === instanceId) ??
          provider;
        if (refreshed.version !== targetVersion) {
          yield* rollBackUnrequestedVersion(refreshed, updating, bots);
          return;
        }

        const verdict = yield* autoUpdateCheck(refreshed, bots);
        // The record stays "updating": the next pass after the sign-in tests it.
        if (verdict === SIGN_IN_DEFERRED) return;
        if (verdict === WAITS_FOR_SIGN_IN) {
          yield* projectWaitingForSignIn(refreshed, updating);
          return;
        }
        if (verdict === WAITS_FOR_ACCOUNT) {
          yield* projectWaitingForSignIn(refreshed, updating, ACCOUNT_WAIT);
          return;
        }
        if (verdict === UNTESTED) {
          yield* completeAutoUpdate(refreshed, { ...updating, ...UNTESTED_RESULT });
          return;
        }
        if (verdict === NO_SMOKE_TEST) {
          yield* completeAutoUpdate(refreshed, { ...updating, ...NO_SMOKE_TEST_RESULT });
          return;
        }
        if (verdict?.status === "passed") {
          yield* completeAutoUpdate(refreshed, {
            ...updating,
            status: "updated",
            message: "Updated automatically.",
          });
          return;
        }
        if (verdict?.status === "waiting_for_limit") {
          yield* completeAutoUpdate(refreshed, {
            ...updating,
            status: "waiting_for_limit",
            message: `Updated to ${targetVersion}. The test is waiting for the usage limit.`,
          });
          return;
        }
        // A test that could not start did not fail: keep the update, leave the
        // record retryable and do not roll back or blacklist the version.
        if (verdict === null) {
          yield* projectWaitingForTest(refreshed, updating);
          return;
        }
        yield* rollBackAutoUpdate(
          refreshed,
          updating,
          verdict?.message ?? TEST_COULD_NOT_RUN_REASON,
        );
      });

    /**
     * The version that landed is not the one the update asked for. It has
     * never been tested, so test it and go back to the last known working
     * version; the failure stays visible with Try again.
     */
    const rollBackUnrequestedVersion = (
      provider: ServerProvider,
      record: PersistedAutoUpdate,
      bots: ReadonlyArray<PersonalBot>,
    ) =>
      Effect.gen(function* () {
        const delivered = provider.version;
        const verdict = yield* autoUpdateCheck(provider, bots);
        if (verdict === SIGN_IN_DEFERRED) return;
        if (verdict === WAITS_FOR_SIGN_IN) {
          yield* projectWaitingForSignIn(provider, record);
          return;
        }
        if (verdict === WAITS_FOR_ACCOUNT) {
          yield* projectWaitingForSignIn(provider, record, ACCOUNT_WAIT);
          return;
        }
        const testNote =
          verdict === null
            ? " The test could not run."
            : verdict === NO_SMOKE_TEST
              ? " Not tested: this provider has no test message."
              : verdict === UNTESTED
                ? " Not tested: no bot uses it."
                : verdict.status === "failed"
                  ? ` The test failed: ${verdict.message ?? "no detail"}`
                  : verdict.status === "passed"
                    ? " The test passed."
                    : " The test is waiting for the usage limit.";
        const summary = `Reports ${delivered ?? "no version"}, not ${record.toVersion}.${testNote}`;
        yield* rollBackAutoUpdate(provider, record, summary, {
          status: "failed",
          summary,
        });
      });

    const finishInterruptedUpdate = (
      provider: ServerProvider,
      record: PersistedAutoUpdate,
      bots: ReadonlyArray<PersonalBot>,
    ) =>
      Effect.gen(function* () {
        if (provider.version !== record.toVersion) {
          yield* rollBackUnrequestedVersion(provider, record, bots);
          return;
        }
        const verdict = yield* autoUpdateCheck(provider, bots);
        if (verdict === SIGN_IN_DEFERRED) return;
        if (verdict === WAITS_FOR_SIGN_IN) {
          yield* projectWaitingForSignIn(provider, record);
          return;
        }
        if (verdict === WAITS_FOR_ACCOUNT) {
          yield* projectWaitingForSignIn(provider, record, ACCOUNT_WAIT);
          return;
        }
        if (verdict === UNTESTED) {
          yield* completeAutoUpdate(provider, { ...record, ...UNTESTED_RESULT });
          return;
        }
        if (verdict === NO_SMOKE_TEST) {
          yield* completeAutoUpdate(provider, { ...record, ...NO_SMOKE_TEST_RESULT });
          return;
        }
        if (verdict?.status === "passed") {
          yield* completeAutoUpdate(provider, {
            ...record,
            status: "updated",
            message: "Updated automatically.",
          });
          return;
        }
        if (verdict?.status === "waiting_for_limit") {
          yield* completeAutoUpdate(provider, {
            ...record,
            status: "waiting_for_limit",
            message: `Updated to ${record.toVersion}. The test is waiting for the usage limit.`,
          });
          return;
        }
        // Same as runAutoUpdate: the test could not start, so leave the update
        // in place and test again later instead of undoing it untested.
        if (verdict === null) {
          yield* projectWaitingForTest(provider, record);
          return;
        }
        yield* rollBackAutoUpdate(provider, record, verdict?.message ?? TEST_COULD_NOT_RUN_REASON);
      });

    const considerAutoUpdate = (
      provider: ServerProvider,
      providers: ReadonlyArray<ServerProvider>,
      bots: ReadonlyArray<PersonalBot>,
      nowMs: number,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const instanceId = provider.instanceId;
        if (autoUpdating.has(instanceId)) return;
        const record = yield* readAutoUpdate(instanceId);
        const project = (blockReason: string | null) =>
          projectAutoUpdate(
            provider,
            blockReason,
            record,
            record === null ? null : autoUpdateRetryAtMs(record),
          );
        // A sign-in on this account or another of the same provider wins over
        // everything here, finishing or undoing an update included.
        if (yield* signInOpenOn(providers, instanceId)) {
          yield* project(SIGN_IN_OPEN_REASON);
          return;
        }
        // An update already installed is finished (tested, or undone) before
        // anything else, behind or not: a newer release must not leave a
        // version that failed its test in place. Going back needs no sign-in,
        // and "not checked since the server started" must not hold it up;
        // only a signed-out account waits, because its test cannot run.
        if (
          record?.status === "updating" &&
          provider.version !== null &&
          provider.version !== record.fromVersion &&
          provider.auth.status !== "unauthenticated"
        ) {
          yield* finishInterruptedUpdate(provider, record, bots);
          return;
        }
        // Signed out with an update installed: hold it as it is. Neither "did not
        // finish" nor a test that can only fail with "sign in" would be true.
        if (
          provider.auth.status === "unauthenticated" &&
          provider.version !== null &&
          ((record?.status === "updating" && provider.version !== record.fromVersion) ||
            (record?.status === "failed" && provider.version === record.toVersion))
        ) {
          yield* projectWaitingForSignIn(provider, record);
          return;
        }
        const blockReason = autoUpdateBlockReason(provider);
        if (blockReason !== null) {
          yield* project(blockReason);
          return;
        }
        const behind = provider.versionAdvisory?.status === "behind_latest";
        if (!behind) {
          // A crash after the command landed leaves "failed"; the version is
          // now the target, so finish with the smoke test.
          if (record?.status === "failed" && provider.version === record.toVersion) {
            yield* finishInterruptedUpdate(provider, record, bots);
            return;
          }
          if (record?.status === "updating") {
            const update = provider.updateState;
            if (update?.status === "queued" || update?.status === "running") {
              yield* projectAutoUpdate(provider, null, record, null);
              return;
            }
            yield* completeAutoUpdate(provider, {
              ...record,
              status: "failed",
              message: "The update did not finish. Retrying tomorrow.",
            });
            return;
          }
          yield* projectAutoUpdate(
            provider,
            null,
            record,
            record === null ? null : autoUpdateRetryAtMs(record),
          );
          return;
        }

        const latest = provider.versionAdvisory?.latestVersion ?? null;
        if (latest === null) {
          yield* projectAutoUpdate(provider, null, record, null);
          return;
        }
        // The same release already failed its test and went back. Retrying it
        // tomorrow would break every bot again; wait for a newer one. A
        // rollback recorded when the test could not run (older builds) is not
        // a failed test, so let it through for a real attempt.
        const rolledBackUntested =
          record?.status === "rolled_back" &&
          record.toVersion === latest &&
          (record.message ?? "").includes(TEST_COULD_NOT_RUN_REASON);
        if (
          record?.status === "rolled_back" &&
          record.toVersion === latest &&
          !rolledBackUntested
        ) {
          yield* projectAutoUpdate(provider, null, record, null);
          return;
        }
        if (record?.status === "updating") {
          const update = provider.updateState;
          if (update?.status !== "queued" && update?.status !== "running") {
            yield* completeAutoUpdate(provider, {
              ...record,
              status: "failed",
              message: "The update did not finish. Retrying tomorrow.",
            });
            return;
          }
        }
        if (record !== null) {
          const retryAtMs = autoUpdateRetryAtMs(record);
          if (retryAtMs !== null && retryAtMs > nowMs) {
            yield* projectAutoUpdate(provider, null, record, retryAtMs);
            return;
          }
        }
        const update = provider.updateState;
        if (update?.status === "queued" || update?.status === "running") {
          yield* projectAutoUpdate(provider, null, record, null);
          return;
        }
        if (checking.has(instanceId)) {
          yield* projectAutoUpdate(provider, null, record, null);
          return;
        }
        if (yield* hasRunningTurn(instanceId)) {
          yield* projectAutoUpdate(provider, null, record, null);
          return;
        }
        if (!canManageAutoUpdate(provider)) {
          yield* projectAutoUpdate(provider, autoUpdateBlockReason(provider), record, null);
          return;
        }
        // Checked again right before the install: the turn and session reads
        // above take time, and a sign-in that opened meanwhile still wins.
        if (yield* signInOpenOn(yield* deps.getProviders, instanceId)) {
          yield* project(SIGN_IN_OPEN_REASON);
          return;
        }
        yield* ensureSmokeBaseline(provider);
        autoUpdating.add(instanceId);
        yield* runAutoUpdate(provider, bots).pipe(
          Effect.ensuring(Effect.sync(() => autoUpdating.delete(instanceId))),
        );
      }).pipe(
        Effect.catchCause(
          logFailure("personal provider auto-update check failed", {
            instanceId: provider.instanceId,
          }),
        ),
      );

    const autoUpdatePass: Effect.Effect<void> = autoUpdateLock.withPermits(1)(
      Effect.gen(function* () {
        const bots = yield* deps.listBots;
        const nowMs = yield* Clock.currentTimeMillis;
        for (const { instanceId } of yield* deps.getProviders) {
          // Read again for each one: an update on one account of a shared
          // runtime changes the version of its other accounts mid-pass.
          const providers = yield* deps.getProviders;
          const provider = providers.find((candidate) => candidate.instanceId === instanceId);
          if (provider === undefined) continue;
          yield* considerAutoUpdate(provider, providers, bots, nowMs);
        }
      }).pipe(Effect.catchCause(logFailure("personal provider auto-update pass failed"))),
    );

    const handleProviders = (providers: ReadonlyArray<ServerProvider>) =>
      Effect.gen(function* () {
        yield* restartStaleSessions;
        const bots = yield* deps.listBots;
        const used = new Set<string>(bots.map((bot) => bot.modelSelection.instanceId));
        for (const provider of providers) {
          if (used.has(provider.instanceId)) yield* considerSmoke(provider, bots, false);
        }
        // A manual Check or a fresh advisory can make an update due; take the
        // look now instead of waiting for the next sweep.
        if (
          providers.some(
            (provider) =>
              provider.versionAdvisory?.status === "behind_latest" &&
              autoUpdateBlockReason(provider) === null,
          )
        ) {
          yield* Effect.forkIn(scope)(autoUpdatePass);
        }
      }).pipe(Effect.catchCause(logFailure("personal provider snapshot handling failed")));

    const recheck: PersonalProviderUpdatesShape["recheck"] = (input) =>
      Effect.gen(function* () {
        const providers = yield* deps.refreshInstance(input.instanceId);
        const provider = providers.find((candidate) => candidate.instanceId === input.instanceId);
        if (provider === undefined) {
          return yield* new PersonalBotsError({
            message: "That provider is not set up on this computer.",
          });
        }
        const bots = yield* deps.listBots.pipe(
          Effect.mapError(
            (cause) => new PersonalBotsError({ message: "Couldn't read your bots.", cause }),
          ),
        );
        yield* restartStaleSessions;
        yield* considerSmoke(provider, bots, true);
      });

    const testRun: PersonalProviderUpdatesShape["testRun"] = (input) =>
      Effect.gen(function* () {
        const provider = (yield* deps.getProviders).find(
          (candidate) => candidate.instanceId === input.instanceId,
        );
        const refuse = (message: string) => new PersonalBotsError({ message });
        if (provider === undefined) {
          return yield* refuse("That provider is not set up on this computer.");
        }
        if (!provider.installed || provider.version === null) {
          return yield* refuse("Install it before testing it.");
        }
        if (!provider.enabled) return yield* refuse("Turn it on before testing it.");
        if (checking.has(provider.instanceId)) return;
        if (yield* signInOpenOn(yield* deps.getProviders, provider.instanceId)) {
          return yield* refuse("A sign-in is in progress. Test it when the sign-in is done.");
        }
        const test = yield* deps.smokeTestFor(provider.instanceId);
        if (Option.isNone(test)) return yield* refuse("This provider has no test message.");
        const model =
          input.model ??
          (provider.models.find((candidate) => candidate.isDefault === true) ?? provider.models[0])
            ?.slug;
        if (model === undefined) return yield* refuse("There is no model to test with.");
        if (
          model.trimStart().startsWith("-") ||
          !provider.models.some(
            (candidate) => candidate.slug === model || candidate.aliases?.includes(model),
          )
        )
          return yield* refuse("Choose a model listed by this provider.");
        const nowMs = yield* Clock.currentTimeMillis;
        const previous = yield* readVerdict(provider, nowMs);
        yield* cancelRetry(provider.instanceId);
        checking.add(provider.instanceId);
        yield* worker.enqueue({
          provider,
          version: provider.version,
          models: [model],
          test: test.value,
          previous,
          manual: true,
        });
      });

    const start: PersonalProviderUpdatesShape["start"] = () =>
      Effect.gen(function* () {
        yield* forkParked(Stream.runForEach(deps.runtimeEvents, handleRuntimeEvent));
        yield* forkParked(
          Effect.gen(function* () {
            yield* handleProviders(yield* deps.getProviders);
            yield* Stream.runForEach(deps.providerChanges, handleProviders);
          }),
        );
        yield* forkParked(
          restartStaleSessions.pipe(
            withStallJob("job:provider-update-restart-sweep"),
            Effect.repeat(Schedule.spaced(RESTART_SWEEP_INTERVAL)),
            Effect.asVoid,
          ),
        );
        yield* forkParked(
          autoUpdatePass.pipe(
            withStallJob("job:provider-auto-update"),
            Effect.repeat(Schedule.spaced(AUTO_UPDATE_SWEEP_INTERVAL)),
            Effect.asVoid,
          ),
        );
      });

    return {
      start,
      recheck,
      testRun,
      handleProviders,
      handleRuntimeEvent,
      restartStaleSessions,
      autoUpdatePass,
      drainChecks: worker.drain,
    } satisfies PersonalProviderUpdatesShape;
  });

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const providers = yield* PersonalProviders;
  const engine = yield* PersonalEngine;
  const bots = yield* PersonalBotRepository.PersonalBotRepository;
  const push = yield* PersonalPushService.PersonalPushService;
  const maintenance = yield* ProviderMaintenanceRunner;
  return yield* makeWith({
    getProviders: providers.listProviders().pipe(Effect.orElseSucceed(() => [])),
    providerChanges: providers.streamChanges,
    refreshInstance: (instanceId) =>
      providers.refreshInstance(instanceId).pipe(Effect.orElseSucceed(() => [])),
    setSmokeCheck: (instanceId, state) =>
      providers.setSmokeCheck(instanceId, state).pipe(Effect.orElseSucceed(() => undefined)),
    updateProvider: (input) =>
      maintenance
        .updateProvider({
          provider: input.provider.driver,
          instanceId: input.provider.instanceId,
          ...(input.targetVersion === undefined ? {} : { targetVersion: input.targetVersion }),
          ...(input.rollback === true ? { rollback: true } : {}),
        })
        .pipe(
          Effect.map((payload) => payload.providers),
          Effect.mapError((error) => ({ _tag: "ProviderUpdateError", reason: error.reason })),
        ),
    setAutoUpdate: (instanceId, state) =>
      providers.setAutoUpdate(instanceId, state).pipe(Effect.orElseSucceed(() => undefined)),
    runtimeEvents: providers.sessionEvents,
    listSessions: providers.listSessions().pipe(Effect.orElseSucceed(() => [])),
    stopSession: (threadId) => providers.stopSession({ threadId }),
    threadShell: (threadId) => engine.getThread(threadId),
    isPersonalThread: (threadId) =>
      bots.getThreadLink({ threadId }).pipe(Effect.map(Option.isSome)),
    listBots: bots.listBots(),
    getMeta: (key) => bots.getMeta({ key }),
    setMeta: (key, value) => bots.setMeta({ key, value }),
    smokeTestFor: (instanceId) =>
      providers.smokeTestFor(instanceId).pipe(
        Effect.orElseSucceed(() => Option.none<PersonalSmokeTest>()),
        Effect.map(
          Option.map(
            (smokeTest): SmokeTest =>
              (model) =>
                smokeTest({ model }),
          ),
        ),
      ),
    notifyBroken: push.notifyProviderBroken,
    signInOpen: (instanceId) => providers.signInOpen?.(instanceId) ?? Effect.succeed(false),
  });
});

export const layer = Layer.effect(PersonalProviderUpdates, make);
