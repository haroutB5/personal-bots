/**
 * Powers off devices the tools booted: when the turn or task whose agent opened one ends, and after
 * 30 idle minutes. Never one the tools did not boot, nor while a Device panel stream watches it;
 * if another thread still has it open, only the ended thread's claim goes. Each close is logged.
 */
import type { DeviceHostId, DeviceServiceState, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type * as DeviceService from "./DeviceService.ts";
import {
  completePlatforms,
  type DeviceBootRecord,
  type DeviceUsageApi,
  type DeviceUsageSnapshot,
  deviceKey,
  isWatched,
} from "./DeviceUsage.ts";

export const DEVICE_IDLE_CLOSE_MS = 30 * 60_000;
export const DEVICE_IDLE_SWEEP_MS = 60_000;

export type DeviceAutoCloseReason = "turn-ended" | "task-ended" | "idle";

type Devices = Pick<
  DeviceService.DeviceService["Service"],
  "refreshRunning" | "state" | "close" | "shutdown"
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

interface Listing {
  readonly state: DeviceServiceState;
  readonly refreshed: ReadonlySet<DeviceHostId>;
  /** When the listing started. */
  readonly from: number;
}

/**
 * Whether a fresh listing still shows the record's device: "ours" when booted under the recorded
 * name (DeviceUsage.reconcile already dropped a record whose Android boot mark changed), "gone"
 * when off, missing or renamed, and "unknown" when the host was not listed just now, its listing
 * of the platform was incomplete, or the device booted after the listing started.
 */
const stillOurs = (listing: Listing, record: DeviceBootRecord) => {
  const status = listing.state.hostStatuses[record.hostId];
  if (
    !listing.refreshed.has(record.hostId) ||
    status?.status !== "ready" ||
    !completePlatforms(status).includes(record.platform) ||
    record.bootedAt >= listing.from
  )
    return "unknown" as const;
  const device = listing.state.devices.find(
    (entry) => entry.hostId === record.hostId && entry.id === record.deviceId,
  );
  return device !== undefined && device.booted && device.name === record.name
    ? ("ours" as const)
    : ("gone" as const);
};

export const makeDeviceAutoClose = (deps: DeviceAutoCloseDeps) => {
  const idleMs = deps.idleMs ?? DEVICE_IDLE_CLOSE_MS;
  // One decision at a time: a turn end and a sweep never act on the same device together.
  const lock = Semaphore.makeUnsafe(1);

  const list = Effect.fn("DeviceAutoClose.list")(function* (
    records: ReadonlyArray<DeviceBootRecord>,
  ) {
    const from = yield* Clock.currentTimeMillis;
    const { state, refreshed } = yield* deps.devices.refreshRunning(
      records.map((record) => record.hostId),
    );
    return { state, refreshed, from } satisfies Listing;
  });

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
      const result = yield* deps.devices
        .close({ ...target, threadId: holder.threadId, shutdown: true }, { bestEffort: true })
        .pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              problems.push(error.message);
              return null;
            }),
          ),
        );
      if (result !== null) {
        closed = result.closed;
        problems.push(
          ...result.notConfirmed
            .filter((entry) => entry.step === "shutdown")
            .map((entry) => entry.reason),
        );
      }
    }
    // No holder, or it closed first: power the device off directly.
    if (closed === 0 && problems.length === 0)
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

  /** Rule 1: the turn or task of `threadId` ended at `endedAt`. */
  const threadEnded = Effect.fn("DeviceAutoClose.threadEnded")(function* (
    threadId: ThreadId,
    reason: "turn-ended" | "task-ended",
    endedAt: number,
  ) {
    const opened = (usage: DeviceUsageSnapshot) =>
      usage.booted.filter((record) =>
        usage.agentThreads.get(deviceKey(record.hostId, record.deviceId))?.has(threadId),
      );
    const before = opened(yield* deps.usage.snapshot);
    if (before.length === 0) return [] as ReadonlyArray<DeviceAutoCloseOutcome>;
    const listing = yield* list(before);
    const usage = yield* deps.usage.snapshot;
    const outcomes: Array<DeviceAutoCloseOutcome> = [];
    for (const record of opened(usage)) {
      const ours = stillOurs(listing, record);
      if (ours === "gone") yield* deps.usage.forgetRecord(record);
      if (ours !== "ours") continue;
      // Used after the turn ended: the thread's next turn already has it.
      if ((usage.lastTouched.get(deviceKey(record.hostId, record.deviceId)) ?? 0) > endedAt)
        continue;
      const base = { hostId: record.hostId, deviceId: record.deviceId, reason };
      if (isWatched(usage, record.hostId, record.deviceId)) {
        yield* Effect.logInfo("Device auto-close skipped: the Device panel is watching", {
          ...base,
          threadId,
        });
        outcomes.push({ ...base, action: "kept-watched" });
        continue;
      }
      const others = (yield* deps.devices.state).sessions.filter(
        (session) =>
          session.hostId === record.hostId &&
          session.deviceId === record.deviceId &&
          session.threadId !== threadId,
      );
      if (others.length > 0) {
        const released = yield* deps.devices
          .close(
            { threadId, hostId: record.hostId, deviceId: record.deviceId },
            { bestEffort: true },
          )
          .pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning("Device auto-close could not release this thread's claim", {
                ...base,
                threadId,
                problem: error.message,
              }).pipe(Effect.as(false)),
            ),
          );
        if (!released) {
          outcomes.push({ ...base, action: "not-confirmed" });
          continue;
        }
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
    const before = (yield* deps.usage.snapshot).booted;
    if (before.length === 0) return [] as ReadonlyArray<DeviceAutoCloseOutcome>;
    const listing = yield* list(before);
    const usage = yield* deps.usage.snapshot;
    const now = yield* Clock.currentTimeMillis;
    const outcomes: Array<DeviceAutoCloseOutcome> = [];
    for (const record of usage.booted) {
      const key = deviceKey(record.hostId, record.deviceId);
      const ours = stillOurs(listing, record);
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
      // Used, watched, closed or booted again while this sweep ran: leave it for the next one.
      const latest = yield* deps.usage.snapshot;
      if (
        !latest.booted.includes(record) ||
        (latest.lastTouched.get(key) ?? 0) > last ||
        isWatched(latest, record.hostId, record.deviceId)
      )
        continue;
      const idleMinutes = Math.floor((now - last) / 60_000);
      outcomes.push({ ...base, action: yield* powerOff(record, "idle", { idleMinutes }) });
    }
    return outcomes as ReadonlyArray<DeviceAutoCloseOutcome>;
  });

  // A failed close must not stop the reactor; the next end or sweep tries again.
  const logged = <A>(self: Effect.Effect<ReadonlyArray<A>, unknown>, what: string) =>
    lock
      .withPermit(self)
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`Device auto-close ${what} failed`, { cause }).pipe(
            Effect.as([] as ReadonlyArray<A>),
          ),
        ),
      );

  return {
    threadEnded: (threadId: ThreadId, reason: "turn-ended" | "task-ended", endedAt: number) =>
      logged(threadEnded(threadId, reason, endedAt), reason),
    sweep: () => logged(sweep(), "idle sweep"),
  };
};
