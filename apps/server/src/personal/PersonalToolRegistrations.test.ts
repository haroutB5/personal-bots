/**
 * A personal bot is never told to use a tool it cannot list: the served
 * registrations (`McpHttpServer.layerRegistrations`) against every prompt each
 * kind of bot gets, for each provider. The 29b9d2fb99 merge broke both sides.
 * Each provider's prompt is built from the same builders its adapter calls,
 * in the adapter's order (Antigravity and OpenCode v2 included).
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { Tool } from "effect/ai";
import { ANTIGRAVITY_DEFAULT_MODEL, ProviderInstanceId } from "@t3tools/contracts";
import {
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import {
  buildRuntimeInstructions,
  withBotInstructions,
} from "@t3tools/provider-core/server/runtimeInstructions";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { advertisedJsonSchema } from "../mcp/advertisedJsonSchema.ts";
import { ADVERTISED_TOOLKITS } from "../mcp/advertisedTools.ts";
import { toolkitsRegisteredBy, toolNamesRegisteredBy } from "../mcp/mcpRegistrations.ts";
import type { McpPersonalBotScope } from "../mcp/McpInvocationContext.ts";
import {
  personalVisibleToolNames,
  type PersonalToolVisibility,
  registeredToolNames,
  toolGlobMatches,
  WIDEST_PERSONAL_VISIBILITY,
} from "../mcp/personalToolVisibility.ts";
import { TOOL_SEARCH_DESCRIPTION } from "../mcp/toolkits/toolSearch/tools.ts";
import * as ClaudeAdapter from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import type { ClaudeModelCatalog } from "../provider/ClaudeModelCatalog.ts";
import { buildCodexAdditionalContext } from "../provider/CodexDeveloperInstructions.ts";
import { personalBotSystemInstructions } from "./personalBotInstructions.ts";
import { PERSONAL_BOT_DISALLOWED_TOOLS } from "./personalContextBudget.ts";
import { personalClaudeQueryOptions } from "./providerHooks/claudeQueryOptions.ts";

const SERVED = toolNamesRegisteredBy(McpHttpServer.layerRegistrations);

const DESKTOP_TOOLS = [
  "computer_screenshot",
  "computer_cursor_position",
  "computer_click",
  "computer_zoom",
  "computer_move",
  "computer_type",
  "computer_key",
  "computer_scroll",
  "computer_drag",
  "computer_mouse_down",
  "computer_mouse_up",
  "computer_hold_key",
  "computer_release",
];

/**
 * Tools a prompt may name for a bot that cannot list them, because the
 * sentence says when they apply ("In a group chat ...").
 */
const CONDITIONAL_MENTIONS: Readonly<Record<string, (bot: McpPersonalBotScope) => boolean>> = {
  call_vote: (bot) => !bot.isGroup,
  cast_vote: (bot) => !bot.isGroup,
  // "When the user sends a message while you work": a group member never gets one mid-turn.
  send_to_user: (bot) => bot.isGroup,
};

interface BotKind {
  readonly kind: "lead" | "member" | "group" | "task" | "routine";
  readonly bot: McpPersonalBotScope;
  readonly lead: boolean;
  readonly personalTaskChat: boolean;
}

const KINDS: ReadonlyArray<BotKind> = [
  { kind: "lead", bot: { isLead: true, isGroup: false }, lead: true, personalTaskChat: false },
  { kind: "member", bot: { isLead: false, isGroup: false }, lead: false, personalTaskChat: false },
  { kind: "group", bot: { isLead: false, isGroup: true }, lead: false, personalTaskChat: false },
  { kind: "task", bot: { isLead: false, isGroup: false }, lead: false, personalTaskChat: true },
  { kind: "routine", bot: { isLead: false, isGroup: false }, lead: false, personalTaskChat: false },
];

const CASES = KINDS.flatMap((kind) =>
  [false, true].flatMap((hasDevice) =>
    [false, true].map((hasPreview) => ({ ...kind, hasDevice, hasPreview })),
  ),
);

