// @effect-diagnostics nodeBuiltinImport:off - Effect FileSystem has no statfs (free space), and uptime and load come from node:os.
/**
 * `GET /api/personal/performance/summary`: the PC's CPU, RAM and disk in one
 * small answer, for the line under the Bots page header (web
 * features/personal/SystemStatsLine.tsx).
 *
 * Signed-in only, the same session check as the other personal routes. It
 * never starts the Performance tab's sampler: CPU and RAM come from
 * HostResources (two `os.cpus()` readings 200 ms apart, cached 5 s for every
 * caller), and the disk from one `statfs` of the drive the server's data lives
 * on, cached a minute. A phone and a desktop polling together cost one reading.
 *
 * Two optional keys describe the app server (the Coolify box):
 * - `server` (serverStats.ts), present only when
 *   T3CODE_PERSONAL_SERVER_STATS_HOST is set: its CPU, RAM and free disk,
 *   read from memory; the route never waits on ssh.
 * - `serverApps` (coolifyHealth.ts), present only when
 *   T3CODE_PERSONAL_COOLIFY_URL is set: app and database health from the
 *   Coolify API, read from memory; a fetch round (at most once a minute) runs
 *   apart from the request. The Coolify token is read by the server for that
 *   round only and never appears in this answer.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { ServerConfig } from "../../config.ts";
import { HostResources } from "../../resourceTelemetry/HostResources.ts";
import { authenticatePersonalRoute, personalRouteAuthResponses } from "../browser/routes.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as PersonalSecretRepository from "../secrets/PersonalSecretRepository.ts";
import { readSavedSecretValue } from "../secrets/savedSecretValue.ts";
import {
  COOLIFY_TOKEN_SECRET_NAME,
  makeLiveCoolifyHealthReader,
  type CoolifyHealthReader,
  type CoolifyHealthWire,
} from "./coolifyHealth.ts";
import {
  makeLiveServerStatsReader,
  type ServerStatsReader,
  type ServerStatsWire,
} from "./serverStats.ts";
import { makeHostSensorReader, type HostSensors } from "./hostSensors.ts";

export const PERSONAL_SYSTEM_SUMMARY_PATH = "/api/personal/performance/summary";

/** Free space moves slowly; one statfs a minute is plenty. */
export const DISK_CACHE_MS = 60_000;
/** `/sys` sensor files are cheap but not free; the card does not need them fresher. */
export const SENSOR_CACHE_MS = 5_000;

const GB = 1024 ** 3;

export interface SystemSummary {
  /** Whole machine, 0-100, or null before a reading. */
  readonly cpuPct: number | null;
  readonly memUsedPct: number | null;
  readonly memUsedGB: number | null;
  readonly memTotalGB: number | null;
  /** The drive holding the server's data, e.g. "C:". */
  readonly diskLabel: string | null;
  readonly diskFreeGB: number | null;
  readonly diskTotalGB: number | null;
  readonly cpuTempC: number | null;
  readonly diskTempC: number | null;
  readonly fans: ReadonlyArray<{ readonly label: string; readonly rpm: number }>;
}

/** Uptime, load and swap, as `top` shows them beside CPU and memory. Null where the host has none. */
export interface HostExtras {
  readonly uptimeS: number | null;
  readonly load1: number | null;
  readonly load5: number | null;
  readonly load15: number | null;
  readonly cores: number | null;
  /** Null when the host has no swap. */
  readonly swapUsedGB: number | null;
  readonly swapTotalGB: number | null;
}

/** The answer body: an absent `server` or `serverApps` key means that part is not configured. */
export type SystemSummaryBody = SystemSummary &
  HostExtras & {
    readonly server?: ServerStatsWire | null;
    readonly serverApps?: CoolifyHealthWire | null;
  };

interface DiskReading {
  readonly label: string;
  readonly freeGB: number;
  readonly totalGB: number;
}

const round1 = (value: number) => Math.round(value * 10) / 10;

const SWAP_TOTAL = /^SwapTotal:\s+(\d+)\s+kB$/m;
const SWAP_FREE = /^SwapFree:\s+(\d+)\s+kB$/m;
const round2 = (value: number) => Math.round(value * 100) / 100;

