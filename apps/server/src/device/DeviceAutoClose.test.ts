import {
  DeviceHostId,
  DeviceId,
  DeviceOperationError,
  type DeviceServiceState,
  type DeviceSession,
  type DeviceSummary,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { DEVICE_IDLE_CLOSE_MS, makeDeviceAutoClose } from "./DeviceAutoClose.ts";
import type * as DeviceService from "./DeviceService.ts";
import { completePlatforms, type DeviceUsageApi, makeDeviceUsage } from "./DeviceUsage.ts";

const host = DeviceHostId.make("local");
const pixel = DeviceId.make("Pixel_9");
const qa = DeviceId.make("FindX9Pro-QA");
const serial = DeviceId.make("emulator-5554");
const lead = ThreadId.make("thread-lead");
const child = ThreadId.make("thread-child");

const device = (id: DeviceId, booted = true, name: string = id): DeviceSummary => ({
  hostId: host,
  id,
  platform: "android",
  name,
  version: "16",
  booted,
  physical: false,
});
const session = (threadId: ThreadId, deviceId: DeviceId): DeviceSession => ({
  threadId,
  hostId: host,
  deviceId,
  platform: "android",
  openedAt: "2026-12-02T20:00:00.000Z",
});
/** The tools boot the device; a second passes, so a later listing started after the boot. */
const booted = (
  usage: DeviceUsageApi,
  deviceId: DeviceId,
  threadId: ThreadId,
  name: string = deviceId,
  preBootMark: number | null = null,
) =>
  Effect.andThen(
    usage.booted({ hostId: host, deviceId, platform: "android", name, preBootMark, threadId }),
    TestClock.adjust("1 second"),
  );
const hubDown = new DeviceOperationError({
  operation: "shutdown",
  reason: "request_failed",
  cause: new Error("hub gone"),
});

/**
 * A device service that records closes and shutdowns. A power-off turns the device off and forgets
 * its record, as DeviceService does, and `refreshRunning` reconciles the records with the listing as
 * DeviceService.refresh does. `hostReady: false` is a failed listing of the host, `running: false`
 * a host that is not running (refreshRunning leaves it out), and `bootMarks` the Android boot marks.
 */
const fakeDevices = (
  usage: DeviceUsageApi,
  initial: {
    devices: Array<DeviceSummary>;
    sessions: Array<DeviceSession>;
    hostReady?: boolean;
    running?: boolean;
    status?: { incompletePlatforms?: Array<"ios" | "android">; detail?: string };
    bootMarks?: Record<string, number>;
    /** Runs while the listing is in flight, after it started. */
    duringListing?: Effect.Effect<void>;
  },
) => {
  const calls: Array<string> = [];
  const state = { hostReady: true, running: true, status: {}, bootMarks: {}, ...initial };
  const off = (deviceId: string) =>
    Effect.andThen(
      Effect.sync(() => {
        state.devices = state.devices.map((d) => (d.id === deviceId ? { ...d, booted: false } : d));
      }),
      usage.forget(host, DeviceId.make(deviceId)),
    );
  const read = Effect.sync(
    () =>
      ({
        devices: state.devices,
        sessions: state.sessions,
        hostStatuses: {
          [host]: { status: state.hostReady ? "ready" : "failed", ...state.status },
        },
      }) as unknown as DeviceServiceState,
  );
  const devices: Pick<
    DeviceService.DeviceService["Service"],
    "refreshRunning" | "state" | "close" | "shutdown"
  > = {
    refreshRunning: (hostIds) =>
      Effect.gen(function* () {
        calls.push("list");
        if (!state.running || !hostIds.includes(host))
          return { state: yield* read, refreshed: new Set() };
        const listedFrom = yield* Clock.currentTimeMillis;
        const listed = state.devices.map((d) => ({
          ...d,
          bootMark: (state.bootMarks as Record<string, number>)[d.id] ?? null,
        }));
        // Lets a concurrent caller run, as a real listing would.
        yield* Effect.yieldNow;
        if (initial.duringListing !== undefined) yield* initial.duringListing;
        if (state.hostReady)
          yield* usage.reconcile(host, completePlatforms(state.status), listed, listedFrom);
        return { state: yield* read, refreshed: new Set([host]) };
      }),
    state: read,
    close: (input, options) =>
      Effect.gen(function* () {
        calls.push(
          `close ${input.threadId} ${input.deviceId}${input.shutdown ? " shutdown" : ""}${options?.bestEffort ? " best-effort" : ""}`,
        );
        const closing = state.sessions.filter(
          (s) => s.threadId === input.threadId && s.deviceId === input.deviceId,
        );
        const ending = input.shutdown
          ? state.sessions.filter((s) => closing.length > 0 && s.deviceId === input.deviceId)
          : closing;
        state.sessions = state.sessions.filter((s) => !ending.includes(s));
        if (input.shutdown && closing.length > 0) yield* off(input.deviceId!);
        return { closed: closing.length, notConfirmed: [] };
      }),
    shutdown: (input) =>
      Effect.andThen(
        Effect.sync(() => void calls.push(`shutdown ${input.deviceId}`)),
        off(input.deviceId),
      ),
  };
  /** The calls other than listings. */
  const actions = () => calls.filter((call) => call !== "list");
  return { devices, calls, actions, state };
};

const autoCloseFor = (
  usage: DeviceUsageApi,
  devices: ReturnType<typeof fakeDevices>["devices"],
  idleMs?: number,
) => {
  const autoClose = makeDeviceAutoClose({
    devices,
    usage,
    launcherLastUsed: () => Effect.succeed(null),
    ...(idleMs === undefined ? {} : { idleMs }),
  });
  return {
    sweep: autoClose.sweep,
    /** The reactor passes when the turn ended; by default that is now. */
    threadEnded: (threadId: ThreadId, reason: "turn-ended" | "task-ended", endedAt?: number) =>
      Effect.flatMap(
        endedAt === undefined ? Clock.currentTimeMillis : Effect.succeed(endedAt),
        (at) => autoClose.threadEnded(threadId, reason, at),
      ),
  };
};

describe("DeviceAutoClose rule 1: the opening turn or task ends", () => {
  it.effect("powers off an emulator the device tools booted for that thread's agent", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices(usage, {
        devices: [device(pixel)],
        sessions: [session(child, pixel)],
      });
      yield* booted(usage, pixel, child);
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: pixel });
      const autoClose = autoCloseFor(usage, fake.devices);

      // Another thread's turn ending leaves it alone.
      expect(yield* autoClose.threadEnded(lead, "turn-ended")).toEqual([]);
      expect(fake.actions()).toEqual([]);

      expect(yield* autoClose.threadEnded(child, "task-ended")).toEqual([
        { hostId: host, deviceId: pixel, reason: "task-ended", action: "shutdown" },
      ]);
      expect(fake.actions()).toEqual([`close ${child} ${pixel} shutdown best-effort`]);
      // Forgotten once off: a second end does nothing.
      expect((yield* usage.snapshot).booted).toEqual([]);
      expect(yield* autoClose.threadEnded(child, "turn-ended")).toEqual([]);
    }),
  );

  it.effect("powers off a booted device whose claim the agent already released", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      // device_close without shutdown: no session left, the emulator still runs.
      const fake = fakeDevices(usage, { devices: [device(pixel)], sessions: [] });
      yield* booted(usage, pixel, child);
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: pixel });
      yield* autoCloseFor(usage, fake.devices).threadEnded(child, "turn-ended");
      expect(fake.actions()).toEqual([`shutdown ${pixel}`]);
    }),
  );

  it.effect("powers the device off directly when its last holder closed first", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices(usage, {
        devices: [device(pixel)],
        sessions: [session(child, pixel)],
      });
      yield* booted(usage, pixel, child);
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: pixel });
      // The holder's device_close lands between the auto-close reading the sessions and closing.
      let reads = 0;
      const racing = {
        ...fake.devices,
        state: Effect.suspend(() => {
          reads += 1;
          return fake.devices.state;
        }),
        close: (...args: Parameters<typeof fake.devices.close>) =>
          Effect.andThen(
            Effect.sync(() => {
              fake.state.sessions = [];
            }),
            fake.devices.close(...args),
          ),
      };
      expect(
        (yield* autoCloseFor(usage, racing).threadEnded(child, "turn-ended")).map((o) => o.action),
      ).toEqual(["shutdown"]);
      // Read for the other threads' claims and for the holders; not again after the close.
      expect(reads).toBe(2);
      expect(fake.actions()).toEqual([
        `close ${child} ${pixel} shutdown best-effort`,
        `shutdown ${pixel}`,
      ]);
      expect(fake.state.devices[0]!.booted).toBe(false);
    }),
  );

  it.effect("never touches an emulator the device tools did not start", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      // verify-hbots-android's emulator was already running: device_open attached to it.
      const fake = fakeDevices(usage, { devices: [device(qa)], sessions: [session(child, qa)] });
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: qa });
      yield* usage.touch(host, qa);
      const autoClose = autoCloseFor(usage, fake.devices, 1);
      yield* TestClock.adjust("2 hours");
      expect(yield* autoClose.threadEnded(child, "task-ended")).toEqual([]);
      expect(yield* autoClose.sweep()).toEqual([]);
      expect(fake.actions()).toEqual([]);
      // Nothing is kept for a device it did not boot.
      expect((yield* usage.snapshot).lastTouched.size).toBe(0);
    }),
  );

  it.effect("never closes another emulator that reuses the serial of the one it booted", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      // The tools booted Pixel_9 as emulator-5554; it was stopped elsewhere and the QA emulator
      // started next took the same serial.
      const fake = fakeDevices(usage, {
        devices: [device(serial, true, "FindX9Pro-QA")],
        sessions: [],
      });
      yield* booted(usage, serial, child, "Pixel_9");
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: serial });
      const autoClose = autoCloseFor(usage, fake.devices, 1);
      expect(yield* autoClose.threadEnded(child, "turn-ended")).toEqual([]);
      yield* TestClock.adjust("2 hours");
      expect(yield* autoClose.sweep()).toEqual([]);
      expect(fake.actions()).toEqual([]);
      expect((yield* usage.snapshot).booted).toEqual([]);
    }),
  );

  it.effect("does nothing while the host's listing fails, and keeps the record for later", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices(usage, { devices: [device(pixel)], sessions: [], hostReady: false });
      yield* booted(usage, pixel, child);
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: pixel });
      const autoClose = autoCloseFor(usage, fake.devices);
      expect(yield* autoClose.threadEnded(child, "turn-ended")).toEqual([]);
      expect(fake.actions()).toEqual([]);
      expect((yield* usage.snapshot).booted).toHaveLength(1);
      fake.state.hostReady = true;
      expect((yield* autoClose.threadEnded(child, "turn-ended")).map((o) => o.action)).toEqual([
        "shutdown",
      ]);
    }),
  );

  it.effect("only releases this thread's claim when another thread still has it open", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices(usage, {
        devices: [device(pixel)],
        sessions: [session(child, pixel), session(lead, pixel)],
      });
      yield* booted(usage, pixel, child);
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: pixel });
      expect(yield* autoCloseFor(usage, fake.devices).threadEnded(child, "turn-ended")).toEqual([
        { hostId: host, deviceId: pixel, reason: "turn-ended", action: "released" },
      ]);
      expect(fake.actions()).toEqual([`close ${child} ${pixel} best-effort`]);
      expect(fake.state.devices[0]!.booted).toBe(true);
    }),
  );

  it.effect(
    "keeps a device a Device panel stream watches, but not for a stream of another device",
    () =>
      Effect.gen(function* () {
        const usage = makeDeviceUsage();
        const fake = fakeDevices(usage, {
          devices: [device(pixel), device(qa)],
          sessions: [session(child, pixel)],
        });
        yield* booted(usage, pixel, child);
        yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: pixel });
        const autoClose = autoCloseFor(usage, fake.devices);
        const watched = yield* Effect.scoped(
          Effect.andThen(usage.watch(host, pixel), autoClose.threadEnded(child, "turn-ended")),
        );
        expect(watched.map((outcome) => outcome.action)).toEqual(["kept-watched"]);
        // A stream that names no device keeps the host's devices.
        const hostWide = yield* Effect.scoped(
          Effect.andThen(usage.watch(host, null), autoClose.threadEnded(child, "turn-ended")),
        );
        expect(hostWide.map((outcome) => outcome.action)).toEqual(["kept-watched"]);
        expect(fake.actions()).toEqual([]);
        // The streams closed: the watcher counts went back to zero.
        expect((yield* usage.snapshot).watchers.size).toBe(0);
        const other = yield* Effect.scoped(
          Effect.andThen(usage.watch(host, qa), autoClose.threadEnded(child, "turn-ended")),
        );
        expect(other.map((outcome) => outcome.action)).toEqual(["shutdown"]);
      }),
  );

  it.effect("does not close a device the panel opened (no agent opened it)", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices(usage, {
        devices: [device(pixel)],
        sessions: [session(lead, pixel)],
      });
      yield* booted(usage, pixel, lead);
      expect(yield* autoCloseFor(usage, fake.devices).threadEnded(lead, "turn-ended")).toEqual([]);
      expect(fake.actions()).toEqual([]);
    }),
  );

  it.effect(
    "does nothing on an incomplete Android listing, a probe error or a host not running",
    () =>
      Effect.gen(function* () {
        for (const variant of [
          { status: { incompletePlatforms: ["android" as const] } },
          { status: { detail: "[android-utils] adb devices timed out" } },
          { running: false },
        ]) {
          const usage = makeDeviceUsage();
          // The listing shows the emulator off only because adb did not answer.
          const fake = fakeDevices(usage, {
            devices: [device(pixel, false)],
            sessions: [],
            ...variant,
          });
          yield* booted(usage, pixel, child);
          yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: pixel });
          const autoClose = autoCloseFor(usage, fake.devices, 1);
          expect(yield* autoClose.threadEnded(child, "turn-ended")).toEqual([]);
          yield* TestClock.adjust("2 hours");
          expect(yield* autoClose.sweep()).toEqual([]);
          expect(fake.actions()).toEqual([]);
          // Kept: a complete listing decides later.
          expect((yield* usage.snapshot).booted).toHaveLength(1);
        }
      }),
  );

  it.effect("never closes a later boot of the same AVD on the same serial", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      // Pixel_9 had booted before (mark 100); the tools boot it as emulator-5554.
      const fake = fakeDevices(usage, {
        devices: [device(serial, true, "Pixel_9")],
        sessions: [],
        bootMarks: { [serial]: 100 },
      });
      yield* booted(usage, serial, child, "Pixel_9", 100);
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: serial });
      const autoClose = autoCloseFor(usage, fake.devices);
      // A sweep before it is idle lists it with this boot's mark (200).
      fake.state.bootMarks = { [serial]: 200 };
      yield* autoClose.sweep();
      expect(fake.actions()).toEqual([]);
      // Killed by a QA script and booted again as Pixel_9 on emulator-5554 between listings.
      fake.state.bootMarks = { [serial]: 300 };
      expect(yield* autoClose.threadEnded(child, "turn-ended")).toEqual([]);
      yield* TestClock.adjust("2 hours");
      expect(yield* autoClose.sweep()).toEqual([]);
      expect(fake.actions()).toEqual([]);
      expect((yield* usage.snapshot).booted).toEqual([]);
    }),
  );

  it.effect("leaves a device booted while its listing was in flight", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      let bootDuringListing = false;
      // The listing still shows the device off: the tools booted it after the listing started.
      const fake = fakeDevices(usage, {
        devices: [device(pixel, false), device(qa)],
        sessions: [],
        duringListing: Effect.suspend(() =>
          bootDuringListing
            ? Effect.andThen(
                usage.booted({
                  hostId: host,
                  deviceId: pixel,
                  platform: "android",
                  name: pixel,
                  preBootMark: null,
                  threadId: child,
                }),
                usage.agentOpened({ threadId: child, hostId: host, deviceId: pixel }),
              )
            : Effect.void,
        ),
      });
      // The turn also had qa booted; its end lists the host while pixel boots.
      yield* booted(usage, qa, child);
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: qa });
      bootDuringListing = true;
      const outcomes = yield* autoCloseFor(usage, fake.devices).threadEnded(child, "turn-ended");
      expect(outcomes.map((outcome) => [outcome.deviceId, outcome.action])).toEqual([
        [qa, "shutdown"],
      ]);
      expect((yield* usage.snapshot).booted.map((record) => record.deviceId)).toEqual([pixel]);
    }),
  );

  it.effect("keeps a device used after the turn ended: the thread's next turn has it", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices(usage, { devices: [device(pixel)], sessions: [] });
      yield* booted(usage, pixel, child);
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: pixel });
      const endedAt = yield* Clock.currentTimeMillis;
      yield* TestClock.adjust("1 second");
      yield* usage.touch(host, pixel);
      const autoClose = autoCloseFor(usage, fake.devices);
      expect(yield* autoClose.threadEnded(child, "turn-ended", endedAt)).toEqual([]);
      expect(fake.actions()).toEqual([]);
      // Its own end, after that use, closes it.
      expect((yield* autoClose.threadEnded(child, "turn-ended")).map((o) => o.action)).toEqual([
        "shutdown",
      ]);
    }),
  );

  it.effect("a failed claim release is reported and does not stop the other devices", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices(usage, {
        devices: [device(pixel), device(qa)],
        sessions: [session(child, pixel), session(lead, pixel)],
      });
      const devices = {
        ...fake.devices,
        close: (...args: Parameters<typeof fake.devices.close>) =>
          args[0].deviceId === pixel
            ? Effect.fail(
                new DeviceOperationError({
                  operation: "close",
                  reason: "request_failed",
                  cause: new Error("hub gone"),
                }),
              )
            : fake.devices.close(...args),
      };
      yield* booted(usage, pixel, child);
      yield* booted(usage, qa, child);
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: pixel });
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: qa });
      const outcomes = yield* autoCloseFor(usage, devices).threadEnded(child, "task-ended");
      expect(outcomes.map((outcome) => [outcome.deviceId, outcome.action])).toEqual([
        [pixel, "not-confirmed"],
        [qa, "shutdown"],
      ]);
      expect(fake.actions()).toEqual([`shutdown ${qa}`]);
    }),
  );

  it.effect("a turn end and a sweep at once power the device off once", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices(usage, { devices: [device(pixel)], sessions: [] });
      yield* booted(usage, pixel, child);
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: pixel });
      yield* TestClock.adjust("31 minutes");
      const autoClose = autoCloseFor(usage, fake.devices);
      const [ended, swept, again] = yield* Effect.all(
        [
          autoClose.threadEnded(child, "turn-ended"),
          autoClose.sweep(),
          autoClose.threadEnded(child, "task-ended"),
        ],
        { concurrency: "unbounded" },
      );
      expect([...ended, ...swept, ...again].map((outcome) => outcome.action)).toEqual(["shutdown"]);
      expect(fake.actions()).toEqual([`shutdown ${pixel}`]);
      // One listing at a time: the later ones found no record and did not list.
      expect(fake.calls.filter((call) => call === "list")).toHaveLength(1);
    }),
  );
});

