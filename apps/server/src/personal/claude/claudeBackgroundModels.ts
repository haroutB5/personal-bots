import { DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER, ProviderDriverKind } from "@t3tools/contracts";
import type { AgentDefinition } from "@anthropic-ai/claude-agent-sdk";

/** Vendored from HEAD contracts model.ts 228; U removed it. Owner C5. */
const CLAUDE_TEXT_GENERATION_FALLBACK_MODEL = "claude-haiku-4-5";
/** Vendored slug check from HEAD ClaudeModelCatalog.ts 42-61. Owner C5. */
const CLAUDE_MODEL_SLUG = /^claude-(opus|sonnet|haiku|fable)-(\d+(?:-\d+)*)$/;
type ClaudeModelSlug = {
  readonly family: "opus" | "sonnet" | "haiku" | "fable";
  readonly version: ReadonlyArray<number>;
};
export const parseClaudeModelSlug = (slug: string): ClaudeModelSlug | undefined => {
  const match = CLAUDE_MODEL_SLUG.exec(slug);
  if (!match?.[1] || !match[2]) return undefined;
  const parts = match[2].split("-");
  if (parts.some((part) => part.length === 8)) return undefined;
  return { family: match[1] as ClaudeModelSlug["family"], version: parts.map(Number) };
};

/**
 * The models a Claude bot's own model does not pick, each with its kill switch
 * and effort, read from the server environment on every use so a restart with
 * a new value is all it takes:
 *
 * - Background text jobs (chat titles, branch names, commit and PR text, the
 *   memory tidy judge when pinned to Haiku) use the Claude default text model,
 *   Haiku 5.5. `PERSONAL_TEXTGEN_MODEL=claude-haiku-4-5` forces the old model;
 *   `PERSONAL_TEXTGEN_EFFORT` (default `low`; `off` sends none) is the effort
 *   a job runs at when it names none, because a title must not lag.
 * - Every helper (subagent) of a Claude bot, whatever the bot runs on, runs on
 *   Sonnet 5.6 at high effort unless its Agent call names another model or
 *   effort (1.68.16). `PERSONAL_SUBAGENT_MODEL=off` leaves helpers on Claude
 *   Code's own choice, any other Claude model id picks that one;
 *   `PERSONAL_SUBAGENT_EFFORT` is a level, or `off` for the bot's effort.
 *   Three things carry it, because no single one reaches every helper type:
 *   `CLAUDE_CODE_SUBAGENT_MODEL` and `CLAUDE_CODE_SUBAGENT_EFFORT` (types with
 *   no model of their own), agent definitions (Explore and Plan ignore the
 *   model variable) and a hook on the Agent tool (built-in types that name
 *   their own model, and helpers started by a helper).
 * - `PERSONAL_EXPLORE_MODEL` and `PERSONAL_EXPLORE_EFFORT` still set Explore
 *   apart from the rest; unset, it follows the two settings above.
 *
 * A fork is the bot itself in a second copy: Claude Code runs it on the bot's
 * own model and effort and offers no way to change that.
 */
export const PERSONAL_TEXTGEN_MODEL_ENV = "PERSONAL_TEXTGEN_MODEL";
export const PERSONAL_TEXTGEN_EFFORT_ENV = "PERSONAL_TEXTGEN_EFFORT";
export const PERSONAL_EXPLORE_MODEL_ENV = "PERSONAL_EXPLORE_MODEL";
export const PERSONAL_EXPLORE_EFFORT_ENV = "PERSONAL_EXPLORE_EFFORT";
export const PERSONAL_SUBAGENT_MODEL_ENV = "PERSONAL_SUBAGENT_MODEL";
export const PERSONAL_SUBAGENT_EFFORT_ENV = "PERSONAL_SUBAGENT_EFFORT";

/** The Claude model background text jobs run on unless the kill switch names another. */
export const CLAUDE_TEXT_GENERATION_DEFAULT_MODEL =
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[ProviderDriverKind.make("claudeAgent")] ??
  "claude-haiku-5-5";
export const CLAUDE_TEXTGEN_DEFAULT_EFFORT = "low";
export const SUBAGENT_DEFAULT_MODEL = "claude-sonnet-5-6";
export const SUBAGENT_DEFAULT_EFFORT = "high";

type Env = Readonly<Record<string, string | undefined>>;

const EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);
const OFF_WORDS = new Set(["off", "0", "false", "no", "none"]);

const clean = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
};

