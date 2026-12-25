import { assert, describe, it } from "@effect/vitest";

import {
  botSubagentAgents,
  botSubagentEffort,
  botSubagentEnvironment,
  botSubagentModel,
  resolveTextGenerationModel,
  textGenerationBackgroundEffort,
  textGenerationFallbackModel,
} from "./claudeBackgroundModels.ts";

describe("background text jobs", () => {
  it("default to Haiku 5.5 at low effort", () => {
    assert.strictEqual(resolveTextGenerationModel("claude-haiku-5-5", {}), "claude-haiku-5-5");
    assert.strictEqual(textGenerationBackgroundEffort({}), "low");
    assert.strictEqual(textGenerationFallbackModel("claude-haiku-5-5"), "claude-haiku-4-5");
  });

  it("can be pinned back to Haiku 4.5, which then has no retry", () => {
    const env = { PERSONAL_TEXTGEN_MODEL: " claude-haiku-4-5 " };
    const model = resolveTextGenerationModel("claude-haiku-5-5", env);
    assert.strictEqual(model, "claude-haiku-4-5");
    assert.isUndefined(textGenerationFallbackModel(model));
  });

  it("ignore a pin that is not a Claude model, and never touch a model the owner chose", () => {
    assert.strictEqual(
      resolveTextGenerationModel("claude-haiku-5-5", { PERSONAL_TEXTGEN_MODEL: "gpt-6" }),
      "claude-haiku-5-5",
    );
    assert.strictEqual(
      resolveTextGenerationModel("claude-sonnet-5-5", {
        PERSONAL_TEXTGEN_MODEL: "claude-haiku-4-5",
      }),
      "claude-sonnet-5-5",
    );
    assert.isUndefined(textGenerationFallbackModel("claude-sonnet-5-5"));
  });

  it("read the effort from the environment: a level, off, or the default for nonsense", () => {
    assert.strictEqual(textGenerationBackgroundEffort({ PERSONAL_TEXTGEN_EFFORT: "High" }), "high");
    assert.isNull(textGenerationBackgroundEffort({ PERSONAL_TEXTGEN_EFFORT: "off" }));
    assert.isNull(textGenerationBackgroundEffort({ PERSONAL_TEXTGEN_EFFORT: "0" }));
    assert.strictEqual(textGenerationBackgroundEffort({ PERSONAL_TEXTGEN_EFFORT: "turbo" }), "low");
    assert.strictEqual(textGenerationBackgroundEffort({ PERSONAL_TEXTGEN_EFFORT: " " }), "low");
  });
});

describe("a Claude bot's helpers", () => {
  const input = (mainModel: string | undefined, env: Record<string, string> = {}) => ({
    personalBot: true,
    mainModel,
    modelKnown: () => true,
    env,
  });

  it("run on Sonnet 5.6 at high effort whatever Claude model the bot is on", () => {
    for (const model of [
      "claude-opus-5-6",
      "claude-opus-5-5[1m]",
      "claude-fable-5-2",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
    ]) {
      assert.deepStrictEqual(botSubagentEnvironment(input(model)), {
        CLAUDE_CODE_SUBAGENT_MODEL: "claude-sonnet-5-6",
        CLAUDE_CODE_SUBAGENT_EFFORT: "high",
      });
      const agents = botSubagentAgents(input(model));
      assert.deepStrictEqual(Object.keys(agents ?? {}), ["Explore", "Plan"]);
      for (const agent of Object.values(agents ?? {})) {
        assert.strictEqual(agent.model, "claude-sonnet-5-6");
        assert.strictEqual(agent.effort, "high");
      }
    }
  });

  it("are left alone for a plain thread or a bot on another provider's model", () => {
    for (const other of [
      { ...input("claude-opus-5-6"), personalBot: false },
      input("gpt-6-luna"),
      input("deepseek-v4-flash"),
      input(undefined),
    ]) {
      assert.deepStrictEqual(botSubagentEnvironment(other), {});
      assert.isUndefined(botSubagentAgents(other));
    }
  });

  it("stay on the bot's model when the installed Claude Code does not know theirs", () => {
    const old = {
      ...input("claude-opus-5-5"),
      modelKnown: (slug: string) => slug !== "claude-sonnet-5-6",
    };
    assert.deepStrictEqual(botSubagentEnvironment(old), { CLAUDE_CODE_SUBAGENT_EFFORT: "high" });
    assert.isUndefined(botSubagentAgents(old));
  });

  it("take a model and an effort from the environment, each with its own kill switch", () => {
    const env = {
      PERSONAL_SUBAGENT_MODEL: "claude-haiku-5-5",
      PERSONAL_SUBAGENT_EFFORT: "medium",
    };
    assert.deepStrictEqual(botSubagentEnvironment(input("claude-opus-5-6", env)), {
      CLAUDE_CODE_SUBAGENT_MODEL: "claude-haiku-5-5",
      CLAUDE_CODE_SUBAGENT_EFFORT: "medium",
    });
    const agents = botSubagentAgents(input("claude-opus-5-6", env));
    for (const name of ["Explore", "Plan"]) {
      assert.strictEqual(agents?.[name]?.model, "claude-haiku-5-5");
      assert.strictEqual(agents?.[name]?.effort, "medium");
    }

    const off = { PERSONAL_SUBAGENT_MODEL: "off", PERSONAL_SUBAGENT_EFFORT: "off" };
    assert.deepStrictEqual(botSubagentEnvironment(input("claude-opus-5-6", off)), {});
    assert.isUndefined(botSubagentAgents(input("claude-opus-5-6", off)));

    const effortOff = botSubagentAgents(
      input("claude-opus-5-6", { PERSONAL_SUBAGENT_EFFORT: "off" }),
    );
    assert.strictEqual(effortOff?.Plan?.model, "claude-sonnet-5-6");
    assert.isUndefined(effortOff?.Plan?.effort);

    assert.strictEqual(botSubagentModel({ PERSONAL_SUBAGENT_MODEL: "x" }), "claude-sonnet-5-6");
    assert.strictEqual(botSubagentEffort({ PERSONAL_SUBAGENT_EFFORT: "loud" }), "high");
  });

  it("let Explore be set apart from the rest", () => {
    const agents = botSubagentAgents(
      input("claude-opus-5-6", {
        PERSONAL_EXPLORE_MODEL: "claude-haiku-5-5",
        PERSONAL_EXPLORE_EFFORT: "medium",
      }),
    );
    assert.strictEqual(agents?.Explore?.model, "claude-haiku-5-5");
    assert.strictEqual(agents?.Explore?.effort, "medium");
    assert.strictEqual(agents?.Plan?.model, "claude-sonnet-5-6");
    assert.deepStrictEqual(
      Object.keys(
        botSubagentAgents(input("claude-opus-5-6", { PERSONAL_EXPLORE_MODEL: "off" })) ?? {},
      ),
      ["Plan"],
    );
  });

  it("cannot change files or start helpers from Explore or Plan", () => {
    const agents = botSubagentAgents(input("claude-opus-5-6"));
    for (const agent of [agents?.Explore, agents?.Plan]) {
      for (const tool of ["Edit", "Write", "NotebookEdit", "Agent"]) {
        assert.include(agent?.disallowedTools ?? [], tool);
      }
      assert.match(agent?.prompt ?? "", /never change anything/);
    }
  });
});