describe("DeviceAutoClose rule 2: 30 minutes with no use", () => {
  it.effect(
    "closes a booted emulator after 30 idle minutes, counting launcher commands as use",
    () =>
      Effect.gen(function* () {
        const usage = makeDeviceUsage();
        const fake = fakeDevices(usage, {
          devices: [device(pixel)],
          sessions: [session(lead, pixel)],
        });
        yield* booted(usage, pixel, lead);
        yield* usage.launcherBound(host, pixel, "/state/device/targets/s1/agent-device");
        let launcherUse: number | null = null;
        const autoClose = makeDeviceAutoClose({
          devices: fake.devices,
          usage,
          launcherLastUsed: (launcher) =>
            Effect.succeed(launcher.endsWith("/s1/agent-device") ? launcherUse : null),
        });

        yield* TestClock.adjust("29 minutes");
        expect(yield* autoClose.sweep()).toEqual([]);
        // An agent-device command at 29 min restarts the clock.
        launcherUse = DEVICE_IDLE_CLOSE_MS - 60_000;
        yield* TestClock.adjust("2 minutes");
        expect(yield* autoClose.sweep()).toEqual([]);
        // A screenshot at 31 min too.
        yield* usage.touch(host, pixel);
        yield* TestClock.adjust("29 minutes");
        expect(yield* autoClose.sweep()).toEqual([]);
        expect(fake.actions()).toEqual([]);

        yield* TestClock.adjust("1 minute");
        expect(yield* autoClose.sweep()).toEqual([
          { hostId: host, deviceId: pixel, reason: "idle", action: "shutdown" },
        ]);
        expect(fake.actions()).toEqual([`close ${lead} ${pixel} shutdown best-effort`]);
        expect(yield* autoClose.sweep()).toEqual([]);
      }),
  );

  it.effect("waits while a Device panel stream watches, then 30 minutes from when it stops", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices(usage, { devices: [device(pixel)], sessions: [] });
      yield* booted(usage, pixel, lead);
      const autoClose = autoCloseFor(usage, fake.devices);
      // 45 minutes of watching in the panel with no command, then the panel closes.
      const watched = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* usage.watch(host, pixel);
          yield* TestClock.adjust("45 minutes");
          return yield* autoClose.sweep();
        }),
      );
      expect(watched.map((outcome) => outcome.action)).toEqual(["kept-watched"]);
      // Closing the panel starts the idle window: no power-off within the next sweeps.
      expect(yield* autoClose.sweep()).toEqual([]);
      yield* TestClock.adjust("29 minutes");
      expect(yield* autoClose.sweep()).toEqual([]);
      expect(fake.actions()).toEqual([]);
      yield* TestClock.adjust("1 minute");
      expect((yield* autoClose.sweep()).map((outcome) => outcome.action)).toEqual(["shutdown"]);
      expect(fake.actions()).toEqual([`shutdown ${pixel}`]);
    }),
  );

  it.effect("a host-wide panel stream closing restarts the idle window of the host's devices", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices(usage, { devices: [device(pixel)], sessions: [] });
      yield* booted(usage, pixel, lead);
      const autoClose = autoCloseFor(usage, fake.devices);
      yield* Effect.scoped(Effect.andThen(usage.watch(host, null), TestClock.adjust("40 minutes")));
      yield* TestClock.adjust("10 minutes");
      expect(yield* autoClose.sweep()).toEqual([]);
      // Another host's stream closing does not touch this host's devices.
      yield* Effect.scoped(usage.watch(DeviceHostId.make("other"), null));
      yield* TestClock.adjust("20 minutes");
      expect((yield* autoClose.sweep()).map((outcome) => outcome.action)).toEqual(["shutdown"]);
    }),
  );

  it.effect("forgets a device that went off by other means", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices(usage, { devices: [device(pixel, false)], sessions: [] });
      yield* booted(usage, pixel, lead);
      yield* TestClock.adjust("1 hour");
      expect(yield* autoCloseFor(usage, fake.devices).sweep()).toEqual([]);
      expect(fake.actions()).toEqual([]);
      expect((yield* usage.snapshot).booted).toEqual([]);
    }),
  );

  it.effect(
    "keeps the record when the power-off is not confirmed, and retries after the next idle window",
    () =>
      Effect.gen(function* () {
        const usage = makeDeviceUsage();
        const fake = fakeDevices(usage, { devices: [device(pixel)], sessions: [] });
        let fail = true;
        const devices = {
          ...fake.devices,
          shutdown: (input: Parameters<typeof fake.devices.shutdown>[0]) =>
            fail ? Effect.fail(hubDown) : fake.devices.shutdown(input),
        };
        yield* booted(usage, pixel, lead);
        const autoClose = autoCloseFor(usage, devices);
        yield* TestClock.adjust("31 minutes");
        expect((yield* autoClose.sweep()).map((outcome) => outcome.action)).toEqual([
          "not-confirmed",
        ]);
        expect((yield* usage.snapshot).booted).toHaveLength(1);
        fail = false;
        // Not every minute: the failed try counts as use.
        yield* TestClock.adjust("1 minute");
        expect(yield* autoClose.sweep()).toEqual([]);
        yield* TestClock.adjust("30 minutes");
        expect((yield* autoClose.sweep()).map((outcome) => outcome.action)).toEqual(["shutdown"]);
        expect((yield* usage.snapshot).booted).toEqual([]);
      }),
  );

  it.effect("a close that dies is logged and does not stop later sweeps", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices(usage, { devices: [device(pixel)], sessions: [] });
      let fail = true;
      const devices = {
        ...fake.devices,
        shutdown: (input: Parameters<typeof fake.devices.shutdown>[0]) =>
          fail ? Effect.die(new Error("hub gone")) : fake.devices.shutdown(input),
      };
      yield* booted(usage, pixel, lead);
      const autoClose = autoCloseFor(usage, devices);
      yield* TestClock.adjust("31 minutes");
      expect(yield* autoClose.sweep()).toEqual([]);
      fail = false;
      expect((yield* autoClose.sweep()).map((outcome) => outcome.action)).toEqual(["shutdown"]);
    }),
  );
});

