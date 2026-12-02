import {
  DeviceHostId,
  DeviceId,
  type DeviceServiceState,
  type DeviceSession,
  type DeviceSummary,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { DEVICE_IDLE_CLOSE_MS, makeDeviceAutoClose } from "./DeviceAutoClose.ts";
import type * as DeviceService from "./DeviceService.ts";
import { makeDeviceUsage } from "./DeviceUsage.ts";

const host = DeviceHostId.make("local");
const pixel = DeviceId.make("Pixel_9");
const qa = DeviceId.make("FindX9Pro-QA");
const lead = ThreadId.make("thread-lead");
const child = ThreadId.make("thread-child");

const device = (id: DeviceId, booted = true): DeviceSummary => ({
  hostId: host,
  id,
  platform: "android",
  name: id,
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

/** A device service that records closes and shutdowns; a shutdown turns the device off. */
const fakeDevices = (initial: {
  devices: Array<DeviceSummary>;
  sessions: Array<DeviceSession>;
}) => {
  const calls: Array<string> = [];
  const state = { ...initial };
  const devices: Pick<DeviceService.DeviceService["Service"], "state" | "close" | "shutdown"> = {
    state: Effect.sync(() => state as unknown as DeviceServiceState),
    close: (input, options) =>
      Effect.sync(() => {
        calls.push(
          `close ${input.threadId} ${input.deviceId}${input.shutdown ? " shutdown" : ""}${options?.bestEffort ? " best-effort" : ""}`,
        );
        const ending = state.sessions.filter((s) =>
          input.shutdown
            ? s.deviceId === input.deviceId
            : s.threadId === input.threadId && s.deviceId === input.deviceId,
        );
        state.sessions = state.sessions.filter((s) => !ending.includes(s));
        if (input.shutdown)
          state.devices = state.devices.map((d) =>
            d.id === input.deviceId ? { ...d, booted: false } : d,
          );
        return { closed: ending.length, notConfirmed: [] };
      }),
    shutdown: (input) =>
      Effect.sync(() => {
        calls.push(`shutdown ${input.deviceId}`);
        state.devices = state.devices.map((d) =>
          d.id === input.deviceId ? { ...d, booted: false } : d,
        );
      }),
  };
  return { devices, calls, state };
};

describe("DeviceAutoClose rule 1: the opening turn or task ends", () => {
  it.effect("powers off an emulator the device tools booted for that thread's agent", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices({ devices: [device(pixel)], sessions: [session(child, pixel)] });
      yield* usage.booted({ hostId: host, deviceId: pixel, platform: "android", threadId: child });
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: pixel });
      const autoClose = makeDeviceAutoClose({
        devices: fake.devices,
        usage,
        launcherLastUsed: () => Effect.succeed(null),
      });

      // Another thread's turn ending leaves it alone.
      expect(yield* autoClose.threadEnded(lead, "turn-ended")).toEqual([]);
      expect(fake.calls).toEqual([]);

      const outcomes = yield* autoClose.threadEnded(child, "task-ended");
      expect(outcomes).toEqual([
        { hostId: host, deviceId: pixel, reason: "task-ended", action: "shutdown" },
      ]);
      expect(fake.calls).toEqual([`close ${child} ${pixel} shutdown best-effort`]);
      // Forgotten once off: a second end does nothing.
      expect((yield* usage.snapshot).booted).toEqual([]);
      expect(yield* autoClose.threadEnded(child, "turn-ended")).toEqual([]);
    }),
  );

  it.effect("powers off a booted device whose claim the agent already released", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      // device_close without shutdown: no session left, the emulator still runs.
      const fake = fakeDevices({ devices: [device(pixel)], sessions: [] });
      yield* usage.booted({ hostId: host, deviceId: pixel, platform: "android", threadId: child });
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: pixel });
      const autoClose = makeDeviceAutoClose({
        devices: fake.devices,
        usage,
        launcherLastUsed: () => Effect.succeed(null),
      });
      yield* autoClose.threadEnded(child, "turn-ended");
      expect(fake.calls).toEqual([`shutdown ${pixel}`]);
    }),
  );

  it.effect("never touches an emulator the device tools did not start", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      // verify-hbots-android's emulator was already running: device_open attached to it.
      const fake = fakeDevices({ devices: [device(qa)], sessions: [session(child, qa)] });
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: qa });
      yield* usage.touch(host, qa);
      const autoClose = makeDeviceAutoClose({
        devices: fake.devices,
        usage,
        launcherLastUsed: () => Effect.succeed(null),
        idleMs: 1,
      });
      yield* TestClock.adjust("2 hours");
      expect(yield* autoClose.threadEnded(child, "task-ended")).toEqual([]);
      expect(yield* autoClose.sweep()).toEqual([]);
      expect(fake.calls).toEqual([]);
    }),
  );

  it.effect("only releases this thread's claim when another thread still has it open", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices({
        devices: [device(pixel)],
        sessions: [session(child, pixel), session(lead, pixel)],
      });
      yield* usage.booted({ hostId: host, deviceId: pixel, platform: "android", threadId: child });
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: pixel });
      const autoClose = makeDeviceAutoClose({
        devices: fake.devices,
        usage,
        launcherLastUsed: () => Effect.succeed(null),
      });
      expect(yield* autoClose.threadEnded(child, "turn-ended")).toEqual([
        { hostId: host, deviceId: pixel, reason: "turn-ended", action: "released" },
      ]);
      expect(fake.calls).toEqual([`close ${child} ${pixel} best-effort`]);
      expect(fake.state.devices[0]!.booted).toBe(true);
    }),
  );

  it.effect("keeps a device a Device panel stream is watching", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices({ devices: [device(pixel)], sessions: [session(child, pixel)] });
      yield* usage.booted({ hostId: host, deviceId: pixel, platform: "android", threadId: child });
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: pixel });
      const autoClose = makeDeviceAutoClose({
        devices: fake.devices,
        usage,
        launcherLastUsed: () => Effect.succeed(null),
      });
      const outcomes = yield* Effect.scoped(
        Effect.andThen(usage.watch(host), autoClose.threadEnded(child, "turn-ended")),
      );
      expect(outcomes.map((outcome) => outcome.action)).toEqual(["kept-watched"]);
      expect(fake.calls).toEqual([]);
      // The stream closed: the watcher count went back to zero.
      expect((yield* usage.snapshot).watchers.size).toBe(0);
    }),
  );

  it.effect("does not close a device the panel opened (no agent opened it)", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices({ devices: [device(pixel)], sessions: [session(lead, pixel)] });
      yield* usage.booted({ hostId: host, deviceId: pixel, platform: "android", threadId: lead });
      const autoClose = makeDeviceAutoClose({
        devices: fake.devices,
        usage,
        launcherLastUsed: () => Effect.succeed(null),
      });
      expect(yield* autoClose.threadEnded(lead, "turn-ended")).toEqual([]);
      expect(fake.calls).toEqual([]);
    }),
  );
});

