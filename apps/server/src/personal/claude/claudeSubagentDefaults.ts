import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";

import { parseClaudeModelSlug } from "./claudeBackgroundModels.ts";

/**
 * The model and effort a Claude bot's helper (subagent) runs on when its
 * Agent call leaves one out. Claude Code picks them from what the session was
 * opened with, so the same facts drive two things here: the hook that fills in
 * what Claude Code would otherwise choose itself, and the chat's helper status,
 * which names them while the helper runs. In Claude Code's order:
 *
 * - what the call names;
 * - the agent definition the session passed (Explore and Plan);
 * - `CLAUDE_CODE_SUBAGENT_MODEL` and `CLAUDE_CODE_SUBAGENT_EFFORT`;
 * - the bot's own.
 *
 * Any other agent type (a plugin's own agent) is not known here and gets
 * nothing: the stream's own model report corrects it once the helper speaks.
 */
export interface ClaudeSubagentDefaults {
  /** `CLAUDE_CODE_SUBAGENT_MODEL` as the session set it, if it did. */
  readonly subagentModel?: string | undefined;
  /** `CLAUDE_CODE_SUBAGENT_EFFORT` as the session set it, if it did. */
  readonly subagentEffort?: string | undefined;
  /** The family name the hook fills in for built-in types with a model of their own. */
  readonly ownModelAlias?: string | undefined;
  readonly agents?:
    | Readonly<Record<string, { readonly model?: string | undefined; readonly effort?: unknown }>>
    | undefined;
}

export const CLAUDE_GENERAL_PURPOSE_AGENT_TYPE = "general-purpose";
/** A copy of the bot itself: Claude Code ignores any model or effort for it. */
const CLAUDE_FORK_AGENT_TYPE = "fork";
/** Built-in types with no model of their own, which follow the environment. */
const MODEL_LESS_AGENT_TYPES = new Set([CLAUDE_GENERAL_PURPOSE_AGENT_TYPE, "claude"]);
/** Built-in types whose own model (Haiku or Sonnet) beats the environment. */
const OWN_MODEL_AGENT_TYPES = new Set(["claude-code-guide", "statusline-setup", "web-fetch"]);
const DEFINED_AGENT_TYPES = new Set(["Explore", "Plan"]);

const familyOf = (slug: string | undefined): string | undefined =>
  slug === undefined ? undefined : parseClaudeModelSlug(slug.replace(/\[[^\]]*\]$/, ""))?.family;

/**
 * The model Claude Code runs a helper on when a call names only a family
 * ("sonnet"): the starting model itself when it is of that family, else the
 * newest one. `undefined` when the name is not a family or none is listed.
 */
export function claudeSubagentAliasModel(input: {
  readonly alias: string;
  readonly parentModel: string | undefined;
  readonly slugs: ReadonlyArray<string>;
}): string | undefined {
  const family = input.alias.trim().toLowerCase();
  if (input.parentModel !== undefined && familyOf(input.parentModel) === family) {
    return input.parentModel;
  }
  let newest: { readonly slug: string; readonly version: ReadonlyArray<number> } | undefined;
  for (const slug of input.slugs) {
    const parsed = parseClaudeModelSlug(slug);
    if (parsed?.family !== family) continue;
    if (newest === undefined || isNewer(parsed.version, newest.version)) {
      newest = { slug, version: parsed.version };
    }
  }
  return newest?.slug;
}

