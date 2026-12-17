import * as Schema from "effect/Schema";

import { ComposerContextId, type OrchestrationMessageContext } from "./composerContext.ts";

/**
 * The skill picker ("skill/" in the phone composer).
 *
 * The owner picks up to {@link PERSONAL_SKILLS_MAX} skills from a curated
 * list the laptop serves (`personalSkills.list`). The picks ride on the sent
 * message's `context` as one forward-compatible record of this kind, like
 * `PERSONAL_REPLY_CONTEXT_KIND`: the message text stays exactly what the owner
 * typed, the bubble draws a small "Skill: <label>" tag from the record, and the
 * laptop turns the picks into a provider-specific instruction at the top of
 * that turn only. A server that predates this ignores the record (unknown
 * context kinds decode and are dropped), and a phone that predates it never
 * sends one.
 */
export const PERSONAL_SKILLS_CONTEXT_KIND = "personal-skills";

/** The most skills one message can carry. */
export const PERSONAL_SKILLS_MAX = 3;

/** A skill folder name: what the allowlist and the record carry. */
export const PERSONAL_SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

const PersonalSkillName = Schema.String.check(Schema.isPattern(PERSONAL_SKILL_NAME_PATTERN));

/** One picked skill, as the message carries it. */
export const PersonalSkillPick = Schema.Struct({
  /** The skill's folder name in the shared plugin. */
  name: PersonalSkillName,
  /** What the owner saw in the list, for the bubble tag. */
  label: Schema.String,
});
export type PersonalSkillPick = typeof PersonalSkillPick.Type;

/** One row of the picker list. */
export const PersonalSkillPickerEntry = Schema.Struct({
  name: PersonalSkillName,
  label: Schema.String,
  description: Schema.String,
});
export type PersonalSkillPickerEntry = typeof PersonalSkillPickerEntry.Type;

export const PersonalSkillsListInput = Schema.Struct({
  /** The chat the composer is in; its bot and mode decide what is offered. */
  threadId: Schema.optionalKey(Schema.String),
  /** The bot, for a chat that does not exist yet. */
  botId: Schema.optionalKey(Schema.String),
});
export type PersonalSkillsListInput = typeof PersonalSkillsListInput.Type;

export const PersonalSkillsListResult = Schema.Struct({
  skills: Schema.Array(PersonalSkillPickerEntry),
  /**
   * Why nothing can be offered here, when that is the reason the list is
   * empty: "minimal" is a chat in Minimal agent mode, which has no skills.
   * Optional so a later reason never breaks an older phone's decode: an
   * unknown string reads as "no skills".
   */
  unavailable: Schema.optionalKey(Schema.String),
});
export type PersonalSkillsListResult = typeof PersonalSkillsListResult.Type;

const isPick = (value: unknown): value is PersonalSkillPick => {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as { readonly name?: unknown; readonly label?: unknown };
  return (
    typeof entry.name === "string" &&
    PERSONAL_SKILL_NAME_PATTERN.test(entry.name) &&
    typeof entry.label === "string"
  );
};

/** Picks cleaned for the wire: valid names, no repeats, at most {@link PERSONAL_SKILLS_MAX}. */
export function normalizePersonalSkillPicks(
  picks: ReadonlyArray<unknown>,
): ReadonlyArray<PersonalSkillPick> {
  const seen = new Set<string>();
  const out: PersonalSkillPick[] = [];
  for (const pick of picks) {
    if (!isPick(pick) || seen.has(pick.name)) continue;
    seen.add(pick.name);
    const label = pick.label.replace(/\s+/g, " ").trim().slice(0, 60);
    out.push({ name: pick.name, label: label.length > 0 ? label : pick.name });
    if (out.length === PERSONAL_SKILLS_MAX) break;
  }
  return out;
}

/**
 * The message `context` for a send with the picked skills added. `base` is
 * whatever the send already carries (a reply's quote); no picks returns it
 * untouched, so a plain send stores nothing new.
 */
export function withPersonalSkills(
  base: OrchestrationMessageContext | null,
  picks: ReadonlyArray<PersonalSkillPick>,
): OrchestrationMessageContext | null {
  const skills = normalizePersonalSkillPicks(picks);
  if (skills.length === 0) return base;
  return {
    version: 1,
    records: [
      ...(base?.records ?? []),
      {
        version: 1,
        contextId: ComposerContextId.make(PERSONAL_SKILLS_CONTEXT_KIND),
        label: `Skill: ${skills.map((skill) => skill.label).join(", ")}`,
        kind: PERSONAL_SKILLS_CONTEXT_KIND,
        payload: { skills },
      },
    ],
  };
}

/** The skills a message's `context` carries; empty when none or not shaped like ours. */
export function readPersonalSkillPicks(
  context: { readonly records: ReadonlyArray<object> } | null | undefined,
): ReadonlyArray<PersonalSkillPick> {
  if (context === null || context === undefined) return [];
  for (const record of context.records) {
    const entry = record as { readonly kind?: unknown; readonly payload?: unknown };
    if (entry.kind !== PERSONAL_SKILLS_CONTEXT_KIND) continue;
    const payload = entry.payload as { readonly skills?: unknown } | null | undefined;
    if (typeof payload !== "object" || payload === null || !Array.isArray(payload.skills)) {
      return [];
    }
    return normalizePersonalSkillPicks(payload.skills);
  }
  return [];
}
