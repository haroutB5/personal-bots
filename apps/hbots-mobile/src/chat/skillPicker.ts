import {
  PERSONAL_SKILLS_MAX,
  normalizePersonalSkillPicks,
  type PersonalSkillPick,
  type PersonalSkillPickerEntry,
} from "@t3tools/contracts";

/**
 * The composer's skill picker, as pure rules: when "skill/" opens the list,
 * how the typed query filters it, and how a pick becomes a chip.
 */

/** What opens the picker. Matched without case: keyboards capitalise a message's first letter. */
export const SKILL_TRIGGER = "skill/";

export interface SkillTrigger {
  /** Where "skill/" starts in the text. */
  readonly start: number;
  /** Where the typed query ends (the cursor). */
  readonly end: number;
  /** What was typed after "skill/", up to the cursor. */
  readonly query: string;
}

/**
 * The "skill/" token the cursor is in, or null. It must start the text or
 * follow whitespace, so a URL (`https://x.dev/skill/`) or a word
 * (`myskill/`) never opens the list; the query runs from just after it to the
 * cursor and holds no whitespace, so a space closes the list.
 */
export function findSkillTrigger(text: string, cursor: number = text.length): SkillTrigger | null {
  const end = Math.max(0, Math.min(cursor, text.length));
  const before = text.slice(0, end);
  // The last whitespace-free run before the cursor is the only token that can be the trigger.
  const tokenStart =
    Math.max(
      before.lastIndexOf(" "),
      before.lastIndexOf("\n"),
      before.lastIndexOf("\t"),
      before.lastIndexOf("\r"),
    ) + 1;
  const token = before.slice(tokenStart);
  if (token.length < SKILL_TRIGGER.length) return null;
  if (token.slice(0, SKILL_TRIGGER.length).toLowerCase() !== SKILL_TRIGGER) return null;
  const query = token.slice(SKILL_TRIGGER.length);
  // "skill//" or "skill/a/b" reads as a path, not a pick.
  if (query.includes("/")) return null;
  return { start: tokenStart, end, query };
}

const compact = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * The rows matching the query, best first: name or label starting with it,
 * then containing it, then a description match. Spaces, dashes and case are
 * ignored, so "scrollcraft" finds "scroll-craft". An empty query keeps the
 * laptop's order.
 */
export function filterSkills(
  entries: ReadonlyArray<PersonalSkillPickerEntry>,
  query: string,
): ReadonlyArray<PersonalSkillPickerEntry> {
  const needle = compact(query);
  if (needle.length === 0) return entries;
  const ranked: Array<{
    readonly entry: PersonalSkillPickerEntry;
    readonly rank: number;
    readonly index: number;
  }> = [];
  entries.forEach((entry, index) => {
    const name = compact(entry.name);
    const label = compact(entry.label);
    const description = compact(entry.description);
    const rank =
      label.startsWith(needle) || name.startsWith(needle)
        ? 0
        : label.includes(needle) || name.includes(needle)
          ? 1
          : description.includes(needle)
            ? 2
            : -1;
    if (rank >= 0) ranked.push({ entry, rank, index });
  });
  return ranked
    .toSorted((left, right) => left.rank - right.rank || left.index - right.index)
    .map((item) => item.entry);
}

export type SkillPickResult =
  | {
      readonly kind: "added";
      readonly text: string;
      readonly cursor: number;
      readonly chips: ReadonlyArray<PersonalSkillPick>;
    }
  | { readonly kind: "full" }
  | { readonly kind: "already"; readonly text: string; readonly cursor: number };

/** Takes the typed "skill/…" out of the text, joining what was either side of it with one space. */
function withoutTrigger(text: string, trigger: SkillTrigger): { text: string; cursor: number } {
  const head = text.slice(0, trigger.start);
  const tail = text.slice(trigger.end);
  const joined =
    head.length > 0 && tail.length > 0 && /\s$/.test(head) && /^\s/.test(tail)
      ? `${head}${tail.replace(/^[ \t]+/, "")}`
      : `${head}${tail}`;
  return { text: joined, cursor: head.length };
}

/**
 * A tapped row: the typed "skill/…" goes and the skill becomes a chip. A
 * skill already picked only clears the typing; a full set of chips refuses.
 */
export function pickSkill(
  text: string,
  trigger: SkillTrigger,
  chips: ReadonlyArray<PersonalSkillPick>,
  entry: PersonalSkillPickerEntry,
): SkillPickResult {
  if (chips.some((chip) => chip.name === entry.name)) {
    return { kind: "already", ...withoutTrigger(text, trigger) };
  }
  if (chips.length >= PERSONAL_SKILLS_MAX) return { kind: "full" };
  const next = normalizePersonalSkillPicks([...chips, { name: entry.name, label: entry.label }]);
  return { kind: "added", ...withoutTrigger(text, trigger), chips: next };
}

/** The chips without this one (its x). */
export function removeSkillChip(
  chips: ReadonlyArray<PersonalSkillPick>,
  name: string,
): ReadonlyArray<PersonalSkillPick> {
  return chips.filter((chip) => chip.name !== name);
}

/** The chips without the last one: Backspace in an empty box, like a tag field. */
export function dropLastSkillChip(
  chips: ReadonlyArray<PersonalSkillPick>,
): ReadonlyArray<PersonalSkillPick> {
  return chips.slice(0, -1);
}

/** Chips put back from a message that came back unsent, kept within the cap. */
export function restoreSkillChips(
  current: ReadonlyArray<PersonalSkillPick>,
  restored: ReadonlyArray<PersonalSkillPick>,
): ReadonlyArray<PersonalSkillPick> {
  return normalizePersonalSkillPicks([...restored, ...current]);
}

/** The text a chips-only message sends, so a skill can be picked with nothing typed. */
export function chipsOnlyText(chips: ReadonlyArray<PersonalSkillPick>): string {
  return chips.length === 0 ? "" : `Use ${chips.map((chip) => chip.label).join(", ")}.`;
}

export type SkillListState =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable"; readonly message: string }
  | { readonly kind: "empty"; readonly message: string }
  | { readonly kind: "rows"; readonly rows: ReadonlyArray<PersonalSkillPickerEntry> };

/** What the open list shows, from the laptop's answer and the typed query. */
export function skillListState(input: {
  readonly data: {
    readonly skills: ReadonlyArray<PersonalSkillPickerEntry>;
    readonly unavailable?: string;
  } | null;
  readonly error: string | null;
  readonly query: string;
}): SkillListState {
  if (input.data === null) {
    return input.error === null
      ? { kind: "loading" }
      : {
          kind: "unavailable",
          message: "Skills aren't available. The laptop app may need an update.",
        };
  }
  if (input.data.unavailable === "minimal") {
    return { kind: "empty", message: "This chat is in Minimal mode, which has no skills." };
  }
  if (input.data.skills.length === 0) {
    return { kind: "empty", message: "No skills are set up for this bot." };
  }
  const rows = filterSkills(input.data.skills, input.query);
  return rows.length === 0
    ? { kind: "empty", message: `No skill matches "${input.query}".` }
    : { kind: "rows", rows };
}
