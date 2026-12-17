import { describe, expect, it } from "vite-plus/test";
import {
  readPersonalSkillPicks,
  withPersonalFollowUp,
  withPersonalSkills,
  personalReplyContext,
  makePersonalReplyQuote,
  type PersonalSkillPickerEntry,
} from "@t3tools/contracts";

import {
  chipsOnlyText,
  dropLastSkillChip,
  filterSkills,
  findSkillTrigger,
  pickSkill,
  removeSkillChip,
  restoreSkillChips,
  skillListState,
} from "./skillPicker";

const ROWS: ReadonlyArray<PersonalSkillPickerEntry> = [
  { name: "cinetic-studio", label: "Cinetic", description: "Launch films, motion and VFX." },
  { name: "taste-skill", label: "Taste", description: "Anti-slop company websites." },
  { name: "scroll-craft", label: "Scroll craft", description: "Scroll-driven landing pages." },
  { name: "remotion-best-practices", label: "Remotion", description: "Videos in React." },
  {
    name: "modern-web-guidance",
    label: "Modern web guidance",
    description: "Web platform advice.",
  },
];

describe("findSkillTrigger", () => {
  it("opens at the start of the text", () => {
    expect(findSkillTrigger("skill/")).toEqual({ start: 0, end: 6, query: "" });
    expect(findSkillTrigger("skill/rem")).toEqual({ start: 0, end: 9, query: "rem" });
  });

  it("opens after a space or a new line", () => {
    expect(findSkillTrigger("make a film skill/cin")).toEqual({ start: 12, end: 21, query: "cin" });
    expect(findSkillTrigger("first line\nskill/")).toEqual({ start: 11, end: 17, query: "" });
  });

  it("ignores case, since keyboards capitalise the first letter", () => {
    expect(findSkillTrigger("Skill/ta")).toEqual({ start: 0, end: 8, query: "ta" });
  });

  it("never opens inside a URL or a word", () => {
    expect(findSkillTrigger("see https://x.dev/skill/")).toBeNull();
    expect(findSkillTrigger("myskill/")).toBeNull();
    expect(findSkillTrigger("skills/")).toBeNull();
    expect(findSkillTrigger("skill")).toBeNull();
    expect(findSkillTrigger("skill/a/b")).toBeNull();
  });

  it("closes once a space follows the query", () => {
    expect(findSkillTrigger("skill/rem ")).toBeNull();
  });

  it("reads up to the cursor, not the end of the text", () => {
    expect(findSkillTrigger("skill/ta and more", 8)).toEqual({ start: 0, end: 8, query: "ta" });
    expect(findSkillTrigger("skill/ta and more")).toBeNull();
  });
});

describe("filterSkills", () => {
  it("keeps the laptop's order for an empty query", () => {
    expect(filterSkills(ROWS, "")).toBe(ROWS);
  });

  it("matches name and label, ignoring case, dashes and spaces", () => {
    expect(filterSkills(ROWS, "scrollcraft").map((row) => row.name)).toEqual(["scroll-craft"]);
    expect(filterSkills(ROWS, "REM").map((row) => row.name)).toEqual(["remotion-best-practices"]);
  });

  it("ranks a prefix before a contained match before a description match", () => {
    expect(filterSkills(ROWS, "web").map((row) => row.name)).toEqual([
      "modern-web-guidance",
      "taste-skill",
    ]);
    expect(filterSkills(ROWS, "s").map((row) => row.name)[0]).toBe("scroll-craft");
  });

  it("finds by description", () => {
    expect(filterSkills(ROWS, "vfx").map((row) => row.name)).toEqual(["cinetic-studio"]);
  });

  it("is empty when nothing matches", () => {
    expect(filterSkills(ROWS, "zzz")).toEqual([]);
  });
});