describe("DeviceUsage records", () => {
  it.effect(
    "a complete listing forgets devices it shows off or renamed, not an incomplete platform",
    () =>
      Effect.gen(function* () {
        const usage = makeDeviceUsage();
        yield* booted(usage, pixel, lead);
        yield* booted(usage, serial, lead, "Pixel_9");
        yield* usage.booted({
          hostId: host,
          deviceId: DeviceId.make("SIM-1"),
          platform: "ios",
          name: "iPhone 17",
          preBootMark: null,
          threadId: lead,
        });
        yield* TestClock.adjust("1 second");
        const now = yield* Clock.currentTimeMillis;
        // iOS discovery was incomplete: its record stays.
        yield* usage.reconcile(
          host,
          ["android"],
          [
            { id: pixel, name: pixel, booted: true, bootMark: null },
            { id: serial, name: "FindX9Pro-QA", booted: true, bootMark: null },
          ],
          now,
        );
        expect((yield* usage.snapshot).booted.map((record) => record.deviceId)).toEqual([
          pixel,
          "SIM-1",
        ]);
        yield* usage.reconcile(DeviceHostId.make("other"), ["android", "ios"], [], now);
        expect((yield* usage.snapshot).booted).toHaveLength(2);
        yield* usage.reconcile(
          host,
          ["android"],
          [{ id: pixel, name: pixel, booted: false, bootMark: null }],
          now,
        );
        expect((yield* usage.snapshot).booted.map((record) => record.deviceId)).toEqual(["SIM-1"]);
      }),
  );

  it.effect("a listing that started before the boot never forgets the new boot's record", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const listedFrom = yield* Clock.currentTimeMillis;
      // The device boots while the listing that still shows it off is in flight.
      yield* booted(usage, pixel, lead);
      yield* usage.reconcile(
        host,
        ["android"],
        [{ id: pixel, name: pixel, booted: false, bootMark: null }],
        listedFrom,
      );
      expect((yield* usage.snapshot).booted).toHaveLength(1);
      // A listing started after the boot does.
      yield* usage.reconcile(
        host,
        ["android"],
        [{ id: pixel, name: pixel, booted: false, bootMark: null }],
        yield* Clock.currentTimeMillis,
      );
      expect((yield* usage.snapshot).booted).toEqual([]);
    }),
  );

  it.effect(
    "adopts the first new Android boot mark as this boot's and forgets the record when it changes",
    () =>
      Effect.gen(function* () {
        const usage = makeDeviceUsage();
        // Listed at open time with the previous boot's mark (100).
        yield* booted(usage, serial, lead, "Pixel_9", 100);
        const listing = (bootMark: number | null) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) =>
            usage.reconcile(
              host,
              ["android"],
              [{ id: serial, name: "Pixel_9", booted: true, bootMark }],
              now,
            ),
          );
        // Still the old mark (boot not complete yet), then no mark: kept, nothing adopted.
        yield* listing(100);
        yield* listing(null);
        expect((yield* usage.snapshot).booted).toHaveLength(1);
        // Boot completed: 200 is this boot's mark.
        yield* listing(200);
        yield* listing(200);
        expect((yield* usage.snapshot).booted).toHaveLength(1);
        // Same AVD, same serial, booted again by somebody else: no longer ours.
        yield* listing(300);
        expect((yield* usage.snapshot).booted).toEqual([]);
      }),
  );

  it.effect("a new boot of the same device clears the agent threads of the earlier boot", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      yield* booted(usage, pixel, lead);
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: pixel });
      yield* booted(usage, pixel, lead);
      expect((yield* usage.snapshot).agentThreads.size).toBe(0);
      // Never recorded for a device the tools did not boot.
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: qa });
      expect((yield* usage.snapshot).agentThreads.size).toBe(0);
    }),
  );

  it.effect("forgetting an old record leaves the device's record from a later boot", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      yield* booted(usage, pixel, lead);
      const [old] = (yield* usage.snapshot).booted;
      yield* booted(usage, pixel, child);
      yield* usage.forgetRecord(old!);
      expect((yield* usage.snapshot).booted.map((record) => record.threadId)).toEqual([child]);
      const [current] = (yield* usage.snapshot).booted;
      yield* usage.forgetRecord(current!);
      expect((yield* usage.snapshot).booted).toEqual([]);
    }),
  );
});
