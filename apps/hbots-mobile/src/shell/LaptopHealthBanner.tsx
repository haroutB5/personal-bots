import { laptopHealthLines, type LaptopHealth } from "@hbots/personal-client/update/serverUpdate";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { tokens } from "./tokens";

// Problems hidden in this app run, by their words: a new or changed problem shows again, and
// the banner sits on several screens, so hiding it once hides it on all of them.
const hiddenKeys = new Set<string>();

export type LaptopCheckOutcome = "checked" | "failed";

/**
 * What is wrong with the laptop itself, from the server's health check, and what to do:
 * "The laptop's system service manager is crashing (systemctl). Restart the laptop."
 * Stays up while the problem lasts. Check again asks the server to look now; Hide
 * hides this problem until it changes.
 */
export function LaptopHealthBanner({
  health,
  onCheckAgain,
}: {
  readonly health: LaptopHealth | null | undefined;
  readonly onCheckAgain: () => Promise<LaptopCheckOutcome>;
}) {
  const lines = laptopHealthLines(health);
  const [checking, setChecking] = useState(false);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [, setHidden] = useState(0);
  if (lines === null || hiddenKeys.has(lines.key)) return null;

  const checkAgain = () => {
    if (checking) return;
    setChecking(true);
    setFailedKey(null);
    void onCheckAgain().then(
      (outcome) => {
        setChecking(false);
        setFailedKey(outcome === "failed" ? lines.key : null);
      },
      () => {
        setChecking(false);
        setFailedKey(lines.key);
      },
    );
  };
  const hide = () => {
    hiddenKeys.add(lines.key);
    setHidden((count) => count + 1);
  };

  return (
    <View
      style={styles.banner}
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      testID="laptop-health-banner"
    >
      <Text style={styles.title} numberOfLines={1} maxFontSizeMultiplier={1.3}>
        {lines.title}
      </Text>
      <Text style={styles.detail} numberOfLines={4} maxFontSizeMultiplier={1.3}>
        {lines.detail}
      </Text>
      {failedKey === lines.key ? (
        <Text style={styles.note} maxFontSizeMultiplier={1.3} testID="laptop-health-check-failed">
          Couldn't check the laptop. Try again in a minute.
        </Text>
      ) : null}
      <View style={styles.actions}>
        <Pressable
          onPress={checkAgain}
          disabled={checking}
          accessibilityRole="button"
          accessibilityState={{ disabled: checking, busy: checking }}
          hitSlop={8}
          style={({ pressed }) => [styles.action, pressed ? styles.pressed : null]}
          testID="laptop-health-check-again"
        >
          <Text style={[styles.actionText, checking ? styles.actionBusy : null]}>
            {checking ? "Checking…" : "Check again"}
          </Text>
        </Pressable>
        <Pressable
          onPress={hide}
          accessibilityRole="button"
          accessibilityLabel="Hide this laptop problem"
          hitSlop={8}
          style={({ pressed }) => [styles.action, pressed ? styles.pressed : null]}
          testID="laptop-health-hide"
        >
          <Text style={styles.actionText}>Hide</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: tokens.reviewBorder,
    backgroundColor: tokens.reviewBg,
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 4,
    gap: 2,
  },
  title: { color: tokens.reviewText, fontSize: 14, fontWeight: "600" },
  detail: { color: tokens.text, fontSize: 13, lineHeight: 18 },
  note: { color: tokens.textSecondary, fontSize: 12, lineHeight: 16, marginTop: 2 },
  actions: { flexDirection: "row", gap: 20, marginTop: 2 },
  action: { minHeight: 36, justifyContent: "center" },
  pressed: { opacity: 0.6 },
  actionText: { color: tokens.reviewText, fontSize: 13, fontWeight: "600" },
  actionBusy: { color: tokens.textSecondary },
});
