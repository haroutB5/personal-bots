// @effect-diagnostics globalTimers:off -- the staleness clock is a plain interval the effect clears.
import { memo, useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import Svg, { Path } from "react-native-svg";

import type { NativePersonal } from "../personal/nativePersonalClient";
import { tokens } from "../shell/tokens";
import { IconDeviceLaptop, IconServer } from "../ui/icons";
import type { PhoneSystemSummary } from "./serverStats";
import {
  CHART_HEIGHT,
  historyAreaPath,
  laptopStatsView,
  serverStatsView,
  threadBarPaths,
  type MachineStatsView,
  type StatsMachine,
  type StatsMeter,
  type StatsSection,
  type StatsStatus,
} from "./statsView";
import { usePerformanceFeed } from "./usePerformanceFeed";
import { useSystemSummary } from "./useSystemSummary";

const CLOCK_MS = 2_000;

const MACHINES: ReadonlyArray<{ readonly key: StatsMachine; readonly label: string }> = [
  { key: "laptop", label: "This laptop" },
  { key: "server", label: "App server" },
];

/** Re-renders every `ms` while enabled, so "Live" turns old when samples stop. */
function useClock(enabled: boolean, ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [enabled, ms]);
  return now;
}

/**
 * The Computer page's Stats tab: every figure for this laptop (the live
 * performance stream, open only while this shows the laptop on screen) or the
 * app server (the 10 s summary), in one layout.
 */
