/**
 * Which devices the device tools booted since this server started, when each was last used, and
 * how many Device panel streams watch each host. In memory only: a device booted before a restart
 * is never auto-closed, as the tracker cannot tell it from one somebody else started.
 */
import type { DeviceHostId, DeviceId, DevicePlatform, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

export interface DeviceBootRecord {
  readonly hostId: DeviceHostId;
  readonly deviceId: DeviceId;
  readonly platform: DevicePlatform;
  /** The thread whose open booted it. */
  readonly threadId: ThreadId;
  readonly bootedAt: number;
}

export interface DeviceUsageSnapshot {
  readonly booted: ReadonlyArray<DeviceBootRecord>;
  /** Last open, screenshot, input or agent-device launcher bind, by `deviceKey`. */
  readonly lastTouched: ReadonlyMap<string, number>;
  /** The agent-device launchers bound to each device, by `deviceKey`. */
  readonly launchers: ReadonlyMap<string, ReadonlySet<string>>;
  /** Threads whose agent opened each device with device_open, by `deviceKey`. */
  readonly agentThreads: ReadonlyMap<string, ReadonlySet<ThreadId>>;
  /** Open Device panel streams per host. */
  readonly watchers: ReadonlyMap<string, number>;
}

export interface DeviceUsageApi {
  /** The device tools booted this device (DeviceService.open found it off). */
  readonly booted: (input: Omit<DeviceBootRecord, "bootedAt">) => Effect.Effect<void>;
  /** The device was powered off or is gone: forget it. */
  readonly forget: (hostId: DeviceHostId, deviceId: DeviceId) => Effect.Effect<void>;
  /** An open, screenshot or input used the device just now. */
  readonly touch: (hostId: DeviceHostId, deviceId: DeviceId) => Effect.Effect<void>;
  readonly launcherBound: (
    hostId: DeviceHostId,
    deviceId: DeviceId,
    launcher: string,
  ) => Effect.Effect<void>;
  /** device_open (an agent, not the panel) opened it for this thread. */
  readonly agentOpened: (input: {
    readonly threadId: ThreadId;
    readonly hostId: DeviceHostId;
    readonly deviceId: DeviceId;
  }) => Effect.Effect<void>;
  /** Counts a Device panel stream on the host for as long as the scope is open. */
  readonly watch: (hostId: DeviceHostId) => Effect.Effect<void, never, Scope.Scope>;
  readonly snapshot: Effect.Effect<DeviceUsageSnapshot>;
}

export const deviceKey = (hostId: string, deviceId: string) => `${hostId}\u0000${deviceId}`;

/** A fresh tracker; the service's default is one per process, shared by everything that reads it. */
export const makeDeviceUsage = (): DeviceUsageApi => {
  const booted = new Map<string, DeviceBootRecord>();
  const lastTouched = new Map<string, number>();
  const launchers = new Map<string, Set<string>>();
  const agentThreads = new Map<string, Set<ThreadId>>();
  const watchers = new Map<string, number>();
  const addTo = <V>(map: Map<string, Set<V>>, key: string, value: V) => {
    const set = map.get(key) ?? new Set<V>();
    set.add(value);
    map.set(key, set);
  };
  return {
    booted: (input) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          const key = deviceKey(input.hostId, input.deviceId);
          booted.set(key, { ...input, bootedAt: now });
          lastTouched.set(key, now);
        }),
      ),
    forget: (hostId, deviceId) =>
      Effect.sync(() => {
        const key = deviceKey(hostId, deviceId);
        booted.delete(key);
        lastTouched.delete(key);
        launchers.delete(key);
        agentThreads.delete(key);
      }),
    touch: (hostId, deviceId) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => void lastTouched.set(deviceKey(hostId, deviceId), now)),
      ),
    launcherBound: (hostId, deviceId, launcher) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          const key = deviceKey(hostId, deviceId);
          addTo(launchers, key, launcher);
          lastTouched.set(key, now);
        }),
      ),
    agentOpened: (input) =>
      Effect.sync(() =>
        addTo(agentThreads, deviceKey(input.hostId, input.deviceId), input.threadId),
      ),
    watch: (hostId) =>
      Effect.acquireRelease(
        Effect.sync(() => void watchers.set(hostId, (watchers.get(hostId) ?? 0) + 1)),
        () =>
          Effect.sync(() => {
            const left = (watchers.get(hostId) ?? 1) - 1;
            if (left > 0) watchers.set(hostId, left);
            else watchers.delete(hostId);
          }),
      ),
    snapshot: Effect.sync(() => ({
      booted: [...booted.values()],
      lastTouched: new Map(lastTouched),
      launchers: new Map([...launchers].map(([key, set]) => [key, new Set(set)])),
      agentThreads: new Map([...agentThreads].map(([key, set]) => [key, new Set(set)])),
      watchers: new Map(watchers),
    })),
  };
};

export class DeviceUsage extends Context.Reference<DeviceUsageApi>("t3/device/DeviceUsage", {
  defaultValue: makeDeviceUsage,
}) {}
