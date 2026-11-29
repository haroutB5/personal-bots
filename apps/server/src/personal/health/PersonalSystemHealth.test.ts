import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  makeWith,
  SYSTEM_HEALTH_ANNOUNCED_META_KEY,
  type PersonalSystemHealthDeps,
} from "./PersonalSystemHealth.ts";
import type {
  CommandReading,
  SystemHealthCheck,
  SystemHealthReadings,
} from "./systemHealthPolicy.ts";

const GIB = 1024 ** 3;

const answered = (stdout: string, exitCode = 0): CommandReading => ({
  exitCode,
  signal: null,
  stdout,
  stderr: "",
  timedOut: false,
  missing: false,
});

const HEALTHY: SystemHealthReadings = {
  linux: true,
  userBus: true,
  systemctl: answered("running\n"),
  mounts: "/dev/root / ext4 rw 0 0\n",
  stateDir: "/home/h/.t3/userdata",
  stateDirReadOnly: false,
  disk: { freeBytes: 80 * GIB, totalBytes: 400 * GIB },
  crashes: [],
  failedUnits: answered(""),
};

const CRASHING: SystemHealthReadings = {
  ...HEALTHY,
  systemctl: { ...answered(""), exitCode: null, signal: "SIGSEGV" },
};

interface World {
  readings: SystemHealthReadings | Error;
  nowMs: number;
  reads: number;
  /** Holds the next read until released, to overlap callers. */
  gate: Promise<void> | null;
  schedulersOff: boolean;
  readonly meta: Map<string, string>;
  readonly notified: Array<{ readonly ids: ReadonlyArray<string>; readonly at: string }>;
}

const newWorld = (overrides: Partial<World> = {}): World => ({
  readings: HEALTHY,
  nowMs: Date.parse("2026-11-23T09:00:00.000Z"),
  reads: 0,
  gate: null,
  schedulersOff: false,
  meta: new Map(),
  notified: [],
  ...overrides,
});

const depsFor = (world: World): PersonalSystemHealthDeps => ({
  read: async () => {
    world.reads += 1;
    if (world.gate !== null) await world.gate;
    if (world.readings instanceof Error) throw world.readings;
    return world.readings;
  },
  now: () => world.nowMs,
  getMeta: (key) => Effect.sync(() => Option.fromNullishOr(world.meta.get(key))),
  setMeta: (key, value) =>
    Effect.sync(() => {
      world.meta.set(key, value);
    }),
  notify: (input: { readonly fresh: ReadonlyArray<SystemHealthCheck>; readonly at: string }) =>
    Effect.sync(() => {
      world.notified.push({ ids: input.fresh.map((entry) => entry.id), at: input.at });
    }),
  schedulersOff: () => world.schedulersOff,
});

/** Lets promise work outside the fiber (the fake read) settle. */
const settle = (until: () => boolean) =>
  Effect.gen(function* () {
    for (let round = 0; round < 200 && !until(); round += 1) {
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    }
  });

