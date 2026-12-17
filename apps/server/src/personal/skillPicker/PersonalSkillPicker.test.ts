import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  withPersonalSkills,
  personalReplyContext,
  makePersonalReplyQuote,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { makePersonalSkillPicker, SKILL_PICKER_RECHECK_MS } from "./PersonalSkillPicker.ts";
import {
  isMinimalAgentMode,
  parseSkillPickerFile,
  skillTurnInstruction,
  withSkillInstruction,
  type ResolvedPickerSkill,
} from "./skillPickerCore.ts";

const skill = (overrides: Partial<ResolvedPickerSkill> = {}): ResolvedPickerSkill => ({
  name: "cinetic-studio",
  label: "Cinetic",
  description: "Launch films and motion.",
  invokeName: "cinetic-studio",
  pluginName: "hbots-shared",
  skillFile: "/data/bot-plugins/_shared/.claude/skills/cinetic-studio/SKILL.md",
  userInvocationOnly: false,
  ...overrides,
});

describe("parseSkillPickerFile", () => {
  it("reads the curated allowlist checked into the repo, all nine entries intact", () => {
    const file = NodePath.resolve(
      import.meta.dirname,
      "../../../../../scripts/personal/skill-picker/skill-picker.json",
    );
    const raw = NodeFS.readFileSync(file, "utf8");
    const rows = parseSkillPickerFile(raw);
    expect(rows.map((row) => [row.name, row.label])).toEqual([
      ["cinetic-studio", "Cinetic"],
      ["taste-skill", "Taste"],
      ["scroll-craft", "Scroll craft"],
      ["remotion-best-practices", "Remotion"],
      ["agent-browser", "Agent browser"],
      ["speedoptimiser", "Speed optimiser"],
      ["hill-climb", "Hill climb"],
      ["modern-web-guidance", "Modern web guidance"],
      ["poteto-mode", "PStack"],
    ]);
    // Descriptions are ours and short enough that none gets cut.
    const written = (JSON.parse(raw) as Array<{ description: string }>).map(
      (row) => row.description,
    );
    expect(rows.map((row) => row.description)).toEqual(written);
  });

  it("reads an array of rows, trims labels and descriptions to one line", () => {
    const rows = parseSkillPickerFile(
      JSON.stringify([
        { name: "cinetic-studio", label: "Cinetic", description: "Films\n and   motion." },
        { name: "remotion-best-practices", label: "Remotion" },
        { name: "hill-climb" },
      ]),
    );
    expect(rows).toEqual([
      { name: "cinetic-studio", label: "Cinetic", description: "Films and motion." },
      { name: "remotion-best-practices", label: "Remotion", description: "" },
      { name: "hill-climb", label: "hill-climb", description: "" },
    ]);
  });

  it("accepts { skills: [...] } too", () => {
    expect(parseSkillPickerFile('{"skills":[{"name":"taste-skill","label":"Taste"}]}')).toEqual([
      { name: "taste-skill", label: "Taste", description: "" },
    ]);
  });

  it("drops bad names, repeats and non-objects; bad JSON or empty is no list", () => {
    expect(
      parseSkillPickerFile(
        JSON.stringify([
          { name: "../etc" },
          { name: "has space" },
          "taste-skill",
          { name: "taste-skill" },
          { name: "taste-skill", label: "Again" },
          null,
        ]),
      ),
    ).toEqual([{ name: "taste-skill", label: "taste-skill", description: "" }]);
    expect(parseSkillPickerFile("")).toEqual([]);
    expect(parseSkillPickerFile("not json")).toEqual([]);
    expect(parseSkillPickerFile("{}")).toEqual([]);
  });

  it("cuts a long description with an ellipsis", () => {
    const [row] = parseSkillPickerFile(
      JSON.stringify([{ name: "speedoptimiser", description: "x".repeat(400) }]),
    );
    expect(row?.description.length).toBe(140);
    expect(row?.description.endsWith("…")).toBe(true);
  });
});

describe("isMinimalAgentMode", () => {
  it("is true only for agentMode minimal", () => {
    expect(isMinimalAgentMode({ options: [{ id: "agentMode", value: "minimal" }] })).toBe(true);
    expect(isMinimalAgentMode({ options: [{ id: "agentMode", value: "standard" }] })).toBe(false);
    expect(isMinimalAgentMode({ options: [] })).toBe(false);
    expect(isMinimalAgentMode(undefined)).toBe(false);
  });
});

