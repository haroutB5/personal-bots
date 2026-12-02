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
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { DEVICE_IDLE_CLOSE_MS, makeDeviceAutoClose } from "./DeviceAutoClose.ts";
import type * as DeviceService from "./DeviceService.ts";
import { type DeviceUsageApi, makeDeviceUsage } from "./DeviceUsage.ts";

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
const booted = (
  usage: DeviceUsageApi,
  deviceId: DeviceId,
  threadId: ThreadId,
  name: string = deviceId,
) => usage.booted({ hostId: host, deviceId, platform: "android", name, threadId });
const hubDown = new DeviceOperationError({
  operation: "shutdown",
  reason: "request_failed",
  cause: new Error("hub gone"),
});

/**
 * A device service that records closes and shutdowns. A power-off turns the device off and forgets
 * its record, as DeviceService does; `hostReady: false` is a failed listing of the host.
 */
const fakeDevices = (
  usage: DeviceUsageApi,
  initial: { devices: Array<DeviceSummary>; sessions: Array<DeviceSession>; hostReady?: boolean },
) => {
  const calls: Array<string> = [];
  const state = { hostReady: true, ...initial };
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
        hostStatuses: { [host]: { status: state.hostReady ? "ready" : "failed" } },
      }) as unknown as DeviceServiceState,
  );
  const devices: Pick<
    DeviceService.DeviceService["Service"],
    "list" | "state" | "close" | "shutdown"
  > = {
    list: read,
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
  return { devices, calls, state };
};

const autoCloseFor = (
  usage: DeviceUsageApi,
  devices: ReturnType<typeof fakeDevices>["devices"],
  idleMs?: number,
) =>
  makeDeviceAutoClose({
    devices,
    usage,
    launcherLastUsed: () => Effect.succeed(null),
    ...(idleMs === undefined ? {} : { idleMs }),
  });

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
      expect(fake.calls).toEqual([]);

      expect(yield* autoClose.threadEnded(child, "task-ended")).toEqual([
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
      const fake = fakeDevices(usage, { devices: [device(pixel)], sessions: [] });
      yield* booted(usage, pixel, child);
      yield* usage.agentOpened({ threadId: child, hostId: host, deviceId: pixel });
      yield* autoCloseFor(usage, fake.devices).threadEnded(child, "turn-ended");
      expect(fake.calls).toEqual([`shutdown ${pixel}`]);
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
      expect(reads).toBe(1);
      expect(fake.calls).toEqual([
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
      expect(fake.calls).toEqual([]);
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
      expect(fake.calls).toEqual([]);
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
      expect(fake.calls).toEqual([]);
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
      expect(fake.calls).toEqual([`close ${child} ${pixel} best-effort`]);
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
        expect(fake.calls).toEqual([]);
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
      const fake = fakeDevices(usage, { devices: [device(pixel)], sessions: [] });
      yield* booted(usage, pixel, lead);
      const autoClose = autoCloseFor(usage, fake.devices);
      yield* TestClock.adjust("45 minutes");
      const watched = yield* Effect.scoped(
        Effect.andThen(usage.watch(host, pixel), autoClose.sweep()),
      );
      expect(watched.map((outcome) => outcome.action)).toEqual(["kept-watched"]);
      expect(fake.calls).toEqual([]);
      expect((yield* autoClose.sweep()).map((outcome) => outcome.action)).toEqual(["shutdown"]);
      expect(fake.calls).toEqual([`shutdown ${pixel}`]);
    }),
  );

  it.effect("forgets a device that went off by other means", () =>
    Effect.gen(function* () {
      const usage = makeDeviceUsage();
      const fake = fakeDevices(usage, { devices: [device(pixel, false)], sessions: [] });
      yield* booted(usage, pixel, lead);
      yield* TestClock.adjust("1 hour");
      expect(yield* autoCloseFor(usage, fake.devices).sweep()).toEqual([]);
      expect(fake.calls).toEqual([]);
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
          threadId: lead,
        });
        // iOS discovery was incomplete: its record stays.
        yield* usage.reconcile(
          host,
          ["android"],
          [
            { id: pixel, name: pixel, booted: true },
            { id: serial, name: "FindX9Pro-QA", booted: true },
          ],
        );
        expect((yield* usage.snapshot).booted.map((record) => record.deviceId)).toEqual([
          pixel,
          "SIM-1",
        ]);
        yield* usage.reconcile(DeviceHostId.make("other"), ["android", "ios"], []);
        expect((yield* usage.snapshot).booted).toHaveLength(2);
        yield* usage.reconcile(host, ["android"], [{ id: pixel, name: pixel, booted: false }]);
        expect((yield* usage.snapshot).booted.map((record) => record.deviceId)).toEqual(["SIM-1"]);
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
