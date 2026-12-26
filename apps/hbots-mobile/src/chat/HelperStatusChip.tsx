import { formatElapsed } from "@hbots/personal-client/computer/computerActivity";
import type { HelperStatus, RunningHelper } from "@hbots/personal-client/conversation/helperStatus";
import { useEffect } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { SheetShell } from "../sheets/SheetShell";
import { tokens } from "../shell/tokens";

/**
 * The one-line status under the chat header while the bot's helpers run:
 * "2 helpers · Sonnet 5.5 M, Opus 5.5 H". It is not drawn when none runs, and
 * a tap lists each helper with its model, effort and how long it has run.
 */
export function HelperStatusChip({
  status,
  live,
  onPress,
}: {
  readonly status: HelperStatus;
  /**
   * False while the chat shows a saved copy: the row stays, so the header keeps its height, but
   * it is grey and opens nothing.
   */
  readonly live: boolean;
  readonly onPress: () => void;
}) {
  return (
    <View style={styles.row}>
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={live ? status.accessibilityLabel : `Last seen: ${status.chipText}`}
        accessibilityState={{ disabled: !live }}
        disabled={!live}
        testID="helper-status-chip"
        style={({ pressed }) => [styles.chip, pressed ? styles.chipPressed : null]}
      >
        <View style={[styles.dot, live ? null : styles.dotStale]} />
        <Text
          style={[styles.text, live ? null : styles.textStale]}
          numberOfLines={1}
          maxFontSizeMultiplier={1.2}
        >
          {status.chipText}
        </Text>
      </Pressable>
    </View>
  );
}

function helperLine(helper: RunningHelper, now: number): string {
  const model = helper.wideLabel ?? "Model unknown";
  if (helper.startedAtMs === null) return model;
  const elapsed = formatElapsed(helper.startedAtMs, now);
  return `${model} · ${elapsed === "just now" ? "started just now" : `running ${elapsed}`}`;
}

/** The running helpers, oldest first. Closes itself once the last one finishes. */
export function HelperStatusSheet({
  visible,
  status,
  nowMs,
  onClose,
}: {
  readonly visible: boolean;
  readonly status: HelperStatus | null;
  /** The chat screen's ticking clock, for each helper's running time. */
  readonly nowMs: number;
  readonly onClose: () => void;
}) {
  useEffect(() => {
    if (visible && status === null) onClose();
  }, [visible, status, onClose]);
  const helpers = status?.helpers ?? [];
  return (
    <SheetShell
      visible={visible && status !== null}
      title={
        helpers.length === 0
          ? "Helpers finished"
          : helpers.length === 1
            ? "1 helper running"
            : `${helpers.length} helpers running`
      }
      onClose={onClose}
    >
      <Text style={styles.subtitle}>The bot reads their reports; its reply sums them up.</Text>
      {helpers.map((helper) => (
        <View key={helper.id} style={styles.helper} testID="helper-status-row">
          <Text style={styles.helperTitle} numberOfLines={2}>
            {helper.title ?? "Helper"}
          </Text>
          <Text style={styles.helperMeta} numberOfLines={1}>
            {helperLine(helper, nowMs)}
          </Text>
        </View>
      ))}
    </SheetShell>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", paddingHorizontal: 16, paddingBottom: 6 },
  chip: {
    minHeight: 28,
    maxWidth: "100%",
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    paddingHorizontal: 10,
    borderRadius: 999,
    backgroundColor: tokens.fillMuted,
  },
  chipPressed: { backgroundColor: tokens.raised },
  dot: { width: 6, height: 6, borderRadius: 999, backgroundColor: tokens.working },
  text: { color: tokens.textSecondary, fontSize: 12, lineHeight: 17, flexShrink: 1 },
  dotStale: { backgroundColor: tokens.textTertiary },
  textStale: { color: tokens.textTertiary },
  subtitle: { color: tokens.textSecondary, fontSize: 13, lineHeight: 18, marginBottom: 8 },
  helper: {
    paddingVertical: 10,
    gap: 2,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: tokens.border,
  },
  helperTitle: { color: tokens.text, fontSize: 15, lineHeight: 20, fontWeight: "500" },
  helperMeta: { color: tokens.textSecondary, fontSize: 13, lineHeight: 18 },
});
