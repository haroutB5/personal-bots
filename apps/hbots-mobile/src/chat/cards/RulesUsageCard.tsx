import type { PersonalMemoryRulesUsage } from "@t3tools/contracts";
import type { KeyValueStore } from "@hbots/personal-client/ports/keyValueStore";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { tokens } from "../../shell/tokens";
import { IconX } from "../../ui/icons";
import {
  chatRulesNotice,
  readRulesNoticeDismissed,
  writeRulesNoticeDismissed,
} from "./rulesNoticeModel";

/**
 * The rules limit above a chat: one line, only when rules are actually left out. The fuller
 * warning, "near" included, is on the Memory screen. A dismiss holds per chat until the
 * left-out set changes.
 */
export function RulesUsageCard({
  usage,
  threadId,
  kv,
  onOpenMemory,
}: {
  readonly usage: PersonalMemoryRulesUsage | null;
  readonly threadId: string;
  readonly kv: KeyValueStore;
  readonly onOpenMemory: () => void;
}) {
  const [dismissed, setDismissed] = useState(() => readRulesNoticeDismissed(kv, threadId));
  const notice = chatRulesNotice(usage, dismissed);
  if (notice === null) return null;
  return (
    <View style={styles.row} accessibilityLabel="Rules limit">
      <Pressable
        onPress={onOpenMemory}
        accessibilityRole="button"
        accessibilityLabel={`${notice.text}. View rules`}
        style={styles.open}
      >
        <Text style={styles.text} numberOfLines={1}>
          {notice.text} · <Text style={styles.link}>View</Text>
        </Text>
      </Pressable>
      <Pressable
        onPress={() => {
          writeRulesNoticeDismissed(kv, threadId, notice.key);
          setDismissed(notice.key);
        }}
        accessibilityRole="button"
        accessibilityLabel="Dismiss"
        hitSlop={8}
      >
        <IconX size={16} color={tokens.textSecondary} strokeWidth={2.25} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginHorizontal: 12,
    marginTop: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    backgroundColor: tokens.surface,
  },
  open: { flex: 1 },
  text: { color: tokens.textSecondary, fontSize: 12 },
  link: { color: tokens.text, fontWeight: "500" },
});