export const ComputerStatsView = memo(function ComputerStatsView({
  native,
  machine,
  onMachine,
  active,
}: {
  readonly native: NativePersonal;
  readonly machine: StatsMachine;
  readonly onMachine: (machine: StatsMachine) => void;
  /** The tab is focused and the app in the foreground. */
  readonly active: boolean;
}) {
  const summary = useSystemSummary(native);
  const feed = usePerformanceFeed(native.openPerformanceStream, active && machine === "laptop");
  const now = useClock(active, CLOCK_MS);
  // When the summary last changed: the poller keeps the last one when a read fails.
  const [seen, setSeen] = useState<{
    readonly summary: PhoneSystemSummary | null;
    readonly at: number | null;
  }>({ summary, at: summary === null ? null : now });
  if (seen.summary !== summary) setSeen({ summary, at: summary === null ? null : now });
  const view =
    machine === "laptop"
      ? laptopStatsView({ feed, summary, now })
      : serverStatsView({ summary, summaryAt: seen.at, now });

  return (
    <View style={styles.wrap}>
      <View style={styles.machineTrack} accessibilityRole="tablist">
        {MACHINES.map((item) => {
          const selected = item.key === machine;
          const Icon = item.key === "laptop" ? IconDeviceLaptop : IconServer;
          return (
            <Pressable
              key={item.key}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              onPress={() => onMachine(item.key)}
              style={[styles.machineTab, selected ? styles.machineTabActive : null]}
            >
              <Icon size={16} color={selected ? tokens.text : tokens.textSecondary} />
              <Text
                style={[styles.machineText, selected ? styles.machineTextActive : null]}
                numberOfLines={1}
                maxFontSizeMultiplier={1.2}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <MachineCard view={view} />
      {view.sections.map((section) => (
        <SectionCard key={section.key} section={section} />
      ))}
      {view.empty === null ? (
        <Text style={styles.footnote} maxFontSizeMultiplier={1.3}>
          {machine === "laptop"
            ? "Updates every 2 seconds while you watch."
            : "Updates every 10 seconds."}
        </Text>
      ) : null}
    </View>
  );
});

function statusColor(status: StatsStatus): string {
  switch (status.tone) {
    case "live":
      return tokens.working;
    case "stale":
      return tokens.needs;
    default:
      return tokens.textTertiary;
  }
}

function MachineCard({ view }: { readonly view: MachineStatsView }) {
  return (
    <View style={styles.card}>
      <View style={styles.cardHeader}>
        <View style={styles.cardHeading}>
          <Text style={styles.machineTitle} numberOfLines={1} maxFontSizeMultiplier={1.3}>
            {view.title}
          </Text>
          {view.subtitle === null ? null : (
            <Text style={styles.machineSubtitle} numberOfLines={1} maxFontSizeMultiplier={1.3}>
              {view.subtitle}
            </Text>
          )}
        </View>
        <View style={styles.statusChip} accessibilityLabel={`Status: ${view.status.text}`}>
          <View style={[styles.statusDot, { backgroundColor: statusColor(view.status) }]} />
          <Text style={styles.statusText} numberOfLines={1} maxFontSizeMultiplier={1.2}>
            {view.status.text}
          </Text>
        </View>
      </View>

      {view.meters.length > 0 ? (
        <View style={styles.tilesRow}>
          {view.meters.map((meter) => (
            <MeterTile key={meter.key} meter={meter} />
          ))}
        </View>
      ) : null}

      {view.history.length >= 2 ? <HistoryStrip history={view.history} /> : null}

      {view.empty === null ? null : (
        <Text style={styles.empty} maxFontSizeMultiplier={1.4}>
          {view.empty}
        </Text>
      )}
    </View>
  );
}

function MeterTile({ meter }: { readonly meter: StatsMeter }) {
  return (
    <View style={styles.tile}>
      <Text style={styles.tileLabel} numberOfLines={1} maxFontSizeMultiplier={1.2}>
        {meter.label}
      </Text>
      <Text
        style={[styles.tileValue, meter.busy ? styles.busy : null]}
        numberOfLines={1}
        maxFontSizeMultiplier={1.2}
      >
        {meter.value}
      </Text>
      {meter.detail === null ? null : (
        <Text style={styles.tileDetail} numberOfLines={1} maxFontSizeMultiplier={1.2}>
          {meter.detail}
        </Text>
      )}
      {meter.percent === null ? null : (
        <View style={styles.meterTrack}>
          <View
            style={[
              styles.meterFill,
              {
                width: `${meter.percent > 0 ? Math.max(4, meter.percent) : 0}%`,
                backgroundColor: meter.busy ? tokens.needs : tokens.working,
              },
            ]}
          />
        </View>
      )}
    </View>
  );
}

function HistoryStrip({ history }: { readonly history: ReadonlyArray<number> }) {
  const minutes = Math.max(1, Math.round((history.length * 2) / 60));
  const area = historyAreaPath(history);
  return (
    <View style={styles.history}>
      <Text style={styles.caption} maxFontSizeMultiplier={1.2}>
        {`CPU, last ${minutes} min`}
      </Text>
      <View
        style={styles.historyChart}
        accessible
        accessibilityLabel={`CPU over the last ${minutes} minutes, now ${history.at(-1) ?? 0}%`}
      >
        {area === null ? null : (
          <Svg
            width="100%"
            height="100%"
            viewBox={`0 0 ${history.length - 1} ${CHART_HEIGHT}`}
            preserveAspectRatio="none"
          >
            <Path d={area} fill={tokens.working} fillOpacity={0.55} />
          </Svg>
        )}
      </View>
    </View>
  );
}

function SectionCard({ section }: { readonly section: StatsSection }) {
  const bars = section.bars ?? [];
  const threads = threadBarPaths(bars);
  const processes = section.processes ?? [];
  return (
    <View style={styles.card}>
      <Text style={styles.sectionTitle} maxFontSizeMultiplier={1.3}>
        {section.title}
      </Text>
      {bars.length > 0 ? (
        <View style={styles.threads}>
          <Text style={styles.caption} maxFontSizeMultiplier={1.2}>
            {`Each of ${bars.length} threads`}
          </Text>
          <View style={styles.threadChart}>
            <Svg
              width="100%"
              height="100%"
              viewBox={`0 0 ${threads.width} ${CHART_HEIGHT}`}
              preserveAspectRatio="none"
            >
              <Path d={threads.track} fill={tokens.raised} />
              {threads.load === "" ? null : <Path d={threads.load} fill={tokens.working} />}
              {threads.busy === "" ? null : <Path d={threads.busy} fill={tokens.needs} />}
            </Svg>
          </View>
        </View>
      ) : null}
      {section.rows.map((row) => (
        <View key={row.key} style={styles.row}>
          <Text style={styles.rowLabel} numberOfLines={1} maxFontSizeMultiplier={1.3}>
            {row.label}
          </Text>
          <Text
            style={[styles.rowValue, row.busy ? styles.busy : null]}
            numberOfLines={1}
            maxFontSizeMultiplier={1.3}
          >
            {row.value}
          </Text>
        </View>
      ))}
      {processes.length > 0 ? (
        <View style={styles.processes}>
          <View style={styles.processHead}>
            <Text style={[styles.caption, styles.processName]}>Process</Text>
            <Text style={[styles.caption, styles.processFigure]}>CPU</Text>
            <Text style={[styles.caption, styles.processFigure]}>Memory</Text>
          </View>
          {processes.map((process) => (
            <View key={process.key} style={styles.processRow}>
              <View style={styles.processName}>
                <Text style={styles.processTitle} numberOfLines={1} maxFontSizeMultiplier={1.3}>
                  {process.name}
                </Text>
                <Text style={styles.processDetail} numberOfLines={1} maxFontSizeMultiplier={1.3}>
                  {process.detail}
                </Text>
              </View>
              <Text
                style={[styles.processFigure, styles.figure, process.busy ? styles.busy : null]}
                numberOfLines={1}
                maxFontSizeMultiplier={1.2}
              >
                {process.cpu}
              </Text>
              <Text
                style={[styles.processFigure, styles.figure]}
                numberOfLines={1}
                maxFontSizeMultiplier={1.2}
              >
                {process.memory}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 12 },
  machineTrack: {
    flexDirection: "row",
    height: 44,
    borderRadius: 12,
    backgroundColor: tokens.fillMuted,
    padding: 3,
    gap: 3,
  },
  machineTab: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    borderRadius: 9,
    paddingHorizontal: 6,
  },
  machineTabActive: {
    backgroundColor: tokens.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
  },
  machineText: { color: tokens.textSecondary, fontSize: 14, fontWeight: "500", flexShrink: 1 },
  machineTextActive: { color: tokens.text, fontWeight: "600" },
  card: {
    backgroundColor: tokens.surface,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 10,
  },
  cardHeader: { flexDirection: "row", alignItems: "center", gap: 10 },
  cardHeading: { flex: 1, minWidth: 0, gap: 1 },
  machineTitle: { color: tokens.text, fontSize: 16, fontWeight: "700" },
  machineSubtitle: { color: tokens.textSecondary, fontSize: 12 },
  statusChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
    backgroundColor: tokens.fillMuted,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    flexShrink: 0,
  },
  statusDot: { width: 7, height: 7, borderRadius: 4 },
  statusText: { color: tokens.text, fontSize: 12, fontWeight: "600" },
  tilesRow: { flexDirection: "row", gap: 8 },
  tile: {
    flex: 1,
    minWidth: 0,
    backgroundColor: tokens.raised,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 2,
  },
  tileLabel: { color: tokens.textSecondary, fontSize: 11, fontWeight: "500" },
  tileValue: {
    color: tokens.text,
    fontSize: 15,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
    marginTop: 1,
  },
  tileDetail: { color: tokens.textTertiary, fontSize: 11, fontVariant: ["tabular-nums"] },
  meterTrack: {
    height: 4,
    borderRadius: 999,
    backgroundColor: tokens.track,
    overflow: "hidden",
    marginTop: 6,
  },
  meterFill: { height: "100%", borderRadius: 999 },
  busy: { color: tokens.needs },
  caption: { color: tokens.textTertiary, fontSize: 11, fontWeight: "500" },
  history: { gap: 6 },
  historyChart: {
    height: 40,
    borderRadius: 6,
    overflow: "hidden",
    backgroundColor: tokens.raised,
  },
  empty: { color: tokens.textSecondary, fontSize: 13, lineHeight: 18 },
  sectionTitle: {
    color: tokens.sectionLabel,
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 0.6,
    textTransform: "uppercase",
  },
  threads: { gap: 6 },
  threadChart: { height: 32 },
  row: { flexDirection: "row", alignItems: "baseline", gap: 12, minHeight: 20 },
  rowLabel: { flex: 1, minWidth: 0, color: tokens.textSecondary, fontSize: 13 },
  rowValue: {
    flexShrink: 1,
    maxWidth: "68%",
    textAlign: "right",
    color: tokens.text,
    fontSize: 13,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  processes: { gap: 8 },
  processHead: { flexDirection: "row", alignItems: "center", gap: 8 },
  processRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  processName: { flex: 1, minWidth: 0 },
  processTitle: { color: tokens.text, fontSize: 13, fontWeight: "600" },
  processDetail: { color: tokens.textTertiary, fontSize: 11 },
  processFigure: { width: 58, textAlign: "right" },
  figure: { color: tokens.text, fontSize: 13, fontVariant: ["tabular-nums"] },
  footnote: { color: tokens.textTertiary, fontSize: 12, textAlign: "center" },
});