describe("skillTurnInstruction", () => {
  it("tells Claude to use the Skill tool with the plugin-qualified name", () => {
    expect(skillTurnInstruction("claudeAgent", [skill()])).toBe(
      '[The owner picked a skill for this message. Before you start, use the Skill tool with skill "hbots-shared:cinetic-studio" and follow it.]',
    );
  });

  it("points Claude at the file for a skill only a person may invoke", () => {
    const text = skillTurnInstruction("claudeAgent", [
      skill({
        name: "poteto-mode",
        invokeName: "poteto-mode",
        skillFile: "/s/poteto-mode/SKILL.md",
        userInvocationOnly: true,
      }),
    ]);
    expect(text).toContain("read the skill file /s/poteto-mode/SKILL.md");
    expect(text).not.toContain("use the Skill tool with");
  });

  it("gives Codex its $name mention, by the skill's frontmatter name", () => {
    expect(
      skillTurnInstruction("codex", [
        skill({ name: "taste-skill", invokeName: "design-taste-frontend" }),
        skill(),
      ]),
    ).toBe(
      "[The owner picked skills for this message. Use $design-taste-frontend and $cinetic-studio for it.]",
    );
  });

  it("asks OpenCode, Gemini and the rest in plain words with the file path", () => {
    for (const driver of ["opencode", "antigravity", "deepseek", undefined]) {
      expect(skillTurnInstruction(driver, [skill()])).toBe(
        "[The owner picked a skill for this message. Use the cinetic-studio skill (its instructions are in /data/bot-plugins/_shared/.claude/skills/cinetic-studio/SKILL.md).]",
      );
    }
  });

  it("is nothing for no skills, and leaves text alone then", () => {
    expect(skillTurnInstruction("codex", [])).toBeUndefined();
    expect(withSkillInstruction("hi", undefined)).toBe("hi");
    expect(withSkillInstruction("hi", "[x]")).toBe("[x]\n\nhi");
  });
});

const writeSkill = (root: string, folder: string, frontmatter: string) => {
  const dir = NodePath.join(root, "bot-plugins", "_shared", ".claude", "skills", folder);
  NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(dir, "SKILL.md"), `---\n${frontmatter}\n---\n\n# Body\n`);
};

const fixture = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "skill-picker-"));
  const plugin = NodePath.join(root, "bot-plugins", "_shared", ".claude-plugin");
  NodeFS.mkdirSync(plugin, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(plugin, "plugin.json"),
    JSON.stringify({ name: "hbots-shared", skills: "./.claude/skills/" }),
  );
  writeSkill(root, "cinetic-studio", "name: cinetic-studio\ndescription: films");
  writeSkill(root, "taste-skill", "name: design-taste-frontend\ndescription: taste");
  writeSkill(
    root,
    "poteto-mode",
    "name: poteto-mode\ndescription: pstack\ndisable-model-invocation: true",
  );
  // A bot's own plugin skill is never offered, even when allowlisted by name.
  const own = NodePath.join(root, "bot-plugins", "bot-1", ".claude", "skills", "own-skill");
  NodeFS.mkdirSync(own, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(own, "SKILL.md"), "---\nname: own-skill\n---\n");
  const allowlist = NodePath.join(root, "config", "skill-picker.json");
  NodeFS.mkdirSync(NodePath.dirname(allowlist), { recursive: true });
  return { root, allowlist };
};

let allowlistWrites = 0;
const writeAllowlist = (file: string, rows: unknown) => {
  NodeFS.writeFileSync(file, JSON.stringify(rows));
  // A fresh mtime (seconds) even inside the same millisecond as the last write.
  allowlistWrites += 1;
  const later = 2_000_000_000 + allowlistWrites * 10;
  NodeFS.utimesSync(file, later, later);
};

const makePicker = (root: string, allowlist: string, minimal = false) =>
  makePersonalSkillPicker({
    baseDir: root,
    allowlistFile: allowlist,
    isMinimalChat: () => Effect.succeed(minimal),
  }).pipe(Effect.provide(NodeServices.layer));