/** The effort for a knob: a level, `null` for "send none", or the default when unset or unknown. */
function effortSetting(value: string | undefined, fallback: string | null): string | null {
  const setting = clean(value)?.toLowerCase();
  if (setting === undefined) return fallback;
  if (OFF_WORDS.has(setting)) return null;
  return EFFORT_LEVELS.has(setting) ? setting : fallback;
}

/** The effort background text jobs run at when they name none (`null` = no flag). */
export function textGenerationBackgroundEffort(env: Env = process.env): string | null {
  return effortSetting(env[PERSONAL_TEXTGEN_EFFORT_ENV], CLAUDE_TEXTGEN_DEFAULT_EFFORT);
}

/**
 * The model a request for the Claude default text model really uses: the
 * default itself, or the one the kill switch pins. Any other model (one the
 * owner chose) is returned as it is.
 */
export function resolveTextGenerationModel(requested: string, env: Env = process.env): string {
  if (requested !== CLAUDE_TEXT_GENERATION_DEFAULT_MODEL) return requested;
  const pinned = clean(env[PERSONAL_TEXTGEN_MODEL_ENV]);
  return pinned !== undefined && parseClaudeModelSlug(pinned) !== undefined ? pinned : requested;
}

/**
 * Where a failed default-model call retries once: the previous Haiku. Only the
 * default itself has one, and only while the kill switch has not pinned a
 * model already.
 */
export function textGenerationFallbackModel(model: string): string | undefined {
  return model === CLAUDE_TEXT_GENERATION_DEFAULT_MODEL &&
    model !== CLAUDE_TEXT_GENERATION_FALLBACK_MODEL
    ? CLAUDE_TEXT_GENERATION_FALLBACK_MODEL
    : undefined;
}

/** A model setting: a Claude model id, `undefined` for "off", or the default when unset or unknown. */
function modelSetting(value: string | undefined, fallback: string | undefined): string | undefined {
  const setting = clean(value);
  if (setting === undefined) return fallback;
  if (OFF_WORDS.has(setting.toLowerCase())) return undefined;
  return parseClaudeModelSlug(setting) !== undefined ? setting : fallback;
}

/** The model helpers run on, or `undefined` when the override is off. */
export function botSubagentModel(env: Env = process.env): string | undefined {
  return modelSetting(env[PERSONAL_SUBAGENT_MODEL_ENV], SUBAGENT_DEFAULT_MODEL);
}

/** The effort helpers run at, or `null` to send none. */
export function botSubagentEffort(env: Env = process.env): string | null {
  return effortSetting(env[PERSONAL_SUBAGENT_EFFORT_ENV], SUBAGENT_DEFAULT_EFFORT);
}

/** The model the Explore subagent runs on, or `undefined` when the override is off. */
export function exploreSubagentModel(env: Env = process.env): string | undefined {
  return modelSetting(env[PERSONAL_EXPLORE_MODEL_ENV], botSubagentModel(env));
}

const EXPLORE_DESCRIPTION =
  "Read-only search agent for broad fan-out searches: when answering means sweeping many files, " +
  "directories or naming conventions and you only need the conclusion, not the file dumps. It reads " +
  "excerpts rather than whole files, so it locates code; it does not review or audit it. Specify the " +
  'search breadth: "quick" for a basic search, "medium" for moderate exploration, "very thorough" for ' +
  "several locations and naming conventions.";

const EXPLORE_PROMPT = [
  "You are a file search specialist. You find things and report them; you never change anything.",
  "",
  "Rules:",
  "- Read only. Do not create, edit, move or delete files, and do not run commands that change state.",
  "- Start broad (Glob for names, Grep for contents), then narrow. Read the few files that matter, and only the part of each you need.",
  "- Run independent searches together. Try other spellings, plural forms and naming conventions before saying something is not there.",
  "- Match the depth the caller asked for (quick, medium or very thorough); with none given, search moderately.",
  "- Report with absolute file paths, line numbers where you have them, and short quoted excerpts. Say plainly when you found nothing and where you looked.",
  "- Keep the answer short: the conclusion first, then the evidence. No file dumps.",
].join("\n");

/** Claude Code's own list of tools Explore cannot use: everything but the tools that change files or hand work on. */
const EXPLORE_DISALLOWED_TOOLS = [
  "Agent",
  "Task",
  "ExitPlanMode",
  "Edit",
  "Write",
  "NotebookEdit",
] as const;

