/**
 * PersonalSystemHealth - the laptop health check: every five minutes and on
 * demand, five cheap probes (systemHealthProbes.ts) read as a report
 * (systemHealthPolicy.ts).
 *
 * - The newest report is kept in memory for the API
 *   (`GET /api/personal/system/health`, later the Computer tab's Stats view)
 *   and, failing checks only, for the app's banner, which rides the update
 *   status answer the phone already polls once a minute (no new polling).
 * - A check that newly fails earns one notification. What was announced is
 *   kept in personal_meta, so a restart does not announce a lasting failure
 *   again; a check that recovers and fails later is new.
 * - On-demand checks closer than 15 s apart reuse the last report, and runs
 *   never overlap.
 * - A round that cannot finish in 20 s is dropped and the last report stays;
 *   the second such round in a row is reported as a stuck disk.
 * - The timer stays off with T3CODE_PERSONAL_SCHEDULERS=off (restored test
 *   copies), where only on-demand checks run.
 *
 * @module personal/health/PersonalSystemHealth
 */
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { ServerConfig } from "../../config.ts";
import { withStallJob } from "../../observability/stallJobs.ts";
import { forkParked } from "../../serverActivation.ts";
import * as PersonalBotRepository from "../PersonalBotRepository.ts";
import * as PersonalPushService from "../push/PersonalPushService.ts";
import { personalSchedulersOff } from "../schedulersSwitch.ts";
import { liveProbeDeps, readSystemHealth } from "./systemHealthProbes.ts";
import {
  evaluateSystemHealth,
  newlyFailing,
  parseAnnounced,
  serializeAnnounced,
  stuckRoundReport,
  SYSTEM_HEALTH_INTERVAL_MS,
  SYSTEM_HEALTH_MIN_ON_DEMAND_MS,
  SYSTEM_HEALTH_ROUND_DEADLINE_MS,
  SYSTEM_HEALTH_STUCK_ROUNDS,
  type SystemHealthCheck,
  type SystemHealthReadings,
  type SystemHealthReport,
} from "./systemHealthPolicy.ts";

export const SYSTEM_HEALTH_ANNOUNCED_META_KEY = "system_health_announced";
const ROUND_DEADLINE = Duration.millis(SYSTEM_HEALTH_ROUND_DEADLINE_MS);

interface DepFailure {
  readonly _tag: string;
}

export interface PersonalSystemHealthDeps {
  readonly read: () => Promise<SystemHealthReadings>;
  readonly now: () => number;
  readonly getMeta: (key: string) => Effect.Effect<Option.Option<string>, DepFailure>;
  readonly setMeta: (key: string, value: string) => Effect.Effect<void, DepFailure>;
  readonly notify: (input: {
    readonly fresh: ReadonlyArray<SystemHealthCheck>;
    /** The report's time: identifies this spell's notification. */
    readonly at: string;
  }) => Effect.Effect<void>;
  readonly schedulersOff: () => boolean;
}

export interface PersonalSystemHealthShape {
  /** Parks until server activation, then checks at once and every five minutes. */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  /** The newest report, or null before the first check finished. */
  readonly latest: Effect.Effect<SystemHealthReport | null>;
  /** Checks now, or returns a report under 15 s old; null when the round could not finish. */
  readonly checkNow: Effect.Effect<SystemHealthReport | null>;
}

export const makeWith = (
  deps: PersonalSystemHealthDeps,
): Effect.Effect<PersonalSystemHealthShape> =>
  Effect.gen(function* () {
    const lock = yield* Semaphore.make(1);
    let latest: SystemHealthReport | null = null;
    let latestAtMs: number | null = null;
    let announced: ReadonlyMap<string, string> | null = null;
    let missedRounds = 0;

    const loadAnnounced = Effect.gen(function* () {
      if (announced !== null) return announced;
      const stored = yield* deps
        .getMeta(SYSTEM_HEALTH_ANNOUNCED_META_KEY)
        .pipe(Effect.orElseSucceed(() => Option.none<string>()));
      announced = parseAnnounced(Option.getOrUndefined(stored));
      return announced;
    });

    const round = Effect.gen(function* () {
      const startedMs = deps.now();
      const readings = yield* Effect.promise(() => deps.read()).pipe(
        Effect.timeoutOption(ROUND_DEADLINE),
      );
      const finishedMs = deps.now();
      const timing = {
        checkedAt: new Date(finishedMs).toISOString(),
        durationMs: Math.max(0, finishedMs - startedMs),
      };
      if (Option.isNone(readings)) {
        missedRounds += 1;
        if (missedRounds < SYSTEM_HEALTH_STUCK_ROUNDS) {
          yield* Effect.logWarning("laptop health check did not finish in time; dropped", {
            missedRounds,
          });
          return null;
        }
      } else {
        missedRounds = 0;
      }
      const report = Option.isSome(readings)
        ? evaluateSystemHealth(readings.value, timing)
        : stuckRoundReport(timing);
      latest = report;
      latestAtMs = finishedMs;
      const before = yield* loadAnnounced;
      const { fresh, next } = newlyFailing(report, before);
      if (fresh.length > 0) {
        yield* deps.notify({ fresh, at: report.checkedAt }).pipe(Effect.ignore);
        yield* Effect.logWarning("laptop health check found a new problem", {
          checks: fresh.map((entry) => entry.id),
        });
      }
      const serialized = serializeAnnounced(next);
      if (serialized !== serializeAnnounced(before)) {
        announced = next;
        yield* deps.setMeta(SYSTEM_HEALTH_ANNOUNCED_META_KEY, serialized).pipe(Effect.ignore);
      }
      return report;
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.as(
              Effect.logWarning("laptop health check could not finish", {
                cause: Cause.pretty(cause),
              }),
              null,
            ),
      ),
      withStallJob("job:system-health"),
    );

    const fresh = (minAgeMs: number) =>
      latest !== null && latestAtMs !== null && deps.now() - latestAtMs < minAgeMs;

    const checkNow: PersonalSystemHealthShape["checkNow"] = Effect.suspend(() =>
      fresh(SYSTEM_HEALTH_MIN_ON_DEMAND_MS)
        ? Effect.succeed(latest)
        : // A caller that waited on another run takes that run's report.
          lock.withPermits(1)(
            Effect.suspend(() =>
              fresh(SYSTEM_HEALTH_MIN_ON_DEMAND_MS) ? Effect.succeed(latest) : round,
            ),
          ),
    );

    const start: PersonalSystemHealthShape["start"] = () =>
      deps.schedulersOff()
        ? Effect.void
        : forkParked(
            lock
              .withPermits(1)(round)
              .pipe(Effect.repeat(Schedule.spaced(Duration.millis(SYSTEM_HEALTH_INTERVAL_MS)))),
          ).pipe(Effect.asVoid);

    return {
      start,
      latest: Effect.sync(() => latest),
      checkNow,
    };
  });

export class PersonalSystemHealth extends Context.Service<
  PersonalSystemHealth,
  PersonalSystemHealthShape
>()("t3/personal/health/PersonalSystemHealth") {}

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const bots = yield* PersonalBotRepository.PersonalBotRepository;
  const push = yield* PersonalPushService.PersonalPushService;
  const probes = liveProbeDeps(config.stateDir);
  return yield* makeWith({
    read: () => readSystemHealth(probes),
    now: Date.now,
    getMeta: (key) => bots.getMeta({ key }),
    setMeta: (key, value) => bots.setMeta({ key, value }),
    notify: push.notifySystemHealth,
    schedulersOff: () => personalSchedulersOff(),
  });
});

export const layer = Layer.effect(PersonalSystemHealth, make);
