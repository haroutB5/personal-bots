import type { PersonalSkillPick, PersonalSkillPickerEntry } from "@t3tools/contracts";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

import { IconX } from "../ui/icons";
import { tokens } from "../shell/tokens";
import type { SkillListState } from "./skillPicker";

/** Tall enough for four rows; the rest scroll. */
const LIST_MAX_HEIGHT = 248;

/** The list "skill/" opens above the composer row. */
export function SkillPickerList({
  state,
  full,
  onPick,
}: {
  readonly state: SkillListState;
  /** Three chips already: rows still show, a tap explains the cap. */
  readonly full: boolean;
  readonly onPick: (entry: PersonalSkillPickerEntry) => void;
}) {
  return (
    <View style={styles.panel} testID="skill-picker-list" accessibilityLabel="Skills">
      <Text style={styles.heading}>
        {full ? "3 skills picked. Remove one to add another." : "Skills"}
      </Text>
      {state.kind === "loading" ? (
        <View style={styles.status}>
          <ActivityIndicator size="small" color={tokens.textSecondary} />
        </View>
      ) : state.kind === "rows" ? (
        <ScrollView style={styles.scroll} keyboardShouldPersistTaps="always" nestedScrollEnabled>
          {state.rows.map((entry) => (
            <Pressable
              key={entry.name}
              onPress={() => onPick(entry)}
              accessibilityRole="button"
              accessibilityLabel={`Use skill ${entry.label}`}
              testID={`skill-row-${entry.name}`}
              style={({ pressed }) => [styles.row, pressed ? styles.rowPressed : null]}
            >
              <Text style={styles.rowLabel} numberOfLines={1}>
                {entry.label}
              </Text>
              {entry.description.length > 0 ? (
                <Text style={styles.rowDescription} numberOfLines={2}>
                  {entry.description}
                </Text>
              ) : null}
            </Pressable>
          ))}
        </ScrollView>
      ) : (
        <Text style={styles.message} testID="skill-picker-message">
          {state.message}
        </Text>
      )}
    </View>
  );
}

/** The picked skills in the composer, each with its x. */
export function SkillChips({
  chips,
  onRemove,
}: {
  readonly chips: ReadonlyArray<PersonalSkillPick>;
  readonly onRemove: (name: string) => void;
}) {
  if (chips.length === 0) return null;
  return (
    <View style={styles.chips} testID="skill-chips">
      {chips.map((chip) => (
        <View key={chip.name} style={styles.chip} testID={`skill-chip-${chip.name}`}>
          <Text style={styles.chipText} numberOfLines={1}>
            {`Skill: ${chip.label}`}
          </Text>
          <Pressable
            onPress={() => onRemove(chip.name)}
            accessibilityRole="button"
            accessibilityLabel={`Remove skill ${chip.label}`}
            hitSlop={10}
            style={styles.chipRemove}
          >
            <IconX size={13} color={tokens.textSecondary} strokeWidth={2.25} />
          </Pressable>
        </View>
      ))}
    </View>
  );
}

/** The small tag under a sent message that carried skills. */
export function SkillTags({ skills }: { readonly skills: ReadonlyArray<PersonalSkillPick> }) {
  if (skills.length === 0) return null;
  return (
    <View style={styles.tags} testID="message-skill-tags">
      {skills.map((skill) => (
        <Text key={skill.name} style={styles.tag} numberOfLines={1}>
          {`Skill: ${skill.label}`}
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    backgroundColor: tokens.surface,
    paddingVertical: 6,
  },
  heading: {
    color: tokens.textSecondary,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "600",
    paddingHorizontal: 12,
    paddingBottom: 4,
  },
  scroll: { maxHeight: LIST_MAX_HEIGHT },
  row: { paddingHorizontal: 12, paddingVertical: 8, minHeight: 48, justifyContent: "center" },
  rowPressed: { backgroundColor: tokens.fillMuted },
  rowLabel: { color: tokens.text, fontSize: 15, lineHeight: 20, fontWeight: "600" },
  rowDescription: { color: tokens.textSecondary, fontSize: 13, lineHeight: 18 },
  status: { paddingVertical: 14, alignItems: "center" },
  message: {
    color: tokens.textSecondary,
    fontSize: 13,
    lineHeight: 18,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    maxWidth: "100%",
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.borderStrong,
    backgroundColor: tokens.raised,
    paddingLeft: 10,
    paddingRight: 6,
    height: 28,
  },
  chipText: { color: tokens.text, fontSize: 13, lineHeight: 17, flexShrink: 1 },
  chipRemove: { width: 20, height: 20, alignItems: "center", justifyContent: "center" },
  tags: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 4 },
  tag: {
    color: tokens.textSecondary,
    fontSize: 11,
    lineHeight: 15,
    borderRadius: 8,
    backgroundColor: tokens.fillMuted,
    paddingHorizontal: 6,
    paddingVertical: 1,
    overflow: "hidden",
  },
});
