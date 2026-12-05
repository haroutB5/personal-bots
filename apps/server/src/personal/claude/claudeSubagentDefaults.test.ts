import { describe, expect, it } from "vite-plus/test";

import { claudeSubagentDefaults, claudeSubagentLaunchDefault } from "./claudeSubagentDefaults.ts";

const opusBot = claudeSubagentDefaults({
  env: { CLAUDE_CODE_SUBAGENT_MODEL: "claude-sonnet-5-5", OTHER: "x" },
  agents: { Explore: { model: "claude-haiku-5-5", effort: "medium" } },
});

describe("claudeSubagentLaunchDefault", () => {
  it("runs an Opus bot's model-less helper on Sonnet 5.5 at the bot's effort", () => {
    expect(
      claudeSubagentLaunchDefault({
        defaults: opusBot,
        subagentType: undefined,
        parentModel: "claude-opus-5-5",
        parentEffort: "high",
      }),
    ).toEqual({ model: "claude-sonnet-5-5", effort: "high" });
    expect(
      claudeSubagentLaunchDefault({
        defaults: opusBot,
        subagentType: "general-purpose",
        parentModel: "claude-opus-5-5",
        parentEffort: "medium",
      }),
    ).toEqual({ model: "claude-sonnet-5-5", effort: "medium" });
  });

  it("runs Explore on its own definition: Haiku 5.5 at medium", () => {
    expect(
      claudeSubagentLaunchDefault({
        defaults: opusBot,
        subagentType: "Explore",
        parentModel: "claude-opus-5-5",
        parentEffort: "high",
      }),
    ).toEqual({ model: "claude-haiku-5-5", effort: "medium" });
  });

  it("keeps a Sonnet bot's helper on the bot's own model and effort", () => {
    expect(
      claudeSubagentLaunchDefault({
        defaults: claudeSubagentDefaults({ env: { A: "1" }, agents: undefined }),
        subagentType: undefined,
        parentModel: "claude-sonnet-5-5",
        parentEffort: "low",
      }),
    ).toEqual({ model: "claude-sonnet-5-5", effort: "low" });
  });

  it("uses the bot's effort when a definition leaves it out, and the bot's model for inherit", () => {
    expect(
      claudeSubagentLaunchDefault({
        defaults: { agents: { Review: { model: "inherit" } } },
        subagentType: "Review",
        parentModel: "claude-opus-5-5",
        parentEffort: "xhigh",
      }),
    ).toEqual({ model: "claude-opus-5-5", effort: "xhigh" });
  });

  it("says nothing about an agent type it does not know", () => {
    expect(
      claudeSubagentLaunchDefault({
        defaults: opusBot,
        subagentType: "claude-code-guide",
        parentModel: "claude-opus-5-5",
        parentEffort: "high",
      }),
    ).toEqual({});
  });

  it("leaves the effort out when the bot has none set", () => {
    expect(
      claudeSubagentLaunchDefault({
        defaults: opusBot,
        subagentType: undefined,
        parentModel: "claude-opus-5-5",
        parentEffort: undefined,
      }),
    ).toEqual({ model: "claude-sonnet-5-5" });
  });
});
