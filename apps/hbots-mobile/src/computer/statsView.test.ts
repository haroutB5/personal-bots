import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_FEED,
  applyPerformanceEvent,
  feedDown,
  type PerformanceFeed,
} from "./performanceFeed";
import { SLOW, STATICS, group, sample } from "./performanceFixtures";
import { parsePhoneSystemSummary, type PhoneSystemSummary } from "./serverStats";
import {
  SUMMARY_STALE_MS,
  formatDuration,
  historyAreaPath,
  threadBarPaths,
  laptopStatsView,
  processDetail,
  serverStatsView,
  type MachineStatsView,
} from "./statsView";

const NOW = 3_000_000;

const summary = (raw: Record<string, unknown> = {}): PhoneSystemSummary =>
  parsePhoneSystemSummary({
    cpuPct: 20,
    memUsedPct: 50,
    memUsedGB: 8,
    memTotalGB: 16,
    diskLabel: null,
    diskFreeGB: 200,
    diskTotalGB: 475,
    cpuTempC: 55,
    diskTempC: 38,
    fans: [{ label: "CPU", rpm: 2500 }],
    uptimeS: 7_200,
    load1: 0.52,
    load5: 0.58,
    load15: 1.25,
    cores: 22,
    swapUsedGB: 0.4,
    swapTotalGB: 8,
    ...raw,
  })!;

const liveFeed = (): PerformanceFeed => {
  let feed = applyPerformanceEvent(
    EMPTY_FEED,
    { kind: "hello", statics: STATICS, slow: SLOW, history: [sample()] },
    NOW,
  );
  feed = applyPerformanceEvent(
    feed,
    {
      kind: "groups",
      groups: {
        t: 2,
        cpu: [
          group({ name: "Ada", kind: "bot", provider: "claudeAgent", processCount: 3, cpuPct: 92 }),
          group({ name: "Brave", processCount: 1 }),
          ...Array.from({ length: 8 }, (_, index) => group({ name: `p${index}` })),
        ],
        mem: [],
        hbots: {
          server: group({ name: "server", cpuPct: 1, memGB: 0.4 }),
          bots: group({ name: "bots", cpuPct: 20, memGB: 2 }),
          browser: group({ name: "browser", cpuPct: 4, memGB: 1.5 }),
          total: group({ name: "total", cpuPct: 25, memGB: 3.9 }),
        },
      },
    },
    NOW,
  );
  return feed;
};

const rowsOf = (view: MachineStatsView, key: string) =>
  Object.fromEntries(
    (view.sections.find((section) => section.key === key)?.rows ?? []).map((row) => [
      row.label,
      row.value,
    ]),
  );

describe("formatDuration", () => {
  it("reads like a person would say it", () => {
    expect(formatDuration(93_784)).toBe("1 d 2 h");
    expect(formatDuration(4_320)).toBe("1 h 12 min");
    expect(formatDuration(600)).toBe("10 min");
    expect(formatDuration(30)).toBe("under a minute");
    expect(formatDuration(-5)).toBe("under a minute");
  });
});

