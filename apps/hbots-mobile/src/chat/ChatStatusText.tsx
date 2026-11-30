import { StyleSheet, Text } from "react-native";

import { tokens } from "../shell/tokens";

/**
 * The chat header's status: state, then the live line or the model. Always one line, cut with
 * an ellipsis: a live line that wrapped to two made the header 10 dp taller, and every flip
 * between a long "Running: …" and "Writing reply…" moved the chips and the whole chat up and
 * down (1.67.75).
 */
export const CHAT_STATUS_LINES = 1;

export function ChatStatusText({
  stateLabel,
  liveLine,
  modelLabel,
}: {
  readonly stateLabel: string;
  readonly liveLine: string | null;
  readonly modelLabel: string | null;
}) {
  return (
    <Text
      style={styles.statusText}
      numberOfLines={CHAT_STATUS_LINES}
      ellipsizeMode="tail"
      maxFontSizeMultiplier={1.3}
    >
      <Text style={styles.statusState}>{stateLabel}</Text>
      {liveLine !== null ? (
        <Text testID="chat-live-status">{` · ${liveLine}`}</Text>
      ) : modelLabel === null ? null : (
        ` · ${modelLabel}`
      )}
    </Text>
  );
}

const styles = StyleSheet.create({
  statusText: { flex: 1, color: tokens.textSecondary, fontSize: 13, lineHeight: 18 },
  statusState: { color: tokens.text, fontWeight: "500" },
});
