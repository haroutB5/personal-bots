/**
 * The model and effort a Claude bot's helper (subagent) runs on when its
 * Agent call names neither, so the chat's helper status can say so while it
 * runs instead of guessing the bot's own model. Claude Code picks them from
 * what the session was opened with:
 *
 * - an agent definition the session passed (Explore on Haiku 5.5 at medium)
 *   uses its own model and effort;
 * - a general-purpose helper runs on `CLAUDE_CODE_SUBAGENT_MODEL` when set
 *   (Sonnet 5.5 for an Opus bot), else on the bot's model;
 * - an effort the definition leaves out is the bot's own.
 *
 * Any other agent type (a plugin's own agent, a built-in with its own model)
 * is not known here and gets nothing: the stream's own model report corrects
 * it once the helper speaks.
 */
export interface ClaudeSubagentDefaults {
  /** `CLAUDE_CODE_SUBAGENT_MODEL` as the session set it, if it did. */
  readonly subagentModel?: string | undefined;
  readonly agents?:
    | Readonly<Record<string, { readonly model?: string | undefined; readonly effort?: unknown }>>
    | undefined;
}

export const CLAUDE_GENERAL_PURPOSE_AGENT_TYPE = "general-purpose";

/** What a personal bot session passed Claude Code for its helpers. */
export function claudeSubagentDefaults(personal: {
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly agents:
    | Readonly<Record<string, { readonly model?: string | undefined; readonly effort?: unknown }>>
    | undefined;
}): ClaudeSubagentDefaults {
  const subagentModel = personal.env?.CLAUDE_CODE_SUBAGENT_MODEL?.trim();
  return {
    ...(subagentModel === undefined || subagentModel === "" ? {} : { subagentModel }),
    ...(personal.agents === undefined ? {} : { agents: personal.agents }),
  };
}

/**
 * The model and effort a model-less helper launch runs on, or an empty result
 * when this session's defaults say nothing about its type.
 */
export function claudeSubagentLaunchDefault(input: {
  readonly defaults: ClaudeSubagentDefaults;
  readonly subagentType: string | undefined;
  readonly parentModel: string;
  readonly parentEffort: string | undefined;
}): { readonly model?: string; readonly effort?: string } {
  const type = input.subagentType?.trim() || CLAUDE_GENERAL_PURPOSE_AGENT_TYPE;
  const definition = input.defaults.agents?.[type];
  const parentEffort =
    input.parentEffort === undefined ? {} : ({ effort: input.parentEffort } as const);
  if (definition !== undefined) {
    const model = definition.model?.trim();
    const effort = typeof definition.effort === "string" ? definition.effort : undefined;
    return {
      model: model === undefined || model === "" || model === "inherit" ? input.parentModel : model,
      ...(effort === undefined ? parentEffort : { effort }),
    };
  }
  if (type !== CLAUDE_GENERAL_PURPOSE_AGENT_TYPE) return {};
  return { model: input.defaults.subagentModel ?? input.parentModel, ...parentEffort };
}
