/**
 * The Stats tab's words: every figure the laptop's live feed and the summary
 * have, for this laptop or the app server, as meters, rows and process lines.
 * A figure nobody reported is left out, never shown as 0. Pure, so it is
 * tested without a screen.
 */
import {
  BUSY_PERCENT,
  LOW_DISK_SHARE,
  formatGB,
} from "@hbots/personal-client/computer/systemStats";
import {
  PROVIDER_DISPLAY_NAMES,
  type PerformanceBatteryState,
  type PerformanceGroup,
  type ProviderDriverKind,
} from "@t3tools/contracts";

import { feedIsFresh, type PerformanceFeed } from "./performanceFeed";
import type { MachineExtras, PhoneSystemSummary, ServerAppStatus } from "./serverStats";

export type StatsMachine = "laptop" | "server";

export const HOT_CPU_TEMP_C = 85;
export const HOT_DISK_TEMP_C = 65;
/** Top processes shown under the laptop's figures. */
export const TOP_PROCESSES = 6;

export interface StatsMeter {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly detail: string | null;
  /** How full the bar is, 0-100; null draws no bar. */
  readonly percent: number | null;
  readonly busy: boolean;
}

export interface StatsRow {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly busy: boolean;
}

export interface StatsProcess {
  readonly key: string;
  readonly name: string;
  readonly detail: string;
  readonly cpu: string;
  readonly memory: string;
  readonly busy: boolean;
}

export interface StatsSection {
  readonly key: string;
  readonly title: string;
  readonly rows: ReadonlyArray<StatsRow>;
  /** Per-thread load, 0-100 each: the CPU section's bars. */
  readonly bars?: ReadonlyArray<number>;
  readonly processes?: ReadonlyArray<StatsProcess>;
}

export interface StatsStatus {
  readonly tone: "live" | "waiting" | "stale" | "off";
  readonly text: string;
}

export interface MachineStatsView {
  readonly title: string;
  readonly subtitle: string | null;
  readonly status: StatsStatus;
  readonly meters: ReadonlyArray<StatsMeter>;
  readonly sections: ReadonlyArray<StatsSection>;
  /** Whole-machine CPU percent over the last minutes, oldest first; empty when there is none. */
  readonly history: ReadonlyArray<number>;
  /** Shown in place of the figures when there are none. */
  readonly empty: string | null;
}

const clampPct = (value: number) => Math.min(100, Math.max(0, Math.round(value)));
const pct = (value: number) => `${clampPct(value)}%`;
/** 9.24 -> "9.2", 15.7 -> "16". */
const amount = (value: number) => (value >= 10 ? `${Math.round(value)}` : value.toFixed(1));
const ofGB = (used: number, total: number) => `${amount(used)} of ${amount(total)} GB`;
const temp = (celsius: number) => `${Math.round(celsius)} °C`;
const watts = (value: number) => `${amount(value)} W`;
const rpm = (value: number) => Math.round(value).toLocaleString("en-GB");

/** 93784 s -> "1 d 2 h", 4320 -> "1 h 12 min", 30 -> "under a minute". */
export function formatDuration(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const days = Math.floor(whole / 86_400);
  const hours = Math.floor((whole % 86_400) / 3_600);
  const minutes = Math.floor((whole % 3_600) / 60);
  if (days > 0) return `${days} d ${hours} h`;
  if (hours > 0) return `${hours} h ${minutes} min`;
  if (minutes > 0) return `${minutes} min`;
  return "under a minute";
}

const loadText = (extras: MachineExtras) =>
  extras.load1 === null || extras.load5 === null || extras.load15 === null
    ? null
    : `${extras.load1.toFixed(2)} · ${extras.load5.toFixed(2)} · ${extras.load15.toFixed(2)}`;

const row = (key: string, label: string, value: string | null, busy = false): StatsRow[] =>
  value === null ? [] : [{ key, label, value, busy }];