const MODEL_CATALOG: ClaudeModelCatalog = {
  models: ["claude-opus-5-5", "claude-sonnet-5-5"].map((slug) => ({
    model: { slug, name: slug, isCustom: false, capabilities: { optionDescriptors: [] } },
    runtime: {},
    compatibility: {},
  })),
};

const botPrompt = (kind: BotKind) =>
  personalBotSystemInstructions({
    name: "Testy",
    title: "QA",
    instructions: "Be brief.",
    model: "claude-opus-5-5",
    effort: "high",
    memoryAutoSave: true,
    lead: kind.lead,
  });

/** The provider whose bots list t3_background_wait ("background-wait" capability). */
const BACKGROUND_WAIT_PROVIDER = "claudeAgent";

/** What each provider that runs bots puts in a bot session's instructions. */
const promptsFor = (
  kind: BotKind & { readonly hasDevice: boolean; readonly hasPreview: boolean },
): Record<string, string> => {
  const persona = botPrompt(kind);
  const claude = ClaudeAdapter.makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    modelCatalog: MODEL_CATALOG,
    nativeThreadId: `tools-${kind.kind}`,
    resume: false,
    cwd: "/workspace",
    mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1:1/mcp" } },
    deviceToolsAvailable: kind.hasDevice,
    systemInstructions: persona,
    personal: personalClaudeQueryOptions({
      personalBot: true,
      personalTaskChat: kind.personalTaskChat,
      model: "claude-opus-5-5",
      modelCatalog: MODEL_CATALOG,
      configuredAutoCompactWindow: undefined,
      protectedPaths: {
        stateDir: "/state",
        dbPath: "/state/state.sqlite",
        secretsDir: "/state/secrets",
        logsDir: "/state/logs",
      },
      pluginDirs: [],
      hasMcpSession: true,
    }),
  });
  const systemPrompt = claude.systemPrompt;
  const codex = buildCodexAdditionalContext(
    { model: "gpt-5.5" },
    { browser: kind.hasPreview, device: kind.hasDevice },
    persona,
  );
  const runtime = (harness: string) =>
    buildRuntimeInstructions({ harness, pullRequestLinking: false });
  // ACP adapter (provider-acp adapter.ts): T3's notes on the prompt, then the runtime notes
  // with the bot's instructions. ACP always adds the browser section.
  const acpPrompt = t3AcpPromptWithInstructions({
    prompt: "hi",
    state: {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: kind.hasDevice,
      hasBrowserTools: kind.hasPreview,
      personalBot: true,
    },
  });
  return {
    claudeAgent:
      typeof systemPrompt === "object" && systemPrompt !== null && "append" in systemPrompt
        ? String(systemPrompt.append)
        : "",
    codex: Object.values(codex)
      .map((entry) => entry.value)
      .join("\n\n"),
    opencode: [
      t3OrchestrationSystemPrompt(true, kind.hasDevice, kind.hasPreview, true) ?? "",
      runtime("OpenCode"),
      persona,
    ].join("\n\n"),
    cursor: [
      t3OrchestrationPrompt({
        prompt: "hi",
        hasT3Mcp: true,
        hasDeviceTools: kind.hasDevice,
        hasBrowserTools: kind.hasPreview,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        personalBot: true,
      }),
      runtime("Cursor"),
      persona,
    ].join("\n\n"),
    // OpenCode v2 (provider-opencode v2/adapter.ts): runtime notes with the bot's
    // instructions, then T3's orchestration prompt, as one instructions entry.
    opencode2: [
      withBotInstructions(
        buildRuntimeInstructions({
          harness: "OpenCode",
          model: "gpt-5.5",
          pullRequestLinking: false,
        }),
        persona,
      ),
      t3OrchestrationSystemPrompt(true, kind.hasDevice, kind.hasPreview, true) ?? "",
    ].join("\n\n"),
    // ACP always adds the browser section, so it is checked with the browser on.
    ...(kind.hasPreview
      ? {
          acp: [acpPrompt, persona].join("\n\n"),
          // Antigravity runs on the ACP adapter with runtimeHarness "Antigravity"; a bot's
          // session gets no PULL_REQUEST_LINKING_INSTRUCTIONS append (AntigravityAdapter).
          antigravity: [
            acpPrompt,
            withBotInstructions(
              buildRuntimeInstructions({
                harness: "Antigravity",
                model: ANTIGRAVITY_DEFAULT_MODEL,
                pullRequestLinking: false,
              }),
              persona,
            ),
          ].join("\n\n"),
        }
      : {}),
  };
};

