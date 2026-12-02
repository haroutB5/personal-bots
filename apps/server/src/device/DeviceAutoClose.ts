/**
 * Powers off devices the tools booted: when the turn or task whose agent opened one ends, and after
 * 30 idle minutes. Never one the tools did not boot, nor while a Device panel stream watches it;
 * if another thread still has it open, only the ended thread's claim goes. Each close is logged.
 */
import type { DeviceSummary, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type * as DeviceService from "./DeviceService.ts";
import { type DeviceBootRecord, type DeviceUsageApi, deviceKey } from "./DeviceUsage.ts";

export const DEVICE_IDLE_CLOSE_MS = 30 * 60_000;
export const DEVICE_IDLE_SWEEP_MS = 60_000;

export type DeviceAutoCloseReason = "turn-ended" | "task-ended" | "idle";

type Devices = Pick<DeviceService.DeviceService["Service"], "state" | "close" | "shutdown">;

export interface DeviceAutoCloseDeps {
  readonly devices: Devices;
  readonly usage: DeviceUsageApi;
  /** When a bound agent-device launcher last ran a command (its `last-used` stamp), if ever. */
  readonly launcherLastUsed: (launcher: string) => Effect.Effect<number | null>;
  readonly idleMs?: number;
}

export interface DeviceAutoCloseOutcome {
  readonly hostId: string;
  readonly deviceId: string;
  readonly action: "shutdown" | "released" | "kept-watched";
  readonly reason: DeviceAutoCloseReason;
}

/** The device as the last listing shows it; a booted device that is off or gone is no longer ours to close. */
const listed = (devices: ReadonlyArray<DeviceSummary>, record: DeviceBootRecord) =>
  devices.find((device) => device.hostId === record.hostId && device.id === record.deviceId);

export const makeDeviceAutoClose = (deps: DeviceAutoCloseDeps) => {
  const idleMs = deps.idleMs ?? DEVICE_IDLE_CLOSE_MS;

  const powerOff = Effect.fn("DeviceAutoClose.powerOff")(function* (
    record: DeviceBootRecord,
    reason: DeviceAutoCloseReason,
    detail: Record<string, unknown>,
  ) {
    const state = yield* deps.devices.state;
    const holders = state.sessions.filter(
      (session) => session.hostId === record.hostId && session.deviceId === record.deviceId,
    );
    // A close with shutdown ends every thread's session on the device, as device_close does.
    const [holder] = holders;
    if (holder !== undefined)
      yield* deps.devices.close(
        {
          threadId: holder.threadId,
          hostId: record.hostId,
          deviceId: record.deviceId,
          shutdown: true,
        },
        { bestEffort: true },
      );
    else
      yield* deps.devices.shutdown({
        hostId: record.hostId,
        deviceId: record.deviceId,
        platform: record.platform,
      });
    yield* deps.usage.forget(record.hostId, record.deviceId);
    yield* Effect.logInfo("Device auto-closed", {
      reason,
      hostId: record.hostId,
      deviceId: record.deviceId,
      platform: record.platform,
      threads: holders.map((session) => session.threadId),
      ...detail,
    });
  });

  /** Rule 1: the turn or task of `threadId` ended. */
  const threadEnded = Effect.fn("DeviceAutoClose.threadEnded")(function* (
    threadId: ThreadId,
    reason: "turn-ended" | "task-ended",
  ) {
    const usage = yield* deps.usage.snapshot;
    const ours = usage.booted.filter((record) =>
      usage.agentThreads.get(deviceKey(record.hostId, record.deviceId))?.has(threadId),
    );
    if (ours.length === 0) return [] as ReadonlyArray<DeviceAutoCloseOutcome>;
    const state = yield* deps.devices.state;
    const outcomes: Array<DeviceAutoCloseOutcome> = [];
    for (const record of ours) {
      const device = listed(state.devices, record);
      if (device === undefined || !device.booted) {
        yield* deps.usage.forget(record.hostId, record.deviceId);
        continue;
      }
      const base = { hostId: record.hostId, deviceId: record.deviceId, reason };
      if ((usage.watchers.get(record.hostId) ?? 0) > 0) {
        yield* Effect.logInfo("Device auto-close skipped: the Device panel is watching", {
          ...base,
          threadId,
        });
        outcomes.push({ ...base, action: "kept-watched" });
        continue;
      }
      const others = state.sessions.filter(
        (session) =>
          session.hostId === record.hostId &&
          session.deviceId === record.deviceId &&
          session.threadId !== threadId,
      );
      if (others.length > 0) {
        yield* deps.devices.close(
          { threadId, hostId: record.hostId, deviceId: record.deviceId },
          { bestEffort: true },
        );
        yield* Effect.logInfo(
          "Device auto-close released this thread's claim; another thread has it open",
          {
            ...base,
            threadId,
            openIn: others.map((session) => session.threadId),
          },
        );
        outcomes.push({ ...base, action: "released" });
        continue;
      }
      yield* powerOff(record, reason, { threadId });
      outcomes.push({ ...base, action: "shutdown" });
    }
    return outcomes as ReadonlyArray<DeviceAutoCloseOutcome>;
  });

  /** Rule 2: devices idle for `idleMs` with no Device panel watching their host. */
  const sweep = Effect.fn("DeviceAutoClose.sweep")(function* () {
    const usage = yield* deps.usage.snapshot;
    if (usage.booted.length === 0) return [] as ReadonlyArray<DeviceAutoCloseOutcome>;
    const state = yield* deps.devices.state;
    const now = yield* Clock.currentTimeMillis;
    const outcomes: Array<DeviceAutoCloseOutcome> = [];
    for (const record of usage.booted) {
      const key = deviceKey(record.hostId, record.deviceId);
      const device = listed(state.devices, record);
      if (device === undefined || !device.booted) {
        yield* deps.usage.forget(record.hostId, record.deviceId);
        continue;
      }
      let last = Math.max(record.bootedAt, usage.lastTouched.get(key) ?? 0);
      for (const launcher of usage.launchers.get(key) ?? []) {
        last = Math.max(last, (yield* deps.launcherLastUsed(launcher)) ?? 0);
      }
      if (now - last < idleMs) continue;
      const base = { hostId: record.hostId, deviceId: record.deviceId, reason: "idle" as const };
      if ((usage.watchers.get(record.hostId) ?? 0) > 0) {
        outcomes.push({ ...base, action: "kept-watched" });
        continue;
      }
      yield* powerOff(record, "idle", { idleMinutes: Math.floor((now - last) / 60_000) });
      outcomes.push({ ...base, action: "shutdown" });
    }
    return outcomes as ReadonlyArray<DeviceAutoCloseOutcome>;
  });

  // A failed close must not stop the reactor; the next end or sweep tries again.
  const logged = <A>(self: Effect.Effect<ReadonlyArray<A>, unknown>, what: string) =>
    self.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(`Device auto-close ${what} failed`, { cause }).pipe(
          Effect.as([] as ReadonlyArray<A>),
        ),
      ),
    );

  return {
    threadEnded: (threadId: ThreadId, reason: "turn-ended" | "task-ended") =>
      logged(threadEnded(threadId, reason), reason),
    sweep: () => logged(sweep(), "idle sweep"),
  };
};