/** Load averages mean nothing on Windows (node reports zeros) and swap is read from Linux's meminfo. */
export function hostExtrasFrom(input: {
  readonly linux: boolean;
  readonly uptimeS: number;
  readonly loadavg: ReadonlyArray<number>;
  readonly cores: number;
  readonly meminfo: string | null;
}): HostExtras {
  const kb = (pattern: RegExp): number | null => {
    const digits = input.meminfo === null ? undefined : pattern.exec(input.meminfo)?.[1];
    return digits === undefined ? null : Number(digits);
  };
  const swapTotal = input.linux ? kb(SWAP_TOTAL) : null;
  const swapFree = input.linux ? kb(SWAP_FREE) : null;
  const swap =
    swapTotal !== null && swapFree !== null && swapTotal > 0
      ? { total: swapTotal, used: swapTotal - Math.min(swapFree, swapTotal) }
      : null;
  const [l1, l5, l15] = input.loadavg;
  const load =
    input.linux &&
    [l1, l5, l15].every((value) => value !== undefined && Number.isFinite(value) && value >= 0)
      ? [round2(l1!), round2(l5!), round2(l15!)]
      : null;
  return {
    uptimeS: Number.isFinite(input.uptimeS) && input.uptimeS > 0 ? Math.floor(input.uptimeS) : null,
    load1: load?.[0] ?? null,
    load5: load?.[1] ?? null,
    load15: load?.[2] ?? null,
    cores: Number.isInteger(input.cores) && input.cores > 0 ? input.cores : null,
    swapUsedGB: swap === null ? null : round1((swap.used * 1024) / GB),
    swapTotalGB: swap === null ? null : round1((swap.total * 1024) / GB),
  };
}

const IS_LINUX = process.platform === "linux";

const readMeminfo = Effect.tryPromise(() => NodeFSP.readFile("/proc/meminfo", "utf8")).pipe(
  Effect.timeout("2 seconds"),
  Effect.orElseSucceed(() => null),
);

/** "C:\\" -> "C:", "/" -> "/". */
export function diskLabelOf(root: string): string {
  const drive = /^([A-Za-z]:)[\\/]?$/.exec(root)?.[1];
  return drive ? drive.toUpperCase() : root;
}

export function systemSummaryFrom(input: {
  readonly cpuUtilization: number | null;
  readonly availableMemoryBytes: number;
  readonly totalMemoryBytes: number;
  readonly disk: DiskReading | null;
  readonly sensors: HostSensors;
}): SystemSummary {
  const total = input.totalMemoryBytes;
  const used = Math.max(0, total - input.availableMemoryBytes);
  return {
    cpuPct: input.cpuUtilization === null ? null : Math.round(input.cpuUtilization * 100),
    memUsedPct: total > 0 ? Math.round((used / total) * 100) : null,
    memUsedGB: total > 0 ? round1(used / GB) : null,
    memTotalGB: total > 0 ? round1(total / GB) : null,
    diskLabel: input.disk?.label ?? null,
    diskFreeGB: input.disk?.freeGB ?? null,
    diskTotalGB: input.disk?.totalGB ?? null,
    cpuTempC: input.sensors.cpuTempC,
    diskTempC: input.sensors.diskTempC,
    fans: input.sensors.fans,
  };
}

const readDisk = (root: string) =>
  Effect.tryPromise(() => NodeFSP.statfs(root)).pipe(
    Effect.map((stats): DiskReading => ({
      label: diskLabelOf(root),
      freeGB: round1((stats.bavail * stats.bsize) / GB),
      totalGB: round1((stats.blocks * stats.bsize) / GB),
    })),
    Effect.timeout("2 seconds"),
    Effect.orElseSucceed(() => null),
  );

const HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