describe("pickSkill", () => {
  const cinetic = ROWS[0]!;
  const taste = ROWS[1]!;
  const scroll = ROWS[2]!;
  const remotion = ROWS[3]!;

  it("removes the typed trigger and adds a chip", () => {
    const text = "make a launch film skill/cin";
    const result = pickSkill(text, findSkillTrigger(text)!, [], cinetic);
    expect(result).toEqual({
      kind: "added",
      text: "make a launch film ",
      cursor: 19,
      chips: [{ name: "cinetic-studio", label: "Cinetic" }],
    });
  });

  it("joins the text either side with one space", () => {
    const text = "a skill/ta b";
    const result = pickSkill(text, findSkillTrigger(text, 10)!, [], taste);
    expect(result.kind === "added" ? result.text : null).toBe("a b");
  });

  it("allows at most three chips", () => {
    const chips = [cinetic, taste, scroll].map(({ name, label }) => ({ name, label }));
    expect(pickSkill("skill/", findSkillTrigger("skill/")!, chips, remotion)).toEqual({
      kind: "full",
    });
  });

  it("a skill already picked only clears the typing", () => {
    const chips = [{ name: "taste-skill", label: "Taste" }];
    expect(pickSkill("skill/ta", findSkillTrigger("skill/ta")!, chips, taste)).toEqual({
      kind: "already",
      text: "",
      cursor: 0,
    });
  });
});

describe("chips", () => {
  const chips = [
    { name: "cinetic-studio", label: "Cinetic" },
    { name: "taste-skill", label: "Taste" },
  ];

  it("x removes that chip; Backspace on an empty box removes the last", () => {
    expect(removeSkillChip(chips, "cinetic-studio")).toEqual([chips[1]]);
    expect(dropLastSkillChip(chips)).toEqual([chips[0]]);
    expect(dropLastSkillChip([])).toEqual([]);
  });

  it("restored chips come first and stay within the cap", () => {
    expect(
      restoreSkillChips(
        [{ name: "hill-climb", label: "Hill climb" }, ...chips],
        [{ name: "agent-browser", label: "Agent browser" }, chips[0]!],
      ).map((chip) => chip.name),
    ).toEqual(["agent-browser", "cinetic-studio", "hill-climb"]);
  });

  it("a chips-only message still says something", () => {
    expect(chipsOnlyText(chips)).toBe("Use Cinetic, Taste.");
    expect(chipsOnlyText([])).toBe("");
  });
});

describe("the message context", () => {
  it("carries the picks beside a quote and a queue choice, and reads back", () => {
    const quote = makePersonalReplyQuote({ messageId: "m1", name: "You", text: "earlier" });
    const context = withPersonalFollowUp(
      withPersonalSkills(personalReplyContext(quote), [{ name: "taste-skill", label: "Taste" }]),
      "queue",
    );
    expect(context?.records.map((record) => (record as { kind: string }).kind)).toEqual([
      "personal-reply",
      "personal-skills",
      "personal-follow-up",
    ]);
    expect(readPersonalSkillPicks(context)).toEqual([{ name: "taste-skill", label: "Taste" }]);
  });

  it("adds nothing for a plain send", () => {
    expect(withPersonalSkills(null, [])).toBeNull();
  });
});

describe("skillListState", () => {
  it("loads, then shows filtered rows", () => {
    expect(skillListState({ data: null, error: null, query: "" })).toEqual({ kind: "loading" });
    expect(skillListState({ data: { skills: ROWS }, error: null, query: "tas" })).toEqual({
      kind: "rows",
      rows: [ROWS[1]],
    });
  });

  it("says why there is nothing to pick", () => {
    expect(
      skillListState({ data: { skills: [], unavailable: "minimal" }, error: null, query: "" }),
    ).toEqual({ kind: "empty", message: "This chat is in Minimal mode, which has no skills." });
    expect(skillListState({ data: { skills: [] }, error: null, query: "" }).kind).toBe("empty");
    expect(skillListState({ data: { skills: ROWS }, error: null, query: "zzz" })).toEqual({
      kind: "empty",
      message: 'No skill matches "zzz".',
    });
  });

  it("an older laptop without the list reads as not available", () => {
    expect(
      skillListState({ data: null, error: "Unknown method personalSkills.list", query: "" }).kind,
    ).toBe("unavailable");
  });
});