const section = (
  key: string,
  title: string,
  rows: ReadonlyArray<StatsRow>,
  extra: Pick<StatsSection, "bars" | "processes"> = {},
): StatsSection[] =>
  rows.length === 0 && (extra.processes?.length ?? 0) === 0 ? [] : [{ key, title, rows, ...extra }];

function cpuMeter(cpuPct: number | null, detail: string | null): StatsMeter[] {
  if (cpuPct === null) return [];
  const busy = clampPct(cpuPct) >= BUSY_PERCENT;
  return [
    {
      key: "cpu",
      label: "CPU",
      value: pct(cpuPct),
      detail: detail ?? (busy ? "Busy" : "Load"),
      percent: clampPct(cpuPct),
      busy,
    },
  ];
}

function memoryMeter(used: number | null, total: number | null): StatsMeter[] {
  if (used === null || total === null || total <= 0) return [];
  const share = clampPct((used / total) * 100);
  return [
    {
      key: "memory",
      label: "Memory",
      value: `${used.toFixed(1)} GB`,
      detail: `of ${Math.round(total)} GB`,
      percent: share,
      busy: share >= BUSY_PERCENT,
    },
  ];
}

function diskMeter(free: number | null, total: number | null, label = "Disk"): StatsMeter[] {
  if (free === null) return [];
  const known = total !== null && total > 0;
  return [
    {
      key: "disk",
      label,
      value: formatGB(free),
      detail: "free",
      percent: known ? clampPct(((total - free) / total) * 100) : null,
      busy: known && free / total < LOW_DISK_SHARE,
    },
  ];
}

const diskFreeRow = (free: number | null, total: number | null) =>
  free === null
    ? []
    : row(
        "free",
        "Free",
        total !== null && total > 0 ? `${formatGB(free)} of ${formatGB(total)}` : formatGB(free),
        total !== null && total > 0 && free / total < LOW_DISK_SHARE,
      );

const swapRow = (extras: MachineExtras) =>
  extras.swapUsedGB === null || extras.swapTotalGB === null
    ? []
    : row(
        "swap",
        "Swap",
        ofGB(extras.swapUsedGB, extras.swapTotalGB),
        extras.swapUsedGB / extras.swapTotalGB >= BUSY_PERCENT / 100,
      );

const BATTERY_WORDS: Readonly<Record<PerformanceBatteryState, string | null>> = {
  charging: "Charging",
  discharging: "On battery",
  full: "Full",
  plugged: "Plugged in",
  unknown: null,
};

/** "Claude Code · 3 processes" for a bot, "5 processes" for the rest. */
export function processDetail(group: PerformanceGroup): string {
  const count = `${group.processCount} ${group.processCount === 1 ? "process" : "processes"}`;
  if (group.kind !== "bot" || group.provider === null || group.provider === "") return count;
  const provider =
    group.provider === "claudeAgent"
      ? "Claude Code"
      : (PROVIDER_DISPLAY_NAMES[group.provider as ProviderDriverKind] ?? null);
  return provider === null ? count : `${provider} · ${count}`;
}

const groupFigures = (group: PerformanceGroup) => `${pct(group.cpuPct)} · ${formatGB(group.memGB)}`;

function laptopStatus(feed: PerformanceFeed, now: number): StatsStatus {
  if (feedIsFresh(feed, now)) return { tone: "live", text: "Live" };
  if (feed.status === "down") return { tone: "stale", text: "Reconnecting…" };
  if (feed.latest === null) return { tone: "waiting", text: "Connecting…" };
  return { tone: "stale", text: "Waiting for a reading" };
}