export const makePersonalSystemSummaryRouteLayer = (
  options: {
    readonly diskCacheMs?: number;
    readonly sensorCacheMs?: number;
    /** Tests pass fakes; the server builds the real ones from the environment. */
    readonly serverStats?: ServerStatsReader;
    readonly serverApps?: CoolifyHealthReader;
  } = {},
) => {
  const diskCacheMs = options.diskCacheMs ?? DISK_CACHE_MS;
  const sensorCacheMs = options.sensorCacheMs ?? SENSOR_CACHE_MS;
  let diskAt: number | null = null;
  let disk: DiskReading | null = null;
  let meminfoAt: number | null = null;
  let meminfo: string | null = null;
  const sensorReader = makeHostSensorReader({ staleAfterMs: sensorCacheMs });
  // Warm the cache at startup so the first phone poll already has a reading.
  sensorReader.revalidate(0);
  const performanceLog = (line: string) => console.log(`[performance] ${line}`);
  const serverStats = options.serverStats ?? makeLiveServerStatsReader(process.env, performanceLog);
  const serverApps = options.serverApps ?? makeLiveCoolifyHealthReader(process.env, performanceLog);

  const route = HttpRouter.add(
    "GET",
    PERSONAL_SYSTEM_SUMMARY_PATH,
    Effect.gen(function* () {
      // Authenticate before anything else so an anonymous probe learns nothing.
      yield* authenticatePersonalRoute(AuthOrchestrationReadScope);
      const nowMs = yield* Clock.currentTimeMillis;
      if (diskAt === null || nowMs - diskAt >= diskCacheMs) {
        const config = yield* Effect.serviceOption(ServerConfig);
        const path = yield* Path.Path;
        const baseDir = config._tag === "Some" ? config.value.baseDir : ".";
        disk = yield* readDisk(path.parse(path.resolve(baseDir)).root);
        diskAt = nowMs;
      }
      if (IS_LINUX && (meminfoAt === null || nowMs - meminfoAt >= sensorCacheMs)) {
        meminfo = yield* readMeminfo;
        meminfoAt = nowMs;
      }
      // Serve the last reading and let a stale cache refresh in the background;
      // a request never waits on `/sys`.
      sensorReader.revalidate(nowMs);
      const sensors: HostSensors = sensorReader.current();
      // Synchronous and memory-only: the ssh link and the Coolify round live apart.
      serverStats.touch(nowMs);
      if (serverApps.enabled) {
        const store = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
        const rows = yield* Effect.serviceOption(PersonalSecretRepository.PersonalSecretRepository);
        serverApps.touch(nowMs, () =>
          Option.isSome(store) && Option.isSome(rows)
            ? Effect.runPromise(
                readSavedSecretValue(COOLIFY_TOKEN_SECRET_NAME).pipe(
                  Effect.provideService(ServerSecretStore.ServerSecretStore, store.value),
                  Effect.provideService(
                    PersonalSecretRepository.PersonalSecretRepository,
                    rows.value,
                  ),
                  Effect.map(Option.getOrNull),
                ),
              )
            : Promise.resolve(null),
        );
      }
      const host = yield* (yield* HostResources).read;
      const summary = systemSummaryFrom({
        cpuUtilization: host.cpuUtilization,
        availableMemoryBytes: host.availableMemoryBytes,
        totalMemoryBytes: host.totalMemoryBytes,
        disk,
        sensors,
      });
      const extras = hostExtrasFrom({
        linux: IS_LINUX,
        uptimeS: NodeOS.uptime(),
        loadavg: NodeOS.loadavg(),
        cores: NodeOS.availableParallelism(),
        meminfo,
      });
      const body: SystemSummaryBody = {
        ...summary,
        ...extras,
        ...(serverStats.enabled ? { server: serverStats.current(nowMs) } : {}),
        ...(serverApps.enabled ? { serverApps: serverApps.current(nowMs) } : {}),
      };
      return yield* HttpServerResponse.json(body, { headers: HEADERS }).pipe(
        Effect.orElseSucceed(() =>
          HttpServerResponse.text("Internal Server Error", { status: 500 }),
        ),
      );
    }).pipe(Effect.catchTags(personalRouteAuthResponses)),
  );
  // The ssh child ends with the server's scope, not only with the 30 s idle rule.
  return Layer.merge(
    route,
    Layer.effectDiscard(Effect.addFinalizer(() => Effect.sync(() => serverStats.stop()))),
  );
};

export const personalSystemSummaryRouteLayer = makePersonalSystemSummaryRouteLayer();