/**
 * The tool names a prompt uses: any registered name, any `t3_*` name, and
 * any family glob such as `preview_*` (with the `mcp__t3-code__` prefix
 * Claude's copy adds removed).
 */
const namedTools = (text: string): ReadonlyArray<string> => {
  const registered = new Set([...SERVED, ...registeredToolNames()]);
  const tokens = text.replace(/mcp__t3-code__/g, "").match(/[*a-z0-9_]+/g) ?? [];
  return [
    ...new Set(
      tokens.filter(
        (token) =>
          registered.has(token) ||
          // t3_code_* are the context keys and tags around the instructions.
          (/^t3_[a-z]/.test(token) && !token.startsWith("t3_code_")) ||
          (token.includes("*") &&
            /[a-z]/.test(token) &&
            [...registered].some((name) => toolGlobMatches(token, name))),
      ),
    ),
  ];
};

/** The built-ins a bot's Claude session does not get that `text` names. */
const namesDisallowedBuiltIns = (text: string): ReadonlyArray<string> =>
  PERSONAL_BOT_DISALLOWED_TOOLS.filter((name) =>
    new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(text),
  );

/** Names `visibility` would be wrong to be told about. */
const unlistable = (names: ReadonlyArray<string>, visibility: PersonalToolVisibility) => {
  const visible = personalVisibleToolNames(visibility).filter(
    (name) => SERVED.includes(name) || name === "tool_call",
  );
  return names.filter((name) => {
    if (name.includes("*")) return !visible.some((tool) => toolGlobMatches(name, tool));
    if (visible.includes(name)) return false;
    return CONDITIONAL_MENTIONS[name]?.(visibility.bot) !== true;
  });
};