describe("PersonalSkillPicker", () => {
  it.effect("a missing allowlist offers nothing", () =>
    Effect.gen(function* () {
      const { root, allowlist } = fixture();
      const picker = yield* makePicker(root, allowlist);
      expect(yield* picker.list({ threadId: "t" })).toEqual({ skills: [] });
    }),
  );

  it.effect("offers only allowlisted skills the shared plugin has, in file order", () =>
    Effect.gen(function* () {
      const { root, allowlist } = fixture();
      writeAllowlist(allowlist, [
        { name: "taste-skill", label: "Taste", description: "Anti-slop sites." },
        { name: "not-installed", label: "Ghost" },
        { name: "own-skill", label: "Own" },
        { name: "cinetic-studio", label: "Cinetic", description: "Films." },
      ]);
      const picker = yield* makePicker(root, allowlist);
      expect(yield* picker.list({ botId: "bot-1" })).toEqual({
        skills: [
          { name: "taste-skill", label: "Taste", description: "Anti-slop sites." },
          { name: "cinetic-studio", label: "Cinetic", description: "Films." },
        ],
      });
    }),
  );

  it.effect("a Minimal chat says so and offers nothing", () =>
    Effect.gen(function* () {
      const { root, allowlist } = fixture();
      writeAllowlist(allowlist, [{ name: "cinetic-studio", label: "Cinetic" }]);
      const picker = yield* makePicker(root, allowlist, true);
      expect(yield* picker.list({ threadId: "t" })).toEqual({ skills: [], unavailable: "minimal" });
    }),
  );

  it.effect("serves the cached list until the recheck, then reloads a changed file", () =>
    Effect.gen(function* () {
      const { root, allowlist } = fixture();
      writeAllowlist(allowlist, [{ name: "cinetic-studio", label: "Cinetic" }]);
      const picker = yield* makePicker(root, allowlist);
      expect((yield* picker.list({})).skills.map((row) => row.label)).toEqual(["Cinetic"]);
      writeAllowlist(allowlist, [
        { name: "cinetic-studio", label: "Cinetic" },
        { name: "taste-skill", label: "Taste" },
      ]);
      // Inside the window the kept list is served without touching the files.
      expect((yield* picker.list({})).skills.map((row) => row.label)).toEqual(["Cinetic"]);
      yield* TestClock.adjust(SKILL_PICKER_RECHECK_MS + 1);
      expect((yield* picker.list({})).skills.map((row) => row.label)).toEqual(["Cinetic", "Taste"]);
      NodeFS.rmSync(allowlist);
      yield* TestClock.adjust(SKILL_PICKER_RECHECK_MS + 1);
      expect(yield* picker.list({})).toEqual({ skills: [] });
    }),
  );

  it.effect("turns a message's picks into the provider's instruction", () =>
    Effect.gen(function* () {
      const { root, allowlist } = fixture();
      writeAllowlist(allowlist, [
        { name: "taste-skill", label: "Taste" },
        { name: "poteto-mode", label: "PStack" },
      ]);
      const picker = yield* makePicker(root, allowlist);
      const context = withPersonalSkills(
        personalReplyContext(
          makePersonalReplyQuote({ messageId: "m-0", name: "You", text: "earlier" }),
        ),
        [
          { name: "taste-skill", label: "Taste" },
          { name: "poteto-mode", label: "PStack" },
          { name: "removed-since", label: "Gone" },
        ],
      );
      const claude = yield* picker.turnInstruction({ context, driver: "claudeAgent" });
      expect(claude).toContain('use the Skill tool with skill "hbots-shared:taste-skill"');
      expect(claude).toContain(
        `read the skill file ${NodePath.join(root, "bot-plugins", "_shared", ".claude", "skills", "poteto-mode", "SKILL.md")}`,
      );
      expect(claude).not.toContain("removed-since");
      expect(yield* picker.turnInstruction({ context, driver: "codex" })).toBe(
        "[The owner picked skills for this message. Use $design-taste-frontend and $poteto-mode for it.]",
      );
      expect(yield* picker.turnInstruction({ context: null, driver: "codex" })).toBeUndefined();
    }),
  );
});