export function laptopStatsView(input: {
  readonly feed: PerformanceFeed;
  readonly summary: PhoneSystemSummary | null;
  readonly now: number;
}): MachineStatsView {
  const { feed, summary, now } = input;
  const sample = feed.latest;
  const slow = feed.slow;
  const statics = feed.statics;
  const extras = summary?.extras ?? null;

  const cpuPct = sample?.cpuPct ?? summary?.cpuPct ?? null;
  const memUsed = sample?.memUsedGB ?? summary?.memUsedGB ?? null;
  const memTotal = sample?.memTotalGB ?? summary?.memTotalGB ?? null;
  const diskFree = slow?.diskFreeGB ?? summary?.diskFreeGB ?? null;
  const diskTotal = slow?.diskTotalGB ?? summary?.diskTotalGB ?? null;
  const clock = sample?.clockGHz ?? null;
  const cpuTemp = sample?.cpuTempC ?? summary?.cpuTempC ?? null;
  const ssdTemp = sample?.ssdC ?? summary?.diskTempC ?? null;

  const meters = [
    ...cpuMeter(cpuPct, clock === null ? null : `${clock.toFixed(1)} GHz`),
    ...memoryMeter(memUsed, memTotal),
    ...diskMeter(diskFree, diskTotal, summary?.diskLabel ?? "Disk"),
  ];

  const cores =
    statics?.pcCores != null && statics.pcThreads != null
      ? `${statics.pcCores} cores · ${statics.pcThreads} threads`
      : statics?.pcThreads != null
        ? `${statics.pcThreads} threads`
        : extras?.cores != null
          ? `${extras.cores} threads`
          : null;
  const fans =
    sample !== null && (sample.fan1Rpm !== null || sample.fan2Rpm !== null)
      ? [sample.fan1Rpm, sample.fan2Rpm].filter((value): value is number => value !== null)
      : (summary?.fans ?? []).map((fan) => fan.rpm);
  const cpu = section(
    "cpu",
    "CPU",
    [
      ...row(
        "use",
        "Use",
        cpuPct === null ? null : pct(cpuPct),
        cpuPct !== null && clampPct(cpuPct) >= BUSY_PERCENT,
      ),
      ...row("processor", "Processor", statics?.pcCpu ?? null),
      ...row("cores", "Cores", cores),
      ...row("clock", "Clock", clock === null ? null : `${clock.toFixed(2)} GHz`),
      ...row("load", "Load (1 · 5 · 15 min)", extras === null ? null : loadText(extras)),
      ...row(
        "temp",
        "Temperature",
        cpuTemp === null ? null : temp(cpuTemp),
        cpuTemp !== null && cpuTemp >= HOT_CPU_TEMP_C,
      ),
      ...row("power", "Power", sample?.powerCpuW == null ? null : watts(sample.powerCpuW)),
      ...row(
        "fans",
        fans.length === 1 ? "Fan" : "Fans",
        fans.length === 0 ? null : `${fans.map(rpm).join(" · ")} rpm`,
      ),
    ],
    sample?.threadPct != null && sample.threadPct.length > 1
      ? { bars: sample.threadPct.map(clampPct) }
      : {},
  );

  const memory = section("memory", "Memory", [
    ...(memUsed !== null && memTotal !== null && memTotal > 0
      ? row(
          "used",
          "Used",
          `${ofGB(memUsed, memTotal)} · ${pct((memUsed / memTotal) * 100)}`,
          clampPct((memUsed / memTotal) * 100) >= BUSY_PERCENT,
        )
      : []),
    ...row("free", "Free", sample?.memFreeGB == null ? null : formatGB(sample.memFreeGB)),
    ...(extras === null ? [] : swapRow(extras)),
    ...row("temp", "Temperature", sample?.ramC == null ? null : temp(sample.ramC)),
  ]);

  const ssdWarn = sample?.ssdWarnC ?? HOT_DISK_TEMP_C;
  const backups =
    slow?.backupsGB == null
      ? null
      : slow.backupsCount == null
        ? formatGB(slow.backupsGB)
        : `${formatGB(slow.backupsGB)} · ${slow.backupsCount} kept`;
  const disk = section("disk", summary?.diskLabel ?? "Disk", [
    ...diskFreeRow(diskFree, diskTotal),
    ...row("active", "Active", sample?.diskActivePct == null ? null : pct(sample.diskActivePct)),
    ...row(
      "read",
      "Read",
      sample?.diskReadMBps == null ? null : `${amount(sample.diskReadMBps)} MB/s`,
    ),
    ...row(
      "write",
      "Write",
      sample?.diskWriteMBps == null ? null : `${amount(sample.diskWriteMBps)} MB/s`,
    ),
    ...row(
      "temp",
      "Temperature",
      ssdTemp === null ? null : temp(ssdTemp),
      ssdTemp !== null && ssdTemp >= ssdWarn,
    ),
    ...row("data", "Bots data", slow?.dataGB == null ? null : formatGB(slow.dataGB)),
    ...row("backups", "Backups", backups),
    ...row("releases", "Releases", slow?.releasesGB == null ? null : formatGB(slow.releasesGB)),
  ]);

  const network =
    sample === null || (sample.netDownMbps === null && sample.netUpMbps === null)
      ? []
      : section("network", "Network", [
          ...row("adapter", "Adapter", sample.netAdapter),
          ...row(
            "down",
            "Download",
            sample.netDownMbps === null ? null : `${amount(sample.netDownMbps)} Mb/s`,
          ),
          ...row(
            "up",
            "Upload",
            sample.netUpMbps === null ? null : `${amount(sample.netUpMbps)} Mb/s`,
          ),
        ]);

  const batteryWords = slow === null ? null : BATTERY_WORDS[slow.batteryState];
  const battery =
    slow === null || slow.batteryPct === null
      ? []
      : section("battery", "Battery", [
          ...row(
            "charge",
            "Charge",
            batteryWords === null
              ? pct(slow.batteryPct)
              : `${pct(slow.batteryPct)} · ${batteryWords}`,
            slow.batteryState === "discharging" && slow.batteryPct <= 15,
          ),
          ...row(
            "left",
            "Time left",
            slow.batteryState === "discharging" && slow.batteryMinutesLeft !== null
              ? formatDuration(slow.batteryMinutesLeft * 60)
              : null,
          ),
          ...row(
            "rate",
            "Rate",
            sample?.batteryRateW == null ? null : watts(Math.abs(sample.batteryRateW)),
          ),
          ...row(
            "health",
            "Health",
            slow.batteryFullWh !== null && slow.batteryDesignWh !== null && slow.batteryDesignWh > 0
              ? `${pct((slow.batteryFullWh / slow.batteryDesignWh) * 100)} · ${Math.round(slow.batteryFullWh)} of ${Math.round(slow.batteryDesignWh)} Wh`
              : null,
          ),
          ...row(
            "draw",
            "Whole laptop",
            sample?.powerPlatformW == null ? null : watts(sample.powerPlatformW),
          ),
        ]);

  const gpu = section("gpu", "Graphics", [
    ...row("name", "Chip", statics?.pcGpu ?? null),
    ...row(
      "use",
      "Use",
      sample?.gpuPct == null
        ? null
        : sample.gpuEngine === null
          ? pct(sample.gpuPct)
          : `${pct(sample.gpuPct)} · ${sample.gpuEngine}`,
    ),
    ...row("power", "Power", sample?.powerGpuW == null ? null : watts(sample.powerGpuW)),
  ]);

  const processes = (feed.groups?.cpu ?? [])
    .slice(0, TOP_PROCESSES)
    .map((group, index): StatsProcess => ({
      key: `${index}:${group.name}`,
      name: group.name,
      detail: processDetail(group),
      cpu: pct(group.cpuPct),
      memory: formatGB(group.memGB),
      busy: clampPct(group.cpuPct) >= BUSY_PERCENT,
    }));
  const top = section("processes", "Top processes", [], { processes });

  const hbotsRows = feed.groups?.hbots ?? null;
  const hbots =
    hbotsRows === null
      ? []
      : section("hbots", "hbots", [
          ...row("server", "Server", groupFigures(hbotsRows.server)),
          ...row("bots", "Bots", groupFigures(hbotsRows.bots)),
          ...row("browser", "Browser", groupFigures(hbotsRows.browser)),
          ...row("total", "Total", groupFigures(hbotsRows.total)),
        ]);

  const uptimeS =
    statics?.pcBootAt != null ? (now - statics.pcBootAt) / 1000 : (extras?.uptimeS ?? null);
  const system = section("system", "System", [
    ...row("model", "Model", statics?.pcModel ?? null),
    ...row("uptime", "Up for", uptimeS === null || uptimeS < 0 ? null : formatDuration(uptimeS)),
    ...row(
      "hbots",
      "hbots",
      statics === null
        ? null
        : `${statics.hbotsVersion ?? "Unknown version"} · up ${formatDuration((now - statics.hbotsStartedAt) / 1000)}`,
    ),
  ]);

  const sections = [
    ...cpu,
    ...memory,
    ...disk,
    ...network,
    ...battery,
    ...gpu,
    ...top,
    ...hbots,
    ...system,
  ];
  const status = laptopStatus(feed, now);
  return {
    title: "This laptop",
    subtitle: statics?.pcModel ?? statics?.pcCpu ?? null,
    status,
    meters,
    sections,
    history: feed.cpuHistory.map(clampPct),
    empty:
      meters.length > 0 || sections.length > 0
        ? null
        : feed.status === "down"
          ? "Can't reach this laptop's stats right now. Trying again…"
          : "Reading this laptop's stats…",
  };
}