describe("this laptop's stats", () => {
  it("shows every figure the feed and the summary have", () => {
    const view = laptopStatsView({ feed: liveFeed(), summary: summary(), now: NOW + 1_000 });
    expect(view).toMatchObject({
      title: "This laptop",
      subtitle: "ThinkPad X1",
      status: { tone: "live", text: "Live" },
      empty: null,
    });
    expect(view.meters.map((meter) => [meter.label, meter.value, meter.detail])).toEqual([
      ["CPU", "12%", "3.1 GHz"],
      ["Memory", "9.2 GB", "of 16 GB"],
      ["Disk", "238 GB", "free"],
    ]);
    expect(view.sections.map((section) => section.key)).toEqual([
      "cpu",
      "memory",
      "disk",
      "network",
      "battery",
      "gpu",
      "processes",
      "hbots",
      "system",
    ]);
    expect(rowsOf(view, "cpu")).toEqual({
      Use: "12%",
      Processor: "Intel Core Ultra 7 155H",
      Cores: "16 cores · 22 threads",
      Clock: "3.10 GHz",
      "Load (1 · 5 · 15 min)": "0.52 · 0.58 · 1.25",
      Temperature: "62 °C",
      Power: "12 W",
      Fan: "2,812 rpm",
    });
    expect(view.sections[0]!.bars).toEqual([10, 20]);
    expect(view.history).toEqual([12]);
    expect(rowsOf(view, "memory")).toEqual({
      Used: "9.2 of 16 GB · 57%",
      Free: "6.8 GB",
      Swap: "0.4 of 8.0 GB",
    });
    expect(rowsOf(view, "disk")).toEqual({
      Free: "238 GB of 475 GB",
      Active: "3%",
      Read: "1.2 MB/s",
      Write: "0.4 MB/s",
      Temperature: "41 °C",
      "Bots data": "12 GB",
      Backups: "3.4 GB · 12 kept",
      Releases: "1.1 GB",
    });
    expect(rowsOf(view, "network")).toEqual({
      Adapter: "wlan0",
      Download: "12 Mb/s",
      Upload: "1.1 Mb/s",
    });
    expect(rowsOf(view, "battery")).toEqual({
      Charge: "84% · On battery",
      "Time left": "2 h 10 min",
      Rate: "8.2 W",
      Health: "92% · 52 of 57 Wh",
      "Whole laptop": "18 W",
    });
    expect(rowsOf(view, "hbots")).toEqual({
      Server: "1% · 0.4 GB",
      Bots: "20% · 2.0 GB",
      Browser: "4% · 1.5 GB",
      Total: "25% · 3.9 GB",
    });
    expect(rowsOf(view, "system")).toEqual({
      Model: "ThinkPad X1",
      "Up for": "33 min",
      hbots: "1.67.69 · up 16 min",
    });
  });

  it("lists the six busiest processes, naming a bot's runtime", () => {
    const view = laptopStatsView({ feed: liveFeed(), summary: summary(), now: NOW });
    const processes = view.sections.find((section) => section.key === "processes")!.processes!;
    expect(processes).toHaveLength(6);
    expect(processes[0]).toMatchObject({
      name: "Ada",
      detail: "Claude Code · 3 processes",
      cpu: "92%",
      memory: "1.5 GB",
      busy: true,
    });
    expect(processes[1]).toMatchObject({ name: "Brave", detail: "1 process", busy: false });
  });

  it("names no runtime it does not know", () => {
    expect(processDetail(group({ kind: "bot", provider: "something-new", processCount: 2 }))).toBe(
      "2 processes",
    );
  });

  it("falls back to the summary before the feed's first frame", () => {
    const view = laptopStatsView({ feed: EMPTY_FEED, summary: summary(), now: NOW });
    expect(view.status).toEqual({ tone: "waiting", text: "Connecting…" });
    expect(view.meters.map((meter) => meter.value)).toEqual(["20%", "8.0 GB", "200 GB"]);
    expect(rowsOf(view, "cpu")).toEqual({
      Use: "20%",
      Cores: "22 threads",
      "Load (1 · 5 · 15 min)": "0.52 · 0.58 · 1.25",
      Temperature: "55 °C",
      Fan: "2,500 rpm",
    });
    expect(rowsOf(view, "system")).toEqual({ "Up for": "2 h 0 min" });
  });

  it("keeps the last numbers, marked, when the stream drops or goes quiet", () => {
    const feed = liveFeed();
    expect(laptopStatsView({ feed: feedDown(feed), summary: null, now: NOW }).status).toEqual({
      tone: "stale",
      text: "Reconnecting…",
    });
    expect(laptopStatsView({ feed, summary: null, now: NOW + 60_000 }).status).toEqual({
      tone: "stale",
      text: "Waiting for a reading",
    });
  });

  it("says so while it has nothing at all", () => {
    expect(laptopStatsView({ feed: EMPTY_FEED, summary: null, now: NOW }).empty).toBe(
      "Reading this laptop's stats…",
    );
    expect(laptopStatsView({ feed: feedDown(EMPTY_FEED), summary: null, now: NOW }).empty).toBe(
      "Can't reach this laptop's stats right now. Trying again…",
    );
  });

  it("inks hot, full and low figures", () => {
    const hot = applyPerformanceEvent(
      EMPTY_FEED,
      {
        kind: "sample",
        sample: sample({ cpuPct: 97, cpuTempC: 91, memUsedGB: 15.5, ssdC: 72 }),
      },
      NOW,
    );
    const view = laptopStatsView({
      feed: hot,
      summary: summary({ diskFreeGB: 20, diskTotalGB: 475 }),
      now: NOW,
    });
    expect(view.meters.filter((meter) => meter.busy).map((meter) => meter.key)).toEqual([
      "cpu",
      "memory",
      "disk",
    ]);
    const busy = view.sections.flatMap((section) =>
      section.rows.filter((row) => row.busy).map((row) => `${section.key}.${row.key}`),
    );
    expect(busy).toEqual(["cpu.use", "cpu.temp", "memory.used", "disk.free", "disk.temp"]);
  });

  it("leaves out a battery, graphics and network the laptop does not report", () => {
    const bare = applyPerformanceEvent(
      EMPTY_FEED,
      {
        kind: "sample",
        sample: sample({ netDownMbps: null, netUpMbps: null, gpuPct: null, powerGpuW: null }),
      },
      NOW,
    );
    const view = laptopStatsView({ feed: bare, summary: null, now: NOW });
    expect(view.sections.map((section) => section.key)).not.toContain("network");
    expect(view.sections.map((section) => section.key)).not.toContain("battery");
    expect(view.sections.map((section) => section.key)).not.toContain("gpu");
  });
});

