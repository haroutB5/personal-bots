import * as NodeAssert from "node:assert/strict";

import { CodexSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { describe, it } from "vite-plus/test";

import {
  codexAppServerArgs,
  codexExecLaunchArgs,
  personalBotCodexSkillArgs,
  personalBotCodexSkillsSwitchOn,
  resolveCodexLaunchArgs,
} from "./codexLaunchArgs.ts";

const decodeCodexSettings = Schema.decodeUnknownSync(CodexSettings);

describe("codexAppServerArgs", () => {
  it.each([
    {
      name: "preserves escaped TOML quotes in config values",
      launchArgs: String.raw`--config model=\"gpt-6.1-sol\" --strict-config`,
      version: "0.167.0",
      expected: ["--config", 'model="gpt-6.1-sol"', "--strict-config"],
    },
    {
      name: "lets launch args override the unload delay",
      launchArgs: "-c thread_unload_delay_secs=1800",
      expected: ["-c", "thread_unload_delay_secs=1800"],
    },
    {
      name: "preserves an escaped trailing space in saved launch arguments",
      launchArgs: "--cloud-skills-snapshot /tmp/skills.json\\ ",
      expected: ["--cloud-skills-snapshot", "/tmp/skills.json "],
    },
    {
      name: "drops unescaped Unicode padding around saved launch arguments",
      launchArgs: "\u00a0--strict-config\u00a0",
      version: "0.167.0",
      expected: ["--strict-config"],
    },
    {
      name: "preserves an escaped trailing space in the environment override",
      launchArgs: "--strict-config",
      environment: { T3CODE_CODEX_LAUNCH_ARGS: "--cloud-skills-snapshot skills.json\\ " },
      expected: ["--cloud-skills-snapshot", "skills.json "],
    },
    {
      name: "uses configured arguments when the environment override is blank",
      launchArgs: "--strict-config",
      environment: { T3CODE_CODEX_LAUNCH_ARGS: " \t " },
      version: "0.167.0",
      expected: ["--strict-config"],
    },
  ])("asks Codex to unload unsubscribed threads immediately and $name", (row) => {
    const settings = decodeCodexSettings({ launchArgs: row.launchArgs });
    const launchArgs = resolveCodexLaunchArgs(settings.launchArgs, row.environment ?? {});
    NodeAssert.deepStrictEqual(codexAppServerArgs(launchArgs, row.version), [
      "app-server",
      "-c",
      "thread_unload_delay_secs=0",
      ...row.expected,
    ]);
  });
});

describe("personalBotCodexSkillsSwitchOn", () => {
  it("is on when the switch is unset or empty", () => {
    NodeAssert.equal(personalBotCodexSkillsSwitchOn({}), true);
    NodeAssert.equal(personalBotCodexSkillsSwitchOn({ PERSONAL_BOT_CODEX_SKILLS: "  " }), true);
  });

  it("is off for every off value, whatever its case or spacing", () => {
    for (const value of ["off", " OFF ", "0", "false", "No", "disabled"]) {
      NodeAssert.equal(
        personalBotCodexSkillsSwitchOn({ PERSONAL_BOT_CODEX_SKILLS: value }),
        false,
        value,
      );
    }
  });

  it("is on for any other value", () => {
    NodeAssert.equal(personalBotCodexSkillsSwitchOn({ PERSONAL_BOT_CODEX_SKILLS: "on" }), true);
  });
});

describe("personalBotCodexSkillArgs", () => {
  it("turns off every owner skill file by its full path", () => {
    NodeAssert.deepStrictEqual(
      personalBotCodexSkillArgs(["C:/Users/owner/.codex/skills/a/SKILL.md"]),
      ["-c", 'skills.config=[{path="C:/Users/owner/.codex/skills/a/SKILL.md",enabled=false}]'],
    );
  });

  it("adds no override when the owner has no skills", () => {
    NodeAssert.deepStrictEqual(personalBotCodexSkillArgs([]), []);
  });
});

describe("codexExecLaunchArgs", () => {
  it("keeps shared codex flags and omits app-server-only flags", () => {
    NodeAssert.deepStrictEqual(
      codexExecLaunchArgs('--strict-config --enable foo --listen off --config model="gpt 5"'),
      ["--strict-config", "--enable", "foo", "--config", "model=gpt 5"],
    );
  });
});
