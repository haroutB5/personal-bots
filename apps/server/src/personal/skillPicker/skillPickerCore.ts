/**
 * The pure half of the skill picker: the allowlist file's format, the Minimal
 * mode check and the instruction each provider gets for a picked skill.
 *
 * The list is curated, never scanned: only skills named in the allowlist are
 * offered, and only when the shared plugin really has them. A missing, empty or
 * unreadable allowlist offers nothing.
 *
 * @module personal/skillPicker/skillPickerCore
 */
import {
  DEEPSEEK_AGENT_MODE_OPTION_ID,
  PERSONAL_SKILL_NAME_PATTERN,
  type PersonalSkillPickerEntry,
} from "@t3tools/contracts";

/** Overrides where the allowlist is read from (tests, a second data root). */
export const SKILL_PICKER_FILE_ENV = "T3CODE_PERSONAL_SKILL_PICKER_FILE";

/** The allowlist's place under the data root. */
export const SKILL_PICKER_FILE_SEGMENTS = ["config", "skill-picker.json"] as const;

/** The most rows the list ever offers, whatever the file holds. */
export const SKILL_PICKER_MAX_ENTRIES = 50;
export const SKILL_PICKER_LABEL_MAX_CHARS = 40;
export const SKILL_PICKER_DESCRIPTION_MAX_CHARS = 140;
/** A bigger file is refused whole: the list is a handful of hand-written rows. */
export const SKILL_PICKER_FILE_MAX_BYTES = 64 * 1024;

/** The shared plugin's name when its manifest does not give one. */
export const DEFAULT_SHARED_PLUGIN_NAME = "hbots-shared";

export interface SkillPickerConfigEntry {
  /** The skill's folder name in the shared plugin. */
  readonly name: string;
  readonly label: string;
  readonly description: string;
}

/** An allowlisted skill the shared plugin really has, with what a provider needs to load it. */
export interface ResolvedPickerSkill extends SkillPickerConfigEntry {
  /** The skill's own `name` frontmatter (Codex and OpenCode call it by this), else the folder. */
  readonly invokeName: string;
  /** The Claude plugin it lives in, for `<plugin>:<folder>`. */
  readonly pluginName: string;
  /** Absolute path of its SKILL.md. */
  readonly skillFile: string;
  /**
   * `disable-model-invocation: true`: Claude's Skill tool refuses it, so Claude
   * is pointed at the file instead.
   */
  readonly userInvocationOnly: boolean;
}

const oneLine = (value: string, max: number): string => {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
};

/**
 * The allowlist, parsed: a JSON array of `{ name, label?, description? }` (or
 * `{ "skills": [...] }`). Bad rows are skipped, names are deduplicated, labels
 * and descriptions are cut to one short line. Anything unreadable is no list.
 */
export function parseSkillPickerFile(text: string): ReadonlyArray<SkillPickerConfigEntry> {
  if (text.trim().length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const rows: unknown =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as { readonly skills?: unknown }).skills
      : parsed;
  if (!Array.isArray(rows)) return [];
  const seen = new Set<string>();
  const out: SkillPickerConfigEntry[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const record = row as {
      readonly name?: unknown;
      readonly label?: unknown;
      readonly description?: unknown;
    };
    if (typeof record.name !== "string") continue;
    const name = record.name.trim();
    if (!PERSONAL_SKILL_NAME_PATTERN.test(name) || seen.has(name)) continue;
    seen.add(name);
    const label =
      typeof record.label === "string" && record.label.trim().length > 0
        ? oneLine(record.label, SKILL_PICKER_LABEL_MAX_CHARS)
        : name;
    const description =
      typeof record.description === "string"
        ? oneLine(record.description, SKILL_PICKER_DESCRIPTION_MAX_CHARS)
        : "";
    out.push({ name, label, description });
    if (out.length === SKILL_PICKER_MAX_ENTRIES) break;
  }
  return out;
}

/** A model selection in DeepSeek's Minimal agent mode, which loads no skills. */
export function isMinimalAgentMode(
  selection:
    | { readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }> }
    | null
    | undefined,
): boolean {
  return (
    selection?.options?.some(
      (option) => option.id === DEEPSEEK_AGENT_MODE_OPTION_ID && option.value === "minimal",
    ) === true
  );
}

/** The rows the phone shows. */
export function pickerEntries(
  skills: ReadonlyArray<ResolvedPickerSkill>,
): ReadonlyArray<PersonalSkillPickerEntry> {
  return skills.map(({ name, label, description }) => ({ name, label, description }));
}

/** Which instruction a provider driver gets. */
export type SkillInstructionStyle = "claude" | "codex" | "plain";

export function skillInstructionStyle(driver: string | undefined): SkillInstructionStyle {
  if (driver === "claudeAgent") return "claude";
  if (driver === "codex") return "codex";
  return "plain";
}

const quoted = (value: string) => `"${value.replaceAll('"', "'")}"`;

/**
 * The line a turn starts with when the owner picked skills, by provider:
 * Claude is told to call its Skill tool with the plugin-qualified name (or to
 * read the file, for a skill only a person may invoke), Codex gets its native
 * `$name` mention, and every other provider is asked in plain words, with the
 * file's path so it can read it even without a skill tool.
 */
export function skillTurnInstruction(
  driver: string | undefined,
  skills: ReadonlyArray<ResolvedPickerSkill>,
): string | undefined {
  if (skills.length === 0) return undefined;
  const style = skillInstructionStyle(driver);
  const plural = skills.length > 1;
  switch (style) {
    case "claude": {
      const steps = skills.map((skill) =>
        skill.userInvocationOnly
          ? `read the skill file ${skill.skillFile} (the ${quoted(`${skill.pluginName}:${skill.name}`)} skill; the Skill tool cannot load it) and follow it`
          : `use the Skill tool with skill ${quoted(`${skill.pluginName}:${skill.name}`)} and follow it`,
      );
      return `[The owner picked ${plural ? "skills" : "a skill"} for this message. Before you start, ${steps.join("; then ")}.]`;
    }
    case "codex":
      return `[The owner picked ${plural ? "skills" : "a skill"} for this message. Use ${skills
        .map((skill) => `$${skill.invokeName}`)
        .join(" and ")} for it.]`;
    case "plain":
      return `[The owner picked ${plural ? "skills" : "a skill"} for this message. ${skills
        .map(
          (skill) =>
            `Use the ${skill.invokeName} skill (its instructions are in ${skill.skillFile}).`,
        )
        .join(" ")}]`;
  }
}

/** The turn text with the skill instruction on top, or the text unchanged. */
export function withSkillInstruction(text: string, instruction: string | undefined): string {
  return instruction === undefined ? text : `${instruction}\n\n${text}`;
}