describe("DeviceAutoClose rule 2: 30 minutes with no use", () => {
  it.effect(
    "closes a booted emulator after 30 idle minutes, counting launcher commands as use",
    () =>
      Effect.gen(function* () {
        const usage = makeDeviceUsage();
        const fake = fakeDevices({ devices: [device(pixel)], sessions: [session(lead, pixel)] });
        yield* usage.booted({ hostId: host, deviceId: pixel, platform: "android", threadId: lead });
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
        expect(fake.calls).toEqual([]);

        yield* TestClock.adjust("1 minute");
        expect(yield* autoClose.sweep()).toEqual([
          { hostId: host, deviceId: pixel, reason: "idle", action: "shutdown" },
        ]);
        expect(fake.calls).toEqual([`close ${lead} ${pixel} shutdown best-effort`]);
        expect(yield* autoClose.sweep()).toEqual([]);
      }),
  );

  it.effect("waits while a Device panel stream watches, then closes once it stops", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices({ devices: [device(pixel)], sessions: [] });
      yield* usage.booted({ hostId: host, deviceId: pixel, platform: "android", threadId: lead });
      const autoClose = makeDeviceAutoClose({
        devices: fake.devices,
        usage,
        launcherLastUsed: () => Effect.succeed(null),
      });
      yield* TestClock.adjust("45 minutes");
      const watched = yield* Effect.scoped(Effect.andThen(usage.watch(host), autoClose.sweep()));
      expect(watched.map((outcome) => outcome.action)).toEqual(["kept-watched"]);
      expect(fake.calls).toEqual([]);
      expect((yield* autoClose.sweep()).map((outcome) => outcome.action)).toEqual(["shutdown"]);
      expect(fake.calls).toEqual([`shutdown ${pixel}`]);
    }),
  );

  it.effect("forgets a device that went off by other means", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices({ devices: [device(pixel, false)], sessions: [] });
      yield* usage.booted({ hostId: host, deviceId: pixel, platform: "android", threadId: lead });
      const autoClose = makeDeviceAutoClose({
        devices: fake.devices,
        usage,
        launcherLastUsed: () => Effect.succeed(null),
      });
      yield* TestClock.adjust("1 hour");
      expect(yield* autoClose.sweep()).toEqual([]);
      expect(fake.calls).toEqual([]);
      expect((yield* usage.snapshot).booted).toEqual([]);
    }),
  );

  it.effect("a failed close is logged and does not stop later sweeps", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices({ devices: [device(pixel)], sessions: [] });
      let fail = true;
      const devices = {
        ...fake.devices,
        shutdown: (input: Parameters<typeof fake.devices.shutdown>[0]) =>
          fail ? Effect.die(new Error("hub gone")) : fake.devices.shutdown(input),
      };
      yield* usage.booted({ hostId: host, deviceId: pixel, platform: "android", threadId: lead });
      const autoClose = makeDeviceAutoClose({
        devices,
        usage,
        launcherLastUsed: () => Effect.succeed(null),
      });
      yield* TestClock.adjust("31 minutes");
      expect(yield* autoClose.sweep()).toEqual([]);
      fail = false;
      expect((yield* autoClose.sweep()).map((outcome) => outcome.action)).toEqual(["shutdown"]);
    }),
  );
});