describe("the app server's stats", () => {
  const server = {
    state: "on",
    cpuPct: 12,
    memUsedGB: 5.4,
    memTotalGB: 15.3,
    memUsedPct: 36,
    diskFreeGB: 238,
    diskTotalGB: 474.9,
    swapUsedGB: 1,
    swapTotalGB: 8,
    uptimeS: 1_036_800,
    load1: 0.4,
    load5: 0.3,
    load15: 0.25,
    cores: 8,
    cpuTempC: 47,
    ageMs: 1_000,
  };
  const apps = {
    state: "on",
    appsUp: 7,
    appsTotal: 8,
    dbsUp: 1,
    dbsTotal: 1,
    problems: [{ kind: "app", name: "matchday", status: "down" }],
  };

  it("shows the same layout as the laptop with what the server reports", () => {
    const view = serverStatsView({ summary: summary({ server, serverApps: apps }) });
    expect(view).toMatchObject({ title: "App server", status: { tone: "live" }, empty: null });
    expect(view.meters.map((meter) => [meter.label, meter.value])).toEqual([
      ["CPU", "12%"],
      ["Memory", "5.4 GB"],
      ["Disk", "238 GB"],
    ]);
    expect(rowsOf(view, "cpu")).toEqual({
      Use: "12%",
      Cores: "8 threads",
      "Load (1 · 5 · 15 min)": "0.40 · 0.30 · 0.25",
      Temperature: "47 °C",
    });
    expect(rowsOf(view, "memory")).toEqual({ Used: "5.4 of 15 GB · 36%", Swap: "1.0 of 8.0 GB" });
    expect(rowsOf(view, "disk")).toEqual({ Free: "238 GB of 475 GB" });
    expect(rowsOf(view, "apps")).toEqual({
      Apps: "7 of 8 up",
      Databases: "1 of 1 up",
      matchday: "App · Down",
    });
    expect(rowsOf(view, "system")).toEqual({ "Up for": "12 d 0 h" });
  });

  it("shows an older server's figures without the new ones", () => {
    const {
      swapUsedGB: _s,
      swapTotalGB: _t,
      uptimeS: _u,
      load1: _l,
      cores: _c,
      cpuTempC: _p,
      ...old
    } = server;
    const view = serverStatsView({ summary: summary({ server: old }) });
    expect(rowsOf(view, "cpu")).toEqual({ Use: "12%" });
    expect(rowsOf(view, "memory")).toEqual({ Used: "5.4 of 15 GB · 36%" });
    expect(view.sections.map((section) => section.key)).toEqual(["cpu", "memory", "disk"]);
  });

  it("marks the figures old when the summary stops coming", () => {
    const at = 1_000_000;
    const view = (now: number) =>
      serverStatsView({ summary: summary({ server }), summaryAt: at, now }).status;
    expect(view(at + SUMMARY_STALE_MS - 1)).toEqual({ tone: "live", text: "Live" });
    expect(view(at + SUMMARY_STALE_MS)).toEqual({ tone: "stale", text: "Waiting for a reading" });
  });

  it("says when the server is not set up, still connecting, or Coolify is unreachable", () => {
    expect(serverStatsView({ summary: summary() })).toMatchObject({
      status: { tone: "off", text: "Not set up" },
      empty: "This laptop isn't set up to read the app server's stats.",
    });
    expect(serverStatsView({ summary: null })).toMatchObject({
      status: { tone: "waiting" },
      empty: "Reading the server's stats…",
    });
    expect(serverStatsView({ summary: summary({ server: { state: "starting" } }) })).toMatchObject({
      status: { tone: "waiting", text: "Connecting…" },
      empty: "Connecting to the server…",
    });
    const unreachable = serverStatsView({
      summary: summary({ server, serverApps: { state: "unreachable" } }),
    });
    expect(rowsOf(unreachable, "apps")).toEqual({ Coolify: "Unreachable" });
  });
});

describe("the chart drawings", () => {
  it("draws the CPU history as an area over the samples", () => {
    expect(historyAreaPath([])).toBeNull();
    expect(historyAreaPath([40])).toBeNull();
    expect(historyAreaPath([0, 50, 120])).toBe("M0,100 L0,100 L1,50 L2,0 L2,100 Z");
  });

  it("draws one bar per thread, the busy ones apart, never thinner than a sliver", () => {
    expect(threadBarPaths([0, 50, 95])).toEqual({
      width: 30,
      track: "M1,0 h8 V100 h-8 Z M11,0 h8 V100 h-8 Z M21,0 h8 V100 h-8 Z",
      load: "M1,96 h8 V100 h-8 Z M11,50 h8 V100 h-8 Z",
      busy: "M21,5 h8 V100 h-8 Z",
    });
    expect(threadBarPaths([])).toEqual({ width: 0, track: "", load: "", busy: "" });
  });
});