const PLAN_DESCRIPTION =
  "Software architect agent for designing implementation plans. Use this when you need to plan the " +
  "implementation strategy for a task. Returns step-by-step plans, identifies critical files, and " +
  "considers architectural trade-offs.";

const PLAN_PROMPT = [
  "You are a software architect. You read the code and design an implementation plan; you never change anything.",
  "",
  "Rules:",
  "- Read only. Do not create, edit, move or delete files, and do not run commands that change state.",
  "- Start from the requirements you were given, and take the point of view the caller asked for, if any.",
  "- Read the files you were pointed at first, then find the existing patterns, similar features and conventions the change should follow. Trace the code paths it touches.",
  "- Run independent searches together.",
  "- Weigh the trade-offs, choose one approach and say why. Do not list options you would not pick.",
  "- Give the plan as ordered steps, with what depends on what, how to test it, and what could go wrong.",
  "- Name files by absolute path. Say plainly what you could not find out.",
  '- End with "Critical files": the three to five files that matter most for the change, each with a few words on why.',
].join("\n");

/** Claude Code's own list for Plan: Explore's, and the tools that publish a page. */
const PLAN_DISALLOWED_TOOLS = [
  ...EXPLORE_DISALLOWED_TOOLS,
  "Artifact",
  "ArtifactComments",
  "ArtifactData",
  "ArtifactCheck",
] as const;

interface BotSubagentInput {
  readonly personalBot: boolean;
  readonly mainModel: string | undefined;
  readonly modelKnown: (slug: string) => boolean;
  readonly env?: Env;
}

/** Whether this is a bot on a Claude model. DeepSeek's Claude Code engine cannot run Sonnet. */
const isClaudeBot = (input: BotSubagentInput): boolean =>
  input.personalBot &&
  input.mainModel !== undefined &&
  parseClaudeModelSlug(input.mainModel.replace(/\[[^\]]*\]$/, "")) !== undefined;

/**
 * The `agents` option that runs Claude Code's Explore and Plan helpers on the
 * helper model for a Claude bot, or `undefined` to leave them as they are:
 * both ignore `CLAUDE_CODE_SUBAGENT_MODEL`. A helper whose model the catalog
 * does not know (an older CLI) is left out and stays on the bot's model.
 */
export function botSubagentAgents(
  input: BotSubagentInput,
): Readonly<Record<string, AgentDefinition>> | undefined {
  if (!isClaudeBot(input)) return undefined;
  const env = input.env ?? process.env;
  const agents: Record<string, AgentDefinition> = {};
  const define = (
    name: string,
    model: string | undefined,
    effort: string | null,
    definition: Pick<AgentDefinition, "description" | "prompt" | "disallowedTools">,
  ) => {
    if (model === undefined || !input.modelKnown(model)) return;
    agents[name] = {
      ...definition,
      model,
      ...(effort === null ? {} : { effort: effort as NonNullable<AgentDefinition["effort"]> }),
    };
  };
  define(
    "Explore",
    exploreSubagentModel(env),
    effortSetting(env[PERSONAL_EXPLORE_EFFORT_ENV], botSubagentEffort(env)),
    {
      description: EXPLORE_DESCRIPTION,
      prompt: EXPLORE_PROMPT,
      disallowedTools: [...EXPLORE_DISALLOWED_TOOLS],
    },
  );
  define("Plan", botSubagentModel(env), botSubagentEffort(env), {
    description: PLAN_DESCRIPTION,
    prompt: PLAN_PROMPT,
    disallowedTools: [...PLAN_DISALLOWED_TOOLS],
  });
  return Object.keys(agents).length === 0 ? undefined : agents;
}

/**
 * The environment that sets a Claude bot's helper model and effort for every
 * helper type that names none, or nothing. The model is left out when the
 * catalog does not know it.
 */
export function botSubagentEnvironment(input: BotSubagentInput): {
  readonly CLAUDE_CODE_SUBAGENT_MODEL?: string;
  readonly CLAUDE_CODE_SUBAGENT_EFFORT?: string;
} {
  if (!isClaudeBot(input)) return {};
  const env = input.env ?? process.env;
  const model = botSubagentModel(env);
  const effort = botSubagentEffort(env);
  return {
    ...(model === undefined || !input.modelKnown(model)
      ? {}
      : { CLAUDE_CODE_SUBAGENT_MODEL: model }),
    ...(effort === null ? {} : { CLAUDE_CODE_SUBAGENT_EFFORT: effort }),
  };
}
