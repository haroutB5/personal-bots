// node --test scripts/personal/linux/hbots-upstream-sync/tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { compareNightly, nightlyId, parseNightly, pickNightly } from "../lib/nightly.mjs";
import { classify, diffLists, extractAll, extractLists, isContractSource, summarize } from "../lib/phoneCompat.mjs";
import { classifyConflicts } from "../lib/conflicts.mjs";
import { readFilesAt } from "../lib/git.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const policy = JSON.parse(fs.readFileSync(path.join(here, "..", "phone-compat-policy.json"), "utf8"));

test("nightly tags parse, sort by date then build, and only newer ones are picked", () => {
  assert.equal(parseNightly("v0.1.17-nightly.20261214.6195").build, 6195);
  assert.equal(parseNightly("v0.1.17"), null);
  assert.equal(parseNightly("main"), null);
  assert.ok(compareNightly("v0.1.17-nightly.20261215.6253", "v0.1.17-nightly.20261214.6235") > 0);
  assert.ok(compareNightly("v0.1.17-nightly.20261214.6233", "v0.1.17-nightly.20261214.6235") < 0);
  const all = [
    "v0.1.17-nightly.20261214.6183",
    "v0.1.17-nightly.20261214.6195",
    "v0.1.17-nightly.20261215.6253",
    "v0.1.17-nightly.20261214.6235",
    "v0.1.16",
  ];
  const merged = ["v0.1.17-nightly.20261214.6183", "v0.1.17-nightly.20261214.6195"];
  const pick = pickNightly(all, merged);
  assert.equal(pick.last, "v0.1.17-nightly.20261214.6195");
  assert.equal(pick.next, "v0.1.17-nightly.20261215.6253");
  assert.deepEqual(pick.skipped, ["v0.1.17-nightly.20261214.6235"]);
  assert.equal(pickNightly(merged, merged).next, null);
  assert.equal(nightlyId("v0.1.17-nightly.20261215.6253"), "20261215.6253");
});

const KEYBINDINGS_V1 = `
// a comment with "not.a.member"
const THREAD = [
  "thread.next", /* "thread.hidden" */
  "thread.previous",
] as const;
export const STATIC_KEYBINDING_COMMANDS = [
  "sidebar.toggle",
  ...THREAD,
] as const;
export const KeybindingCommand = Schema.Union([Schema.Literals(STATIC_KEYBINDING_COMMANDS)]);
export const Outcome = Schema.Struct({
  outcome: Schema.Literals(["live", "failed"]),
  mode: Schema.optional(Schema.Literal("a", "b")),
});
const Snapshot = Schema.Struct({ type: Schema.Literal("snapshot") });
const Updated = Schema.Struct({ type: Schema.Literal("updated") });
export class Boom extends Schema.TaggedError<Boom>()("Boom", {}) {}
`;

test("extractLists reads const lists with spreads, Literals, multi Literal and tags, ignoring comments", () => {
  const lists = extractLists(KEYBINDINGS_V1, "k.ts");
  assert.deepEqual([...lists.get("k.ts::THREAD")].sort(), ["thread.next", "thread.previous"]);
  assert.deepEqual(
    [...lists.get("k.ts::STATIC_KEYBINDING_COMMANDS")].sort(),
    ["sidebar.toggle", "thread.next", "thread.previous"],
  );
  assert.deepEqual([...lists.get("k.ts::Outcome.outcome")].sort(), ["failed", "live"]);
  assert.deepEqual([...lists.get("k.ts::Outcome.mode")].sort(), ["a", "b"]);
  assert.deepEqual([...lists.get("k.ts::tag:type")].sort(), ["snapshot", "updated"]);
  assert.deepEqual([...lists.get("k.ts::tag:_tag")], ["Boom"]);
  for (const set of lists.values()) assert.ok(!set.has("not.a.member") && !set.has("thread.hidden"));
});

