/**
 * Powers off devices the tools booted: when the turn or task whose agent opened one ends, and after
 * 30 idle minutes. Never one the tools did not boot, nor while a Device panel stream watches it;
 * if another thread still has it open, only the ended thread's claim goes. Each close is logged.
 */
import type { DeviceServiceState, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type * as DeviceService from "./DeviceService.ts";
import { type DeviceBootRecord, type DeviceUsageApi, deviceKey, isWatched } from "./DeviceUsage.ts";

export const DEVICE_IDLE_CLOSE_MS = 30 * 60_000;
export const DEVICE_IDLE_SWEEP_MS = 60_000;

export type DeviceAutoCloseReason = "turn-ended" | "task-ended" | "idle";

type Devices = Pick<
  DeviceService.DeviceService["Service"],
  "list" | "state" | "close" | "shutdown"
>;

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
  readonly action: "shutdown" | "released" | "kept-watched" | "not-confirmed";
  readonly reason: DeviceAutoCloseReason;
}

/**
 * Whether a fresh listing still shows the record's device: "ours" when booted under the recorded
 * name, "gone" when off, missing or renamed (an Android serial the next emulator reuses), "unknown"
 * when the host's listing failed.
 */
const stillOurs = (state: DeviceServiceState, record: DeviceBootRecord) => {
  if (state.hostStatuses[record.hostId]?.status !== "ready") return "unknown" as const;
  const device = state.devices.find(
    (entry) => entry.hostId === record.hostId && entry.id === record.deviceId,
  );
  return device !== undefined && device.booted && device.name === record.name
    ? ("ours" as const)
    : ("gone" as const);
};

export const makeDeviceAutoClose = (deps: DeviceAutoCloseDeps) => {
  const idleMs = deps.idleMs ?? DEVICE_IDLE_CLOSE_MS;

  /** Powers the device off; a step the host does not confirm keeps the record for a later try. */
  const powerOff = Effect.fn("DeviceAutoClose.powerOff")(function* (
    record: DeviceBootRecord,
    reason: DeviceAutoCloseReason,
    detail: Record<string, unknown>,
  ) {
    const target = { hostId: record.hostId, deviceId: record.deviceId };
    const holders = (yield* deps.devices.state).sessions.filter(
      (session) => session.hostId === record.hostId && session.deviceId === record.deviceId,
    );
    const problems: Array<string> = [];
    let closed = 0;
    // A close with shutdown ends every thread's session on the device, as device_close does.
    const [holder] = holders;
    if (holder !== undefined) {
      const result = yield* deps.devices.close(
        { ...target, threadId: holder.threadId, shutdown: true },
        { bestEffort: true },
      );
      closed = result.closed;
      problems.push(
        ...result.notConfirmed
          .filter((entry) => entry.step === "shutdown")
          .map((entry) => entry.reason),
      );
    }
    // No holder, or it closed first: power the device off directly.
    if (closed === 0)
      yield* deps.devices
        .shutdown({ ...target, platform: record.platform })
        .pipe(Effect.catch((error) => Effect.sync(() => void problems.push(error.message))));
    const log = {
      reason,
      ...target,
      name: record.name,
      platform: record.platform,
      threads: holders.map((session) => session.threadId),
      ...detail,
    };
    if (problems.length > 0) {
      // The next idle window tries again rather than every sweep.
      yield* deps.usage.touch(record.hostId, record.deviceId);
      yield* Effect.logWarning("Device auto-close not confirmed; will retry when idle", {
        ...log,
        problems,
      });
      return "not-confirmed" as const;
    }
    // DeviceService forgot the record when it powered the device off.
    yield* Effect.logInfo("Device auto-closed", log);
    return "shutdown" as const;
  });

  /** Rule 1: the turn or task of `threadId` ended. */
  const threadEnded = Effect.fn("DeviceAutoClose.threadEnded")(function* (
    threadId: ThreadId,
    reason: "turn-ended" | "task-ended",
  ) {
    const before = yield* deps.usage.snapshot;
    if (
      !before.booted.some((record) =>
        before.agentThreads.get(deviceKey(record.hostId, record.deviceId))?.has(threadId),
      )
    )
      return [] as ReadonlyArray<DeviceAutoCloseOutcome>;
    const state = yield* deps.devices.list;
    const usage = yield* deps.usage.snapshot;
    const outcomes: Array<DeviceAutoCloseOutcome> = [];
    for (const record of usage.booted) {
      if (!usage.agentThreads.get(deviceKey(record.hostId, record.deviceId))?.has(threadId))
        continue;
      const ours = stillOurs(state, record);
      if (ours === "gone") yield* deps.usage.forgetRecord(record);
      if (ours !== "ours") continue;
      const base = { hostId: record.hostId, deviceId: record.deviceId, reason };
      if (isWatched(usage, record.hostId, record.deviceId)) {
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
          { ...base, threadId, openIn: others.map((session) => session.threadId) },
        );
        outcomes.push({ ...base, action: "released" });
        continue;
      }
      outcomes.push({ ...base, action: yield* powerOff(record, reason, { threadId }) });
    }
    return outcomes as ReadonlyArray<DeviceAutoCloseOutcome>;
  });

  /** Rule 2: devices idle for `idleMs` that no Device panel stream watches. */
  const sweep = Effect.fn("DeviceAutoClose.sweep")(function* () {
    if ((yield* deps.usage.snapshot).booted.length === 0)
      return [] as ReadonlyArray<DeviceAutoCloseOutcome>;
    const state = yield* deps.devices.list;
    const usage = yield* deps.usage.snapshot;
    const now = yield* Clock.currentTimeMillis;
    const outcomes: Array<DeviceAutoCloseOutcome> = [];
    for (const record of usage.booted) {
      const key = deviceKey(record.hostId, record.deviceId);
      const ours = stillOurs(state, record);
      if (ours === "gone") yield* deps.usage.forgetRecord(record);
      if (ours !== "ours") continue;
      let last = Math.max(record.bootedAt, usage.lastTouched.get(key) ?? 0);
      for (const launcher of usage.launchers.get(key) ?? []) {
        last = Math.max(last, (yield* deps.launcherLastUsed(launcher)) ?? 0);
      }
      if (now - last < idleMs) continue;
      const base = { hostId: record.hostId, deviceId: record.deviceId, reason: "idle" as const };
      if (isWatched(usage, record.hostId, record.deviceId)) {
        outcomes.push({ ...base, action: "kept-watched" });
        continue;
      }
      // Used while this sweep ran: not idle after all.
      if (((yield* deps.usage.snapshot).lastTouched.get(key) ?? 0) > last) continue;
      const idleMinutes = Math.floor((now - last) / 60_000);
      outcomes.push({ ...base, action: yield* powerOff(record, "idle", { idleMinutes }) });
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