describe("PersonalSystemHealth", () => {
  it.effect("notifies a new failure once, and not again after a restart", () =>
    Effect.gen(function* () {
      const world = newWorld({ readings: CRASHING });
      const health = yield* makeWith(depsFor(world));

      const report = yield* health.checkNow;
      expect(report?.status).toBe("fail");
      expect(world.notified).toEqual([
        { ids: ["service_manager"], at: "2026-11-23T09:00:00.000Z" },
      ]);
      expect(world.meta.get(SYSTEM_HEALTH_ANNOUNCED_META_KEY)).toBe('{"service_manager":"crash"}');

      world.nowMs += 20_000;
      yield* health.checkNow;
      expect(world.reads).toBe(2);
      expect(world.notified).toHaveLength(1);

      // A restart reads what was announced from personal_meta.
      const restarted = yield* makeWith(depsFor(world));
      world.nowMs += 20_000;
      yield* restarted.checkNow;
      expect(world.notified).toHaveLength(1);

      // Recovered, then failing again: a new spell, a new notification.
      world.readings = HEALTHY;
      world.nowMs += 20_000;
      expect((yield* restarted.checkNow)?.status).toBe("ok");
      expect(world.meta.get(SYSTEM_HEALTH_ANNOUNCED_META_KEY)).toBe("{}");
      world.readings = CRASHING;
      world.nowMs += 20_000;
      yield* restarted.checkNow;
      expect(world.notified).toHaveLength(2);
    }),
  );

  it.effect("reuses a report under 15 s old, and callers that overlap share one round", () =>
    Effect.gen(function* () {
      const world = newWorld();
      let release: () => void = () => undefined;
      world.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const health = yield* makeWith(depsFor(world));
      expect(yield* health.latest).toBeNull();

      const first = yield* Effect.forkChild(health.checkNow);
      const second = yield* Effect.forkChild(health.checkNow);
      yield* settle(() => world.reads > 0);
      release();
      const [a, b] = [yield* Fiber.join(first), yield* Fiber.join(second)];
      expect(world.reads).toBe(1);
      expect(a).not.toBeNull();
      expect(b).toBe(a);
      expect(yield* health.latest).toBe(a);

      world.gate = null;
      world.nowMs += 14_999;
      expect(yield* health.checkNow).toBe(a);
      expect(world.reads).toBe(1);
      world.nowMs += 1;
      const third = yield* health.checkNow;
      expect(world.reads).toBe(2);
      expect(third).not.toBe(a);
    }),
  );

  it.effect(
    "a round that cannot finish answers null, notifies nothing and keeps the last report",
    () =>
      Effect.gen(function* () {
        const world = newWorld();
        const health = yield* makeWith(depsFor(world));
        const good = yield* health.checkNow;
        world.readings = new Error("statfs hung up");
        world.nowMs += 20_000;
        expect(yield* health.checkNow).toBeNull();
        expect(yield* health.latest).toBe(good);
        expect(world.notified).toEqual([]);
      }),
  );

  it.effect(
    "a round past 20 s is dropped once, reported as a stuck disk the second time, and cleared by a finished round",
    () =>
      Effect.gen(function* () {
        const world = newWorld();
        const health = yield* makeWith(depsFor(world));
        const good = yield* health.checkNow;
        world.gate = new Promise<void>(() => undefined); // statfs never answers
        const timedOut = () =>
          Effect.gen(function* () {
            world.nowMs += 20_000;
            const fiber = yield* Effect.forkChild(health.checkNow);
            yield* TestClock.adjust(Duration.seconds(20));
            return yield* Fiber.join(fiber);
          });
        expect(yield* timedOut()).toBeNull();
        expect(yield* health.latest).toBe(good);
        expect(world.notified).toEqual([]);

        const stuck = yield* timedOut();
        expect(stuck?.status).toBe("fail");
        expect(stuck?.checks.map((entry) => [entry.id, entry.status, entry.summary])).toEqual([
          [
            "disk_writable",
            "fail",
            "The laptop's disk seems stuck: two health checks in a row could not finish in 20 s. Restart the laptop.",
          ],
          ["disk_space", "unknown", "Not checked: the disk did not answer."],
        ]);
        expect(yield* health.latest).toBe(stuck);
        expect(world.notified.map((entry) => entry.ids)).toEqual([["disk_writable"]]);

        world.gate = null;
        world.nowMs += 20_000;
        expect((yield* health.checkNow)?.status).toBe("ok");
        // A single slow round after a good one is dropped again, not reported.
        world.gate = new Promise<void>(() => undefined);
        expect(yield* timedOut()).toBeNull();
        expect(world.notified).toHaveLength(1);
      }),
  );

  it.effect("a damaged or unreadable announced record counts as nothing announced", () =>
    Effect.gen(function* () {
      const world = newWorld({ readings: CRASHING });
      world.meta.set(SYSTEM_HEALTH_ANNOUNCED_META_KEY, "{not json");
      const health = yield* makeWith({
        ...depsFor(world),
        setMeta: () => Effect.fail({ _tag: "PersonalBotRepositoryError" }),
      });
      yield* health.checkNow;
      expect(world.notified).toHaveLength(1);
      // The failed write does not repeat the notification in this process.
      world.nowMs += 20_000;
      yield* health.checkNow;
      expect(world.notified).toHaveLength(1);
    }),
  );

  it.effect("checks at start and every five minutes after", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = newWorld();
        const health = yield* makeWith(depsFor(world));
        yield* health.start();
        yield* settle(() => world.reads === 1);
        expect(world.reads).toBe(1);
        yield* TestClock.adjust(Duration.minutes(4));
        yield* settle(() => false);
        expect(world.reads).toBe(1);
        yield* TestClock.adjust(Duration.minutes(1));
        yield* settle(() => world.reads === 2);
        expect(world.reads).toBe(2);
        expect((yield* health.latest)?.status).toBe("ok");
      }),
    ),
  );

  it.effect("runs no timer with the schedulers off, but still checks on demand", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const world = newWorld({ schedulersOff: true });
        const health = yield* makeWith(depsFor(world));
        yield* health.start();
        yield* TestClock.adjust(Duration.minutes(11));
        yield* settle(() => false);
        expect(world.reads).toBe(0);
        expect(yield* health.checkNow).not.toBeNull();
        expect(world.reads).toBe(1);
      }),
    ),
  );
});