const APP_STATUS_WORDS: Readonly<Record<ServerAppStatus, string>> = {
  down: "Down",
  unhealthy: "Unhealthy",
  starting: "Starting",
  unknown: "Status unknown",
};

/** How long the summary may go unanswered (the poller retries every 30 s) before its figures are old. */
export const SUMMARY_STALE_MS = 45_000;

export function serverStatsView(input: {
  readonly summary: PhoneSystemSummary | null;
  /** When the phone last got a summary; null when it never has. */
  readonly summaryAt?: number | null;
  readonly now?: number;
}): MachineStatsView {
  const { summary } = input;
  const old =
    input.summaryAt !== undefined &&
    input.summaryAt !== null &&
    input.now !== undefined &&
    input.now - input.summaryAt >= SUMMARY_STALE_MS;
  const base = { title: "App server", subtitle: null, history: [] } as const;
  if (summary === null) {
    return {
      ...base,
      status: { tone: "waiting", text: "Connecting…" },
      meters: [],
      sections: [],
      empty: "Reading the server's stats…",
    };
  }
  const server = summary.server;
  const apps = summary.serverApps;
  if (server === null && apps === null) {
    return {
      ...base,
      status: { tone: "off", text: "Not set up" },
      meters: [],
      sections: [],
      empty: "This laptop isn't set up to read the app server's stats.",
    };
  }
  const on = server !== null && server.state === "on" ? server : null;
  const extras = on?.extras ?? null;
  const meters =
    on === null
      ? []
      : [
          ...cpuMeter(on.cpuPct, null),
          ...memoryMeter(on.memUsedGB, on.memTotalGB),
          ...diskMeter(on.diskFreeGB, on.diskTotalGB),
        ];
  const cpu =
    on === null
      ? []
      : section("cpu", "CPU", [
          ...row("use", "Use", pct(on.cpuPct), on.cpuPct >= BUSY_PERCENT),
          ...row("cores", "Cores", extras?.cores == null ? null : `${extras.cores} threads`),
          ...row("load", "Load (1 · 5 · 15 min)", extras === null ? null : loadText(extras)),
          ...row(
            "temp",
            "Temperature",
            on.cpuTempC === null ? null : temp(on.cpuTempC),
            on.cpuTempC !== null && on.cpuTempC >= HOT_CPU_TEMP_C,
          ),
        ]);
  const memory =
    on === null
      ? []
      : section("memory", "Memory", [
          ...row(
            "used",
            "Used",
            `${ofGB(on.memUsedGB, on.memTotalGB)} · ${pct(on.memUsedPct)}`,
            on.memUsedPct >= BUSY_PERCENT,
          ),
          ...(extras === null ? [] : swapRow(extras)),
        ]);
  const disk =
    on === null ? [] : section("disk", "Disk", diskFreeRow(on.diskFreeGB, on.diskTotalGB));

  const appRows: StatsRow[] =
    apps === null
      ? []
      : apps.state === "starting"
        ? row("checking", "Coolify", "Checking…")
        : apps.state === "unreachable"
          ? row("unreachable", "Coolify", "Unreachable", true)
          : [
              ...row(
                "apps",
                "Apps",
                `${apps.appsUp} of ${apps.appsTotal} up`,
                apps.appsUp < apps.appsTotal,
              ),
              ...(apps.dbsTotal > 0
                ? row(
                    "dbs",
                    "Databases",
                    `${apps.dbsUp} of ${apps.dbsTotal} up`,
                    apps.dbsUp < apps.dbsTotal,
                  )
                : []),
              ...apps.problems.map((problem, index): StatsRow => ({
                key: `problem:${index}`,
                label: problem.name,
                value: `${problem.kind === "db" ? "Database" : "App"} · ${APP_STATUS_WORDS[problem.status]}`,
                busy: true,
              })),
            ];
  const appSection = section("apps", "Apps", appRows);
  const system =
    extras?.uptimeS == null
      ? []
      : section("system", "System", row("uptime", "Up for", formatDuration(extras.uptimeS)));

  const status: StatsStatus =
    on !== null
      ? old
        ? { tone: "stale", text: "Waiting for a reading" }
        : { tone: "live", text: "Live" }
      : server?.state === "starting"
        ? { tone: "waiting", text: "Connecting…" }
        : server === null
          ? { tone: "off", text: "Apps only" }
          : { tone: "stale", text: "No reading" };
  const sections = [...cpu, ...memory, ...disk, ...appSection, ...system];
  return {
    ...base,
    status,
    meters,
    sections,
    empty:
      meters.length > 0 || sections.length > 0
        ? null
        : server?.state === "starting"
          ? "Connecting to the server…"
          : "No reading from the server yet.",
  };
}