describe("personal tool registrations", () => {
  it("serves exactly the toolkits the visibility list names, desktop included", () => {
    expect([...SERVED].sort()).toEqual(
      [...new Set([...registeredToolNames(), "tool_search", "tool_call"])].sort(),
    );
    for (const name of DESKTOP_TOOLS) expect(SERVED).toContain(name);
    const advertised = ADVERTISED_TOOLKITS.flatMap((toolkit) => Object.keys(toolkit.tools));
    expect(advertised.filter((name) => !SERVED.includes(name))).toEqual([]);
  });

  it("lists the desktop tools to every kind of bot, and t3_background_wait to Claude bots only", () => {
    for (const entry of CASES) {
      for (const hasBackgroundWait of [false, true]) {
        const visible = personalVisibleToolNames({ ...entry, hasBackgroundWait });
        expect(DESKTOP_TOOLS.filter((name) => !visible.includes(name))).toEqual([]);
        expect(visible.includes("t3_background_wait")).toBe(hasBackgroundWait);
      }
    }
  });

  it("covers every provider that runs bots, Antigravity and OpenCode v2 included", () => {
    const withBrowser = CASES.find((entry) => entry.hasPreview);
    expect(withBrowser).toBeDefined();
    expect(Object.keys(promptsFor(withBrowser!)).sort()).toEqual(
      ["acp", "antigravity", "claudeAgent", "codex", "cursor", "opencode", "opencode2"].sort(),
    );
  });

  it.each(
    CASES.map(
      (entry) =>
        [`${entry.kind} device=${entry.hasDevice} browser=${entry.hasPreview}`, entry] as const,
    ),
  )("names only tools a %s bot can list, in every provider's prompt", (_label, entry) => {
    const problems = Object.entries(promptsFor(entry)).flatMap(([provider, text]) =>
      unlistable(namedTools(text), {
        ...entry,
        hasBackgroundWait: provider === BACKGROUND_WAIT_PROVIDER,
      }).map((name) => `${provider}: ${name}`),
    );
    expect(problems).toEqual([]);
  });

  // 1.67.73 takes these built-ins away from a bot's Claude session (personalContextBudget.ts),
  // so no bot prompt may name one, not even to say "don't": e.g. a reminder is create_routine,
  // never CronCreate. Each prompt must be the bot's whole prompt (its own instructions and
  // the app rule that names create_routine), so an empty or cut one cannot pass (review of
  // 32a41959ab68).
  it.each(
    CASES.map(
      (entry) =>
        [`${entry.kind} device=${entry.hasDevice} browser=${entry.hasPreview}`, entry] as const,
    ),
  )("names no disallowed built-in in a %s bot's prompt, for any provider", (_label, entry) => {
    const prompts = Object.entries(promptsFor(entry));
    expect(prompts.length).toBeGreaterThanOrEqual(5);
    for (const [provider, text] of prompts) {
      expect({ provider, persona: text.includes("Be brief.") }).toEqual({
        provider,
        persona: true,
      });
      expect({ provider, routine: text.includes("create_routine") }).toEqual({
        provider,
        routine: true,
      });
    }
    const problems = prompts.flatMap(([provider, text]) =>
      namesDisallowedBuiltIns(text).map((name) => `${provider}: ${name}`),
    );
    expect(problems).toEqual([]);
  });

  // Owner decision bot-background-move-note (23 Dec 2026), accepted.
  it("tells a Claude bot who moved a command to the background", () => {
    const prompt = promptsFor({ ...KINDS[0]!, hasDevice: false, hasPreview: false }).claudeAgent;
    expect(prompt).toContain('"Manually backgrounded by user" means T3 Code moved it');
  });

  it("names no disallowed built-in in any tool the server lists", () => {
    const toolkits = toolkitsRegisteredBy(McpHttpServer.layerRegistrations);
    const tools = toolkits.flatMap((toolkit) => Object.values(toolkit.tools));
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(SERVED.length);
    const problems = tools.flatMap((tool) => {
      const description = Tool.getDescription(tool) ?? "";
      expect({ tool: tool.name, described: description.length > 0 }).toEqual({
        tool: tool.name,
        described: true,
      });
      const listed = JSON.stringify({ description, inputSchema: advertisedJsonSchema(tool) });
      return namesDisallowedBuiltIns(listed).map((name) => `${tool.name}: ${name}`);
    });
    expect(problems).toEqual([]);
    expect(namesDisallowedBuiltIns(TOOL_SEARCH_DESCRIPTION)).toEqual([]);
    // The check itself finds one.
    expect(namesDisallowedBuiltIns("Use CronCreate for a reminder.")).toEqual(["CronCreate"]);
  });

  it("names in tool_search's description only tools the widest bot can list", () => {
    expect(unlistable(namedTools(TOOL_SEARCH_DESCRIPTION), WIDEST_PERSONAL_VISIBILITY)).toEqual([]);
    // Every tool the widest bot lists is reachable from the description by glob or name.
    const named = namedTools(TOOL_SEARCH_DESCRIPTION);
    const unreachable = personalVisibleToolNames(WIDEST_PERSONAL_VISIBILITY).filter(
      (tool) =>
        tool !== "tool_search" &&
        tool !== "tool_call" &&
        !named.some((glob) => toolGlobMatches(glob, tool)),
    );
    expect(unreachable).toEqual([]);
  });

  it("names no hidden or unknown tool in the strings of the personal-bot code", () => {
    const root = NodePath.join(import.meta.dirname);
    // secretRedaction.baseline.ts is 1.67.73's masker, frozen for a test: no bot is sent it.
    const files = NodeFS.readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
      (file) =>
        file.endsWith(".ts") &&
        !file.endsWith(".test.ts") &&
        file !== "secretRedaction.baseline.ts",
    );
    const problems = files.flatMap((file) => {
      // Comments may name desktop tools; only the text a bot can be sent counts.
      const code = NodeFS.readFileSync(NodePath.join(root, file), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|\s)\/\/.*$/gm, "$1");
      return unlistable(namedTools(code), WIDEST_PERSONAL_VISIBILITY).map(
        (name) => `${file}: ${name}`,
      );
    });
    expect(problems).toEqual([]);
  });
});
