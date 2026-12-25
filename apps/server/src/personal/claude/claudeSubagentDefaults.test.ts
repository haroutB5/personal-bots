import type { HookInput } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vite-plus/test";

import {
  claudeSubagentAliasModel,
  claudeSubagentDefaults,
  claudeSubagentHook,
  claudeSubagentLaunchDefault,
} from "./claudeSubagentDefaults.ts";

const slugs = [
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "claude-sonnet-5",
];
const HELPER = { model: "claude-sonnet-5-6", effort: "high" };
const bot = claudeSubagentDefaults({
  env: {
    CLAUDE_CODE_SUBAGENT_MODEL: "claude-sonnet-5-6",
    CLAUDE_CODE_SUBAGENT_EFFORT: "high",
    OTHER: "x",
  },
  agents: { Explore: HELPER, Plan: HELPER },
  slugs,
});
const switchedOff = claudeSubagentDefaults({ env: { A: "1" }, agents: undefined, slugs });

const launch = (
  subagentType: string | undefined,
  defaults = bot,
  parent: { readonly parentModel?: string; readonly parentEffort?: string } = {
    parentModel: "claude-opus-5-5",
    parentEffort: "low",
  },
) =>
  claudeSubagentLaunchDefault({
    defaults,
    subagentType,
    parentModel: parent.parentModel,
    parentEffort: parent.parentEffort,
  });

describe("claudeSubagentLaunchDefault", () => {
  it("names the helper default, not the bot's model or effort", () => {
    for (const type of [undefined, "general-purpose", "claude", "Explore", "Plan"]) {
      expect(launch(type)).toEqual(HELPER);
    }
  });

  it("says the same for a helper started by a helper, whose parent is not known", () => {
    expect(launch("general-purpose", bot, {})).toEqual(HELPER);
  });

  it("names the family the hook asks for on a type with its own model", () => {
    expect(launch("web-fetch")).toEqual({ model: "sonnet", effort: "high" });
  });

  it("keeps a fork on the bot's own model and effort", () => {
    expect(launch("fork")).toEqual({ model: "claude-opus-5-5", effort: "low" });
  });

  it("falls back to the bot's own model and effort when the defaults are off", () => {
    expect(launch(undefined, switchedOff)).toEqual({ model: "claude-opus-5-5", effort: "low" });
    expect(launch("web-fetch", switchedOff)).toEqual({});
    expect(launch("Review", { agents: { Review: { model: "inherit" } } })).toEqual({
      model: "claude-opus-5-5",
      effort: "low",
    });
  });

  it("says nothing about an agent type it does not know", () => {
    expect(launch("my-plugin:reviewer")).toEqual({});
  });
});

describe("claudeSubagentAliasModel", () => {
  it("is the newest of the family, or the parent's own version of it", () => {
    const alias = (name: string, parentModel?: string) =>
      claudeSubagentAliasModel({ alias: name, parentModel, slugs });
    expect(alias("sonnet", "claude-opus-5-5")).toBe("claude-sonnet-5-6");
    expect(alias("sonnet", "claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    expect(alias("opus", "claude-opus-5-5[1m]")).toBe("claude-opus-5-5[1m]");
    expect(alias("opus", "claude-haiku-5-5")).toBe("claude-opus-5-6");
    expect(alias("claude-opus-5-5", "claude-haiku-5-5")).toBeUndefined();
  });
});

describe("claudeSubagentHook", () => {
  const run = async (tool_input: Record<string, unknown>, defaults = bot, tool_name = "Agent") => {
    const output = await claudeSubagentHook(defaults)?.(
      { hook_event_name: "PreToolUse", tool_name, tool_input } as HookInput,
      "toolu",
      { signal: new AbortController().signal },
    );
    return (output as { hookSpecificOutput?: { updatedInput?: unknown } } | undefined)
      ?.hookSpecificOutput?.updatedInput;
  };

  it("fills in the model only where a type has its own, and the effort everywhere", async () => {
    expect(await run({ prompt: "p", subagent_type: "web-fetch" })).toEqual({
      prompt: "p",
      subagent_type: "web-fetch",
      model: "sonnet",
      effort: "high",
    });
    expect(await run({ prompt: "p" })).toEqual({ prompt: "p", effort: "high" });
    expect(await run({ subagent_type: "Plan" })).toEqual({ subagent_type: "Plan", effort: "high" });
  });

  it("never replaces what the call names", async () => {
    expect(await run({ subagent_type: "web-fetch", model: "haiku" })).toEqual({
      subagent_type: "web-fetch",
      model: "haiku",
      effort: "high",
    });
    expect(await run({ model: "opus", effort: "low" })).toBeUndefined();
    expect(
      await run({ subagent_type: "web-fetch", model: "haiku", effort: "low" }),
    ).toBeUndefined();
  });

  it("leaves forks, plugin agents and other tools alone", async () => {
    expect(await run({ subagent_type: "fork" })).toBeUndefined();
    expect(await run({ subagent_type: "my-plugin:reviewer" })).toBeUndefined();
    expect(await run({ prompt: "p" }, bot, "Read")).toBeUndefined();
  });

  it("does not ask for a family whose newest model is not the one set, and is off with it", async () => {
    const pinned = claudeSubagentDefaults({
      env: { CLAUDE_CODE_SUBAGENT_MODEL: "claude-sonnet-5-5" },
      agents: undefined,
      slugs,
    });
    expect(await run({ subagent_type: "web-fetch" }, pinned)).toBeUndefined();
    expect(claudeSubagentHook(switchedOff)).toBeUndefined();
  });
});