/** Height of the chart drawings' view box; x runs one unit per sample or ten per thread. */
export const CHART_HEIGHT = 100;

/** The CPU history as one filled area, oldest at x = 0; null below two samples. */
export function historyAreaPath(values: ReadonlyArray<number>): string | null {
  if (values.length < 2) return null;
  const y = (value: number) => CHART_HEIGHT - (clampPct(value) / 100) * CHART_HEIGHT;
  const line = values.map((value, index) => `L${index},${y(value)}`).join(" ");
  return `M0,${CHART_HEIGHT} ${line} L${values.length - 1},${CHART_HEIGHT} Z`;
}

/** One bar per thread, 8 wide in a 10-wide slot: the empty tracks, the load, and the busy ones apart. */
export function threadBarPaths(values: ReadonlyArray<number>): {
  readonly width: number;
  readonly track: string;
  readonly load: string;
  readonly busy: string;
} {
  const bar = (index: number, top: number) => `M${index * 10 + 1},${top} h8 V${CHART_HEIGHT} h-8 Z`;
  const load: string[] = [];
  const busy: string[] = [];
  values.forEach((value, index) => {
    const share = Math.max(4, clampPct(value));
    (share >= BUSY_PERCENT ? busy : load).push(bar(index, CHART_HEIGHT - share));
  });
  return {
    width: values.length * 10,
    track: values.map((_, index) => bar(index, 0)).join(" "),
    load: load.join(" "),
    busy: busy.join(" "),
  };
}