test("a keybinding command added upstream holds the run; a nested spread is followed", () => {
  const ours = extractLists(KEYBINDINGS_V1, "packages/contracts/src/keybindings.ts");
  const theirsSrc = KEYBINDINGS_V1.replace('"thread.previous",', '"thread.previous",\n  "thread.recent.next",').replace(
    '"snapshot"',
    '"snapshot"',
  ) + 'const Pressure = Schema.Struct({ type: Schema.Literal("hostPressureUpdated") });\n';
  const theirs = extractLists(theirsSrc, "packages/contracts/src/keybindings.ts");
  const findings = classify(diffLists({ ours, mergeBase: ours, theirs }), policy);
  const s = summarize(findings);
  const keys = s.hold.map((f) => f.key).sort();
  assert.deepEqual(keys, [
    "packages/contracts/src/keybindings.ts::STATIC_KEYBINDING_COMMANDS",
    "packages/contracts/src/keybindings.ts::THREAD",
    "packages/contracts/src/keybindings.ts::tag:type",
  ]);
  assert.ok(s.hold.every((f) => /keybinding/.test(f.why)));
  assert.deepEqual(s.hold.find((f) => f.key.endsWith("STATIC_KEYBINDING_COMMANDS")).added, ["thread.recent.next"]);
});

test("other closed lists are review, error tags are safe, our own additions and new lists are not drift", () => {
  const file = "packages/contracts/src/server.ts";
  const base = `const A = Schema.Struct({ type: Schema.Literal("snapshot") });\nexport const R = Schema.Literals(["x"]);\nexport class E extends Schema.TaggedError<E>()("E1", {}) {}\n`;
  const oursSrc = base + `export const Mine = Schema.Literals(["m"]);\n`;
  const theirsSrc =
    base +
    `const B = Schema.Struct({ type: Schema.Literal("settingsPatched") });\nexport class F extends Schema.TaggedError<F>()("E2", {}) {}\nexport const Fresh = Schema.Literals(["new"]);\n`;
  const findings = classify(
    diffLists({
      ours: extractLists(oursSrc, file),
      mergeBase: extractLists(base, file),
      theirs: extractLists(theirsSrc, file),
    }),
    policy,
  );
  const byKey = Object.fromEntries(findings.map((f) => [f.key, f]));
  assert.equal(byKey[`${file}::tag:type`].level, "review");
  assert.deepEqual(byKey[`${file}::tag:type`].added, ["settingsPatched"]);
  assert.equal(byKey[`${file}::tag:_tag`].level, "safe");
  assert.equal(byKey[`${file}::Fresh`], undefined, "a list new in theirs is not drift");
  assert.equal(byKey[`${file}::Mine`], undefined, "our own list is not upstream drift");
});

