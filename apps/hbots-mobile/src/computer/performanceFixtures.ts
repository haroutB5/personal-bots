/**
 * Feed figures for the Stats tests (performanceFeed, statsView). Tests only:
 * nothing in the app imports this file.
 */
import type {
  PerformanceGroup,
  PerformanceSample,
  PerformanceSlow,
  PerformanceStatics,
} from "@t3tools/contracts";

export function sample(overrides: Partial<PerformanceSample> = {}): PerformanceSample {
  return {
    t: 1,
    cpuPct: 12,
    clockGHz: 3.1,
    threadPct: [10, 20],
    memUsedGB: 9.2,
    memFreeGB: 6.8,
    memTotalGB: 16,
    hbotsPct: 3,
    hbotsGB: 1.2,
    gpuPct: null,
    gpuEngine: null,
    diskActivePct: 3,
    diskReadMBps: 1.2,
    diskWriteMBps: 0.4,
    netDownMbps: 12.3,
    netUpMbps: 1.1,
    netAdapter: "wlan0",
    cpuTempC: 62,
    pCoreC: null,
    eCoreC: null,
    ssdC: 41,
    ssdWarnC: 70,
    ssdCritC: 80,
    ramC: null,
    powerCpuW: 12,
    powerGpuW: null,
    powerPlatformW: 18,
    batteryRateW: -8.2,
    fan1Rpm: 2812,
    fan2Rpm: null,
    fanStatus: "ok",
    lhm: "ok",
    fans: "ok",
    ...overrides,
  };
}

export const SLOW: PerformanceSlow = {
  t: 1,
  batteryPct: 84,
  batteryState: "discharging",
  batteryMinutesLeft: 130,
  batteryDesignWh: 57,
  batteryFullWh: 52.4,
  diskTotalGB: 475,
  diskFreeGB: 238,
  dataGB: 12,
  backupsGB: 3.4,
  backupsCount: 12,
  releasesGB: 1.1,
};

export const STATICS: PerformanceStatics = {
  pcModel: "ThinkPad X1",
  pcCpu: "Intel Core Ultra 7 155H",
  pcCores: 16,
  pcThreads: 22,
  pcGpu: "Intel Graphics",
  ramGB: 32,
  pcBootAt: 1_000_000,
  hbotsVersion: "1.67.69",
  hbotsStartedAt: 2_000_000,
};

export const group = (overrides: Partial<PerformanceGroup> = {}): PerformanceGroup => ({
  name: "Brave",
  kind: "app",
  botId: null,
  provider: null,
  processCount: 5,
  cpuPct: 4,
  memGB: 1.5,
  ...overrides,
});
