import { describe, expect, it } from "@effect/vitest";

import type { ClaudeModelCatalog } from "../../provider/ClaudeModelCatalog.ts";
import { personalClaudeQueryOptions } from "./claudeQueryOptions.ts";

const modelEntry = (slug: string) => ({
  model: { slug, name: slug, isCustom: false, capabilities: { optionDescriptors: [] } },
  runtime: {},
  compatibility: {},
});

const MODEL_CATALOG: ClaudeModelCatalog = {
  models: ["claude-opus-5-5", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-haiku-5-5"].map(
    modelEntry,
  ),
};

const SWITCHES = [
  "T3CODE_PERSONAL_SCHEDULERS",
  "PERSONAL_READ_LARGE_GUARD",
  "PERSONAL_EXPLORE_MODEL",
  "PERSONAL_EXPLORE_EFFORT",
  "PERSONAL_SUBAGENT_MODEL",
  "PERSONAL_SUBAGENT_EFFORT",
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_SUBAGENT_EFFORT",
] as const;

const withSwitches = <T>(values: Readonly<Record<string, string>>, run: () => T): T => {
  const previous = new Map<string, string | undefined>();
  for (const name of SWITCHES) previous.set(name, process.env[name]);
  for (const name of SWITCHES) delete process.env[name];
  Object.assign(process.env, values);
  try {
    return run();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
};

const input = (model: string) => ({
  personalBot: true,
  personalTaskChat: false,
  model,
  modelCatalog: MODEL_CATALOG,
  configuredAutoCompactWindow: undefined,
  protectedPaths: {
    stateDir: "/state",
    dbPath: "/state/state.sqlite",
    secretsDir: "/state/secrets",
    logsDir: "/state/logs",
  },
  pluginDirs: [],
  hasMcpSession: false,
});

describe("personalClaudeQueryOptions", () => {
  it("takes the session-only schedulers and app-only built-ins away from a bot, never from other threads (1.67.73)", () => {
    const blocked = [
      "CronCreate",
      "CronList",
      "CronDelete",
      "ScheduleWakeup",
      "RemoteTrigger",
      "PushNotification",
      "EnterWorktree",
      "ExitWorktree",
      "SendToProject",
      "SendToProjectContext",
      "DesignSync",
    ];
    const bot = withSwitches({}, () => personalClaudeQueryOptions(input("claude-sonnet-5-5")));
    for (const name of blocked) expect(bot.disallowedTools).toContain(name);
    // Plan mode can be set on a bot's thread, and ExitPlanMode is the only way out of it.
    for (const name of [
      "Monitor",
      "TaskStop",
      "SendMessage",
      "ListAgents",
      "EnterPlanMode",
      "ExitPlanMode",
    ]) {
      expect(bot.disallowedTools).not.toContain(name);
    }
    // A thread that is not a personal bot's keeps every built-in.
    const other = withSwitches({}, () =>
      personalClaudeQueryOptions({ ...input("claude-sonnet-5-5"), personalBot: false }),
    );
    expect(other.disallowedTools).toBeUndefined();
  });

  it("registers the Read guard by default and drops it with PERSONAL_READ_LARGE_GUARD=off", () => {
    const on = withSwitches({}, () => personalClaudeQueryOptions(input("claude-sonnet-5-5")));
    expect(on.hooks?.PreToolUse?.[0]?.matcher).toBe("Read");

    const off = withSwitches({ PERSONAL_READ_LARGE_GUARD: "off" }, () =>
      personalClaudeQueryOptions(input("claude-sonnet-5-5")),
    );
    expect(off.hooks?.PreToolUse?.map((hook) => hook.matcher)).toEqual(["Agent"]);
  });

  it("runs every helper on Sonnet 5.6 at high effort, on a bot of any Claude model", () => {
    for (const model of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]) {
      const options = withSwitches({}, () => personalClaudeQueryOptions(input(model)));
      expect(options.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBe("claude-sonnet-5-6");
      expect(options.env?.CLAUDE_CODE_SUBAGENT_EFFORT).toBe("high");
      for (const name of ["Explore", "Plan"]) {
        expect(options.agents?.[name]?.model).toBe("claude-sonnet-5-6");
        expect(options.agents?.[name]?.effort).toBe("high");
      }
      expect(options.hooks?.PreToolUse?.map((hook) => hook.matcher)).toEqual(["Read", "Agent"]);
      expect(options.subagentDefaults).toMatchObject({
        subagentModel: "claude-sonnet-5-6",
        subagentEffort: "high",
        ownModelAlias: "sonnet",
      });
    }
  });

  it("adds the release-wait hook for a bot that has a chat to wake, and for nobody else", () => {
    const releaseWait = { baseDir: "/tmp/hbots-test-base", threadId: "chat-1" };
    const matchers = (
      extra: Partial<Parameters<typeof personalClaudeQueryOptions>[0]>,
      env: Record<string, string> = {},
    ) =>
      withSwitches(env, () =>
        personalClaudeQueryOptions({ ...input("claude-opus-5-5"), releaseWait, ...extra }),
      ).hooks?.PreToolUse?.map((hook) => hook.matcher);
    expect(matchers({})).toEqual(["Read", "Agent", "Bash|Monitor"]);
    expect(matchers({ personalBot: false })).toBeUndefined();
    // A copy with its schedulers off would never wake anybody, so it refuses nothing.
    expect(matchers({}, { T3CODE_PERSONAL_SCHEDULERS: "off" })).toEqual(["Read", "Agent"]);
  });

  it("drops all of it with both helper settings off, and for a thread that is not a bot's", () => {
    const off = withSwitches(
      { PERSONAL_SUBAGENT_MODEL: "off", PERSONAL_SUBAGENT_EFFORT: "off" },
      () => personalClaudeQueryOptions(input("claude-opus-5-5")),
    );
    expect(off.env).not.toHaveProperty("CLAUDE_CODE_SUBAGENT_MODEL");
    expect(off.env).not.toHaveProperty("CLAUDE_CODE_SUBAGENT_EFFORT");
    expect(off.agents).toBeUndefined();
    expect(off.hooks?.PreToolUse?.map((hook) => hook.matcher)).toEqual(["Read"]);

    const other = withSwitches({}, () =>
      personalClaudeQueryOptions({ ...input("claude-opus-5-5"), personalBot: false }),
    );
    expect(other.env).toBeUndefined();
    expect(other.agents).toBeUndefined();
    expect(other.hooks).toBeUndefined();
  });
});