function isNewer(left: ReadonlyArray<number>, right: ReadonlyArray<number>): boolean {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

/** What a personal bot session passed Claude Code for its helpers. */
export function claudeSubagentDefaults(personal: {
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly agents: ClaudeSubagentDefaults["agents"];
  /** The models the session's Claude Code knows. */
  readonly slugs: ReadonlyArray<string>;
}): ClaudeSubagentDefaults {
  const subagentModel = personal.env?.CLAUDE_CODE_SUBAGENT_MODEL?.trim() || undefined;
  const subagentEffort = personal.env?.CLAUDE_CODE_SUBAGENT_EFFORT?.trim() || undefined;
  // An Agent call takes a family name only, so an older version cannot be asked for by hook.
  const family = familyOf(subagentModel);
  const ownModelAlias =
    family !== undefined &&
    claudeSubagentAliasModel({
      alias: family,
      parentModel: undefined,
      slugs: personal.slugs,
    }) === subagentModel
      ? family
      : undefined;
  return {
    ...(subagentModel === undefined ? {} : { subagentModel }),
    ...(subagentEffort === undefined ? {} : { subagentEffort }),
    ...(ownModelAlias === undefined ? {} : { ownModelAlias }),
    ...(personal.agents === undefined ? {} : { agents: personal.agents }),
  };
}

const agentTypeOf = (subagentType: unknown): string =>
  (typeof subagentType === "string" ? subagentType.trim() : "") ||
  CLAUDE_GENERAL_PURPOSE_AGENT_TYPE;

/**
 * The `PreToolUse` hook that fills in an Agent call's missing model and effort
 * where Claude Code would not take them from the environment, or `undefined`
 * when the session sets no helper model: a built-in type with its own model
 * (web-fetch on Haiku), and a helper started by a helper, which takes its
 * starter's effort. What the call names is never replaced, and a type that is
 * not built in keeps its own definition.
 */
export function claudeSubagentHook(defaults: ClaudeSubagentDefaults): HookCallback | undefined {
  if (defaults.subagentModel === undefined) return undefined;
  return (hookInput) => {
    if (hookInput.hook_event_name !== "PreToolUse" || hookInput.tool_name !== "Agent") {
      return Promise.resolve({});
    }
    const toolInput =
      typeof hookInput.tool_input === "object" && hookInput.tool_input !== null
        ? (hookInput.tool_input as Record<string, unknown>)
        : {};
    const type = agentTypeOf(toolInput.subagent_type);
    const ownModel = OWN_MODEL_AGENT_TYPES.has(type);
    if (!ownModel && !MODEL_LESS_AGENT_TYPES.has(type) && !DEFINED_AGENT_TYPES.has(type)) {
      return Promise.resolve({});
    }
    const definedEffort = defaults.agents?.[type]?.effort;
    const effort = typeof definedEffort === "string" ? definedEffort : defaults.subagentEffort;
    const filled = {
      ...(ownModel && toolInput.model === undefined && defaults.ownModelAlias !== undefined
        ? { model: defaults.ownModelAlias }
        : {}),
      ...(toolInput.effort === undefined && effort !== undefined ? { effort } : {}),
    };
    if (Object.keys(filled).length === 0) return Promise.resolve({});
    return Promise.resolve({
      hookSpecificOutput: {
        hookEventName: "PreToolUse" as const,
        updatedInput: { ...toolInput, ...filled },
      },
    });
  };
}

/**
 * The model and effort a helper launch that names neither runs on, or an empty
 * result when this session's defaults say nothing about its type. The model can
 * be a family name (see `claudeSubagentAliasModel`). A helper started by a
 * helper passes no parent, whose model and effort are not known here.
 */
export function claudeSubagentLaunchDefault(input: {
  readonly defaults: ClaudeSubagentDefaults;
  readonly subagentType: string | undefined;
  readonly parentModel: string | undefined;
  readonly parentEffort: string | undefined;
}): { readonly model?: string; readonly effort?: string } {
  const { defaults } = input;
  const type = agentTypeOf(input.subagentType);
  const launch = (model: string | undefined, effort: string | undefined) => ({
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  });
  if (type === CLAUDE_FORK_AGENT_TYPE) return launch(input.parentModel, input.parentEffort);
  const sessionEffort = defaults.subagentEffort ?? input.parentEffort;
  const definition = defaults.agents?.[type];
  if (definition !== undefined) {
    const model = definition.model?.trim();
    return launch(
      model === undefined || model === "" || model === "inherit" ? input.parentModel : model,
      typeof definition.effort === "string" ? definition.effort : sessionEffort,
    );
  }
  if (MODEL_LESS_AGENT_TYPES.has(type)) {
    return launch(defaults.subagentModel ?? input.parentModel, sessionEffort);
  }
  // Without the hook these keep Claude Code's own model and effort, which the stream reports.
  if (OWN_MODEL_AGENT_TYPES.has(type) && defaults.subagentModel !== undefined) {
    return launch(defaults.ownModelAlias, defaults.subagentEffort);
  }
  return {};
}