function hasCommits(...shas) {
  try {
    for (const sha of shas) execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test(
  "regression: the 1.68.0 catch-up's five keybinding commands are detected and held",
  { skip: !hasCommits("742faf8563", "7bd9134824d", "939a15fda5b") && "phase 1 commits not in this clone" },
  () => {
    const cwd = process.cwd();
    const get = (ref) => extractAll(readFilesAt(cwd, ref, "packages/contracts/src", isContractSource));
    const findings = classify(
      diffLists({ ours: get("742faf8563"), mergeBase: get("7bd9134824d"), theirs: get("939a15fda5b") }),
      policy,
    );
    const stat = findings.find((f) => f.key === "packages/contracts/src/keybindings.ts::STATIC_KEYBINDING_COMMANDS");
    assert.ok(stat, "STATIC_KEYBINDING_COMMANDS drift found");
    assert.equal(stat.level, "hold");
    assert.deepEqual(stat.added, [
      "chat.citeSelection",
      "composer.sendAndNextThread",
      "terminal.next",
      "terminal.previous",
      "thread.popout",
    ]);
  },
);

function tempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-conflicts-"));
  const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.invalid");
  g("config", "user.name", "t");
  return { dir, g };
}

test("conflict tiers: take-upstream only when no line of ours is lost; personal and renames stop", () => {
  const { dir, g } = tempRepo();
  const write = (p, s) => {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), s);
  };
  write("a.ts", "one\ntwo\nthree\n");
  write("b.ts", "one\ntwo\nthree\n");
  write("old.ts", "x\ny\n");
  write("apps/server/src/personal/p.ts", "p\n");
  write("pnpm-lock.yaml", "lock\n");
  g("add", "-A");
  g("commit", "-qm", "base");
  const base = g("rev-parse", "HEAD");
  // upstream
  g("switch", "-qc", "up");
  write("a.ts", "one\ntwo (up)\nthree\nfour\n");
  write("b.ts", "one\ntwo (up)\nthree\n");
  g("mv", "old.ts", "new.ts");
  write("apps/server/src/personal/p.ts", "p up\n");
  g("add", "-A");
  g("commit", "-qm", "up");
  // ours: a.ts adds a line upstream also added (nothing lost); b.ts adds our own line
  g("switch", "-q", "main");
  write("a.ts", "one\ntwo (ours)\nthree\nfour\n");
  write("b.ts", "one\ntwo (ours)\nthree\nmine\n");
  write("old.ts", "x\ny\nours\n");
  write("apps/server/src/personal/p.ts", "p ours\n");
  g("add", "-A");
  g("commit", "-qm", "ours");
  const tiers = Object.fromEntries(
    classifyConflicts(dir, {
      base,
      ours: "main",
      theirs: "up",
      paths: ["a.ts", "b.ts", "new.ts", "apps/server/src/personal/p.ts", "pnpm-lock.yaml"],
    }).map((c) => [c.path, c]),
  );
  // a.ts: our "two (ours)" is not in upstream's copy, so a line would be lost.
  assert.equal(tiers["a.ts"].tier, "agent");
  assert.equal(tiers["b.ts"].tier, "agent");
  assert.equal(tiers["new.ts"].tier, "rename");
  assert.equal(tiers["apps/server/src/personal/p.ts"].tier, "personal");
  assert.equal(tiers["pnpm-lock.yaml"].tier, "mechanical");
  fs.rmSync(dir, { recursive: true, force: true });
  // A file whose only change on our side is a line upstream also has.
  const r2 = tempRepo();
  fs.writeFileSync(path.join(r2.dir, "c.ts"), "keep\n");
  r2.g("add", "-A");
  r2.g("commit", "-qm", "base");
  const base2 = r2.g("rev-parse", "HEAD");
  r2.g("switch", "-qc", "up");
  fs.writeFileSync(path.join(r2.dir, "c.ts"), "keep\nshared\nupstream only\n");
  r2.g("commit", "-qam", "up");
  r2.g("switch", "-q", "main");
  fs.writeFileSync(path.join(r2.dir, "c.ts"), "keep\nshared\n");
  r2.g("commit", "-qam", "ours");
  const [c] = classifyConflicts(r2.dir, { base: base2, ours: "main", theirs: "up", paths: ["c.ts"] });
  assert.equal(c.tier, "take-upstream");
  assert.equal(c.own, 0);
  fs.rmSync(r2.dir, { recursive: true, force: true });
});

test("the unit runs the installed job in the sync worktree and nothing enables the timer", () => {
  const systemd = path.join(here, "..", "..", "systemd");
  const service = fs.readFileSync(path.join(systemd, "hbots-upstream-sync.service.in"), "utf8");
  assert.match(service, /^WorkingDirectory=@AI@\/_wt\/hbots-sync$/m);
  assert.match(service, /^ExecStart=@NODE@ @HOME@\/\.personal-bots\/run\/hbots-upstream-sync\/sync\.mjs --run$/m);
  assert.doesNotMatch(service, /--apply|hbots\.mjs sync/);
  const timer = fs.readFileSync(path.join(systemd, "hbots-upstream-sync.timer"), "utf8");
  assert.match(timer, /^OnCalendar=\*-\*-\* \d\d:\d\d:00$/m, "daily");
  const install = fs.readFileSync(path.join(here, "..", "install.sh"), "utf8");
  assert.doesNotMatch(install.replace(/^#.*$/gm, ""), /systemctl --user (enable|start)/);
  const units = fs.readFileSync(path.join(systemd, "..", "install-units.sh"), "utf8");
  assert.match(units, /MANUAL_UNITS=\(hbots-upstream-sync\.timer/);
});

test("the job never restarts, deploys or arms, and merges only nightly tags", () => {
  const src = fs.readFileSync(path.join(here, "..", "sync.mjs"), "utf8");
  const code = src.replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(code, /restartServer|systemctl --user (restart|start|stop)|hbots\.mjs["'], *["'](restart|start|activate)/);
  assert.doesNotMatch(code, /hbots-release-launch\.mjs["'`]\s*,\s*["'`]?\$?\{?P/, "arm only from arm.sh, never run by the job");
  assert.doesNotMatch(code, /"merge",[^\]]*upstream\/main/);
  assert.doesNotMatch(code, /push", "--force|push", "-f"|--force-with-lease/);
  assert.match(code, /"merge", "--no-ff", "--no-commit", tag\]/);
});
