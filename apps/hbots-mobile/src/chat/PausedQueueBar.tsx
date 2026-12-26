import { pausedQueueLabel } from "@hbots/personal-client/conversation/pausedQueue";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { tokens } from "../shell/tokens";
import { IconPlayerPlayFilled } from "../ui/icons";

/**
 * Above the composer while the server holds the waiting messages after Stop. It goes away by
 * itself once the server releases them, so a failed Resume leaves it there to try again.
 */
export function PausedQueueBar({
  count,
  onResume,
}: {
  readonly count: number;
  readonly onResume: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const label = pausedQueueLabel(count);
  const resume = async () => {
    setBusy(true);
    try {
      await onResume();
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={styles.bar} testID="paused-queue-bar">
      <Text style={styles.text} numberOfLines={1} maxFontSizeMultiplier={1.3}>
        {label}
      </Text>
      <Pressable
        onPress={() => void resume()}
        disabled={busy}
        accessibilityRole="button"
        accessibilityLabel="Resume"
        accessibilityHint="Sends the waiting messages to the bot, in order"
        accessibilityState={{ disabled: busy, busy }}
        hitSlop={{ top: 4, bottom: 4 }}
        style={({ pressed }) => [styles.button, pressed || busy ? styles.buttonDim : null]}
      >
        <IconPlayerPlayFilled size={13} color={tokens.primaryText} />
        <Text style={styles.buttonText} maxFontSizeMultiplier={1.3}>
          Resume
        </Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: tokens.border,
    paddingHorizontal: 16,
    paddingVertical: 6,
  },
  text: { flex: 1, color: tokens.textSecondary, fontSize: 13, lineHeight: 18 },
  button: {
    minHeight: 36,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: 999,
    backgroundColor: tokens.primary,
    paddingHorizontal: 14,
  },
  buttonDim: { opacity: 0.6 },
  buttonText: { color: tokens.primaryText, fontSize: 13, fontWeight: "600" },
});
