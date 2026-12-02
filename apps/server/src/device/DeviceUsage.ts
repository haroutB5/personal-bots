/**
 * Which devices the device tools booted since this server started, when each was last used, and
 * how many Device panel streams watch each device. In memory only: a device booted before a restart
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
  /** The listed name at boot (the AVD or simulator); an Android serial alone is reused by the next emulator. */
  readonly name: string;
  /**
   * The Android boot mark (HostDevice.bootMark) listed when the tools booted it. That is still the
   * previous boot's, as the hub answers before the boot completes; the first new mark is this boot's.
   */
  readonly preBootMark: number | null;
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
  /** Open Device panel streams, by `deviceKey`, or by `hostWatchKey` for a stream that names no device. */
  readonly watchers: ReadonlyMap<string, number>;
}

export interface DeviceUsageApi {
  /** The device tools booted this device (DeviceService.open found it off). */
  readonly booted: (input: Omit<DeviceBootRecord, "bootedAt">) => Effect.Effect<void>;
  /** The device was powered off or is gone: forget it. */
  readonly forget: (hostId: DeviceHostId, deviceId: DeviceId) => Effect.Effect<void>;
  /** Forgets `record` only if it is still the device's record (not one from a later boot). */
  readonly forgetRecord: (record: DeviceBootRecord) => Effect.Effect<void>;
  /**
   * A complete listing of the host's `platforms`: forgets each record whose device it shows off, gone,
   * under another name or booted again since, so an emulator somebody else starts is never ours.
   */
  readonly reconcile: (
    hostId: DeviceHostId,
    platforms: ReadonlyArray<DevicePlatform>,
    devices: ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly booted: boolean;
      readonly bootMark: number | null;
    }>,
    /** When the listing started: a device booted after that may not be in it yet. */
    listedFrom: number,
  ) => Effect.Effect<void>;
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
  /** Counts a Device panel stream on the device (or, naming none, the host) while the scope is open. */
  readonly watch: (
    hostId: DeviceHostId,
    deviceId: string | null,
  ) => Effect.Effect<void, never, Scope.Scope>;
  readonly snapshot: Effect.Effect<DeviceUsageSnapshot>;
}

/**
 * Platforms a host's listing covered in full: not marked incomplete, and with no hub probe error,
 * since a failed `adb devices` lists the AVDs as off rather than failing (DeviceHubOperations.list).
 */
export const completePlatforms = (status: {
  readonly incompletePlatforms?: ReadonlyArray<DevicePlatform> | undefined;
  readonly androidDiscoveryIncomplete?: boolean | undefined;
  readonly detail?: string | undefined;
}): ReadonlyArray<DevicePlatform> =>
  (["ios", "android"] as const).filter((platform) =>
    platform === "android"
      ? !status.androidDiscoveryIncomplete &&
        !status.incompletePlatforms?.includes(platform) &&
        !status.detail?.includes("[android-utils]")
      : !status.incompletePlatforms?.includes(platform) &&
        !status.detail?.includes("[apple-utils]"),
  );

export const deviceKey = (hostId: string, deviceId: string) => `${hostId}\u0000${deviceId}`;
const hostWatchKey = (hostId: string) => `${hostId}\u0000*`;

/** A Device panel stream watches this device, or one on its host that names no device. */
export const isWatched = (usage: DeviceUsageSnapshot, hostId: string, deviceId: string) =>
  (usage.watchers.get(deviceKey(hostId, deviceId)) ?? 0) > 0 ||
  (usage.watchers.get(hostWatchKey(hostId)) ?? 0) > 0;

/** A fresh tracker; the service's default is one per process, shared by everything that reads it. */
export const makeDeviceUsage = (): DeviceUsageApi => {
  const booted = new Map<string, DeviceBootRecord>();
  const lastTouched = new Map<string, number>();
  const bootMarks = new Map<string, number>();
  const launchers = new Map<string, Set<string>>();
  const agentThreads = new Map<string, Set<ThreadId>>();
  const watchers = new Map<string, number>();
  const forget = (key: string) => {
    booted.delete(key);
    bootMarks.delete(key);
    lastTouched.delete(key);
    launchers.delete(key);
    agentThreads.delete(key);
  };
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
          // A new boot: agents that opened an earlier device on this id did not open this one.
          agentThreads.delete(key);
          bootMarks.delete(key);
          booted.set(key, { ...input, bootedAt: now });
          lastTouched.set(key, now);
        }),
      ),
    forget: (hostId, deviceId) => Effect.sync(() => forget(deviceKey(hostId, deviceId))),
    forgetRecord: (record) =>
      Effect.sync(() => {
        const key = deviceKey(record.hostId, record.deviceId);
        if (booted.get(key) === record) forget(key);
      }),
    reconcile: (hostId, platforms, devices, listedFrom) =>
      Effect.sync(() => {
        for (const [key, record] of booted) {
          if (record.hostId !== hostId || !platforms.includes(record.platform)) continue;
          if (record.bootedAt >= listedFrom) continue;
          const device = devices.find((entry) => entry.id === record.deviceId);
          if (device === undefined || !device.booted || device.name !== record.name) {
            forget(key);
            continue;
          }
          // The first new mark is this boot's; any later change is another boot of the AVD.
          const mark = bootMarks.get(key);
          if (mark === undefined) {
            if (device.bootMark !== null && device.bootMark !== record.preBootMark)
              bootMarks.set(key, device.bootMark);
          } else if (device.bootMark !== mark) forget(key);
        }
      }),
    touch: (hostId, deviceId) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          const key = deviceKey(hostId, deviceId);
          if (booted.has(key)) lastTouched.set(key, now);
        }),
      ),
    launcherBound: (hostId, deviceId, launcher) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          const key = deviceKey(hostId, deviceId);
          addTo(launchers, key, launcher);
          if (booted.has(key)) lastTouched.set(key, now);
        }),
      ),
    agentOpened: (input) =>
      Effect.sync(() => {
        const key = deviceKey(input.hostId, input.deviceId);
        if (booted.has(key)) addTo(agentThreads, key, input.threadId);
      }),
    watch: (hostId, deviceId) => {
      const key = deviceId === null ? hostWatchKey(hostId) : deviceKey(hostId, deviceId);
      return Effect.acquireRelease(
        Effect.sync(() => void watchers.set(key, (watchers.get(key) ?? 0) + 1)),
        () =>
          Clock.currentTimeMillis.pipe(
            Effect.map((now) => {
              const left = (watchers.get(key) ?? 1) - 1;
              if (left > 0) return void watchers.set(key, left);
              watchers.delete(key);
              // The panel stopped watching: its 30 idle minutes start now, not at the last command.
              for (const [bootedKey, record] of booted)
                if (record.hostId === hostId && (deviceId === null || record.deviceId === deviceId))
                  lastTouched.set(bootedKey, now);
            }),
          ),
      );
    },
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
