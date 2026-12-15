// node --test scripts/personal/linux/hbots-upstream-sync/tests/*.test.mjs
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { compareNightly, nightlyId, parseNightly, pickNightly } from "../lib/nightly.mjs";
import {
  classify,
  diffLists,
  extractAll,
  extractLists,
  isContractSource,
  KEYBINDING_GUARD_FILE,
  KEYBINDING_GUARD_MARKER,
  summarize,
} from "../lib/phoneCompat.mjs";
import { classifyConflicts } from "../lib/conflicts.mjs";
import { readFilesAt } from "../lib/git.mjs";

const here = NodePath.dirname(new URL(import.meta.url).pathname);
const policy = JSON.parse(
  NodeFS.readFileSync(NodePath.join(here, "..", "phone-compat-policy.json"), "utf8"),
);

NodeTest.test("nightly tags parse, sort by date then build, and only newer ones are picked", () => {
  NodeAssert.equal(parseNightly("v0.1.17-nightly.20261214.6195").build, 6195);
  NodeAssert.equal(parseNightly("v0.1.17"), null);
  NodeAssert.equal(parseNightly("main"), null);
  NodeAssert.ok(
    compareNightly("v0.1.17-nightly.20261215.6253", "v0.1.17-nightly.20261214.6235") > 0,
  );
  NodeAssert.ok(
    compareNightly("v0.1.17-nightly.20261214.6233", "v0.1.17-nightly.20261214.6235") < 0,
  );
  const all = [
    "v0.1.17-nightly.20261214.6183",
    "v0.1.17-nightly.20261214.6195",
    "v0.1.17-nightly.20261215.6253",
    "v0.1.17-nightly.20261214.6235",
    "v0.1.16",
  ];
  const merged = ["v0.1.17-nightly.20261214.6183", "v0.1.17-nightly.20261214.6195"];
  const pick = pickNightly(all, merged);
  NodeAssert.equal(pick.last, "v0.1.17-nightly.20261214.6195");
  NodeAssert.equal(pick.next, "v0.1.17-nightly.20261215.6253");
  NodeAssert.deepEqual(pick.skipped, ["v0.1.17-nightly.20261214.6235"]);
  NodeAssert.equal(pickNightly(merged, merged).next, null);
  NodeAssert.equal(nightlyId("v0.1.17-nightly.20261215.6253"), "20261215.6253");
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

NodeTest.test(
  "extractLists reads const lists with spreads, Literals, multi Literal and tags, ignoring comments",
  () => {
    const lists = extractLists(KEYBINDINGS_V1, "k.ts");
    NodeAssert.deepEqual([...lists.get("k.ts::THREAD")].sort(), ["thread.next", "thread.previous"]);
    NodeAssert.deepEqual([...lists.get("k.ts::STATIC_KEYBINDING_COMMANDS")].sort(), [
      "sidebar.toggle",
      "thread.next",
      "thread.previous",
    ]);
    NodeAssert.deepEqual([...lists.get("k.ts::Outcome.outcome")].sort(), ["failed", "live"]);
    NodeAssert.deepEqual([...lists.get("k.ts::Outcome.mode")].sort(), ["a", "b"]);
    NodeAssert.deepEqual([...lists.get("k.ts::tag:type")].sort(), ["snapshot", "updated"]);
    NodeAssert.deepEqual([...lists.get("k.ts::tag:_tag")], ["Boom"]);
    for (const set of lists.values())
      NodeAssert.ok(!set.has("not.a.member") && !set.has("thread.hidden"));
  },
);

NodeTest.test(
  "a keybinding command added upstream holds the run; a nested spread is followed",
  () => {
    const ours = extractLists(KEYBINDINGS_V1, "packages/contracts/src/keybindings.ts");
    const theirsSrc =
      KEYBINDINGS_V1.replace(
        '"thread.previous",',
        '"thread.previous",\n  "thread.recent.next",',
      ).replace('"snapshot"', '"snapshot"') +
      'const Pressure = Schema.Struct({ type: Schema.Literal("hostPressureUpdated") });\n';
    const theirs = extractLists(theirsSrc, "packages/contracts/src/keybindings.ts");
    const findings = classify(diffLists({ ours, mergeBase: ours, theirs }), policy);
    const s = summarize(findings);
    const keys = s.hold.map((f) => f.key).sort();
    NodeAssert.deepEqual(keys, [
      "packages/contracts/src/keybindings.ts::STATIC_KEYBINDING_COMMANDS",
      "packages/contracts/src/keybindings.ts::THREAD",
      "packages/contracts/src/keybindings.ts::tag:type",
    ]);
    NodeAssert.ok(s.hold.every((f) => /keybinding/.test(f.why)));
    NodeAssert.deepEqual(s.hold.find((f) => f.key.endsWith("STATIC_KEYBINDING_COMMANDS")).added, [
      "thread.recent.next",
    ]);
  },
);

NodeTest.test(
  "with the per-generation allowlist at the base, new commands are filtered, other keybinding lists still hold",
  () => {
    const ours = extractLists(KEYBINDINGS_V1, "packages/contracts/src/keybindings.ts");
    const theirsSrc =
      KEYBINDINGS_V1.replace('"thread.previous",', '"thread.previous",\n  "thread.recent.next",') +
      'const Pressure = Schema.Struct({ type: Schema.Literal("hostPressureUpdated") });\n';
    const theirs = extractLists(theirsSrc, "packages/contracts/src/keybindings.ts");
    const s = summarize(
      classify(diffLists({ ours, mergeBase: ours, theirs }), policy, { keybindingsGuarded: true }),
    );
    NodeAssert.deepEqual(
      s.safe.map((f) => f.key),
      ["packages/contracts/src/keybindings.ts::STATIC_KEYBINDING_COMMANDS"],
    );
    NodeAssert.match(s.safe[0].why, /openKeybindingCommands/);
    NodeAssert.deepEqual(s.hold.map((f) => f.key).sort(), [
      "packages/contracts/src/keybindings.ts::THREAD",
      "packages/contracts/src/keybindings.ts::tag:type",
    ]);
  },
);

NodeTest.test(
  "the guard marker is in this branch's old-client filter (the sync reads it from the base)",
  () => {
    const src = NodeFS.readFileSync(
      NodePath.join(here, "..", "..", "..", "..", "..", KEYBINDING_GUARD_FILE),
      "utf8",
    );
    NodeAssert.ok(src.includes(KEYBINDING_GUARD_MARKER));
    NodeAssert.match(src, /openKeybindingCommands === true/);
  },
);

NodeTest.test(
  "other closed lists are review, error tags are safe, our own additions and new lists are not drift",
  () => {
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
    NodeAssert.equal(byKey[`${file}::tag:type`].level, "review");
    NodeAssert.deepEqual(byKey[`${file}::tag:type`].added, ["settingsPatched"]);
    NodeAssert.equal(byKey[`${file}::tag:_tag`].level, "safe");
    NodeAssert.equal(byKey[`${file}::Fresh`], undefined, "a list new in theirs is not drift");
    NodeAssert.equal(byKey[`${file}::Mine`], undefined, "our own list is not upstream drift");
  },
);

function hasCommits(...shas) {
  try {
    for (const sha of shas)
      NodeChildProcess.execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], {
        stdio: "ignore",
      });
    return true;
  } catch {
    return false;
  }
}

NodeTest.test(
  "regression: the 1.68.0 catch-up's five keybinding commands are detected and held",
  {
    skip:
      !hasCommits("742faf8563", "7bd9134824d", "939a15fda5b") &&
      "phase 1 commits not in this clone",
  },
  () => {
    const cwd = process.cwd();
    const get = (ref) =>
      extractAll(readFilesAt(cwd, ref, "packages/contracts/src", isContractSource));
    const findings = classify(
      diffLists({
        ours: get("742faf8563"),
        mergeBase: get("7bd9134824d"),
        theirs: get("939a15fda5b"),
      }),
      policy,
    );
    const stat = findings.find(
      (f) => f.key === "packages/contracts/src/keybindings.ts::STATIC_KEYBINDING_COMMANDS",
    );
    NodeAssert.ok(stat, "STATIC_KEYBINDING_COMMANDS drift found");
    NodeAssert.equal(stat.level, "hold");
    NodeAssert.deepEqual(stat.added, [
      "chat.citeSelection",
      "composer.sendAndNextThread",
      "terminal.next",
      "terminal.previous",
      "thread.popout",
    ]);
  },
);

function tempRepo() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sync-conflicts-"));
  const g = (...args) =>
    NodeChildProcess.execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.invalid");
  g("config", "user.name", "t");
  return { dir, g };
}

NodeTest.test(
  "conflict tiers: take-upstream only when no line of ours is lost; personal stops; renames count from the old name",
  () => {
    const { dir, g } = tempRepo();
    const write = (p, s) => {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, p)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, p), s);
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
    NodeAssert.equal(tiers["a.ts"].tier, "agent");
    NodeAssert.equal(tiers["b.ts"].tier, "agent");
    // Upstream renamed old.ts; our "ours" line is counted from the old name.
    NodeAssert.equal(tiers["new.ts"].tier, "agent");
    NodeAssert.equal(tiers["new.ts"].own, 1);
    NodeAssert.equal(tiers["new.ts"].from, "old.ts");
    NodeAssert.equal(tiers["apps/server/src/personal/p.ts"].tier, "personal");
    NodeAssert.equal(tiers["pnpm-lock.yaml"].tier, "mechanical");
    NodeFS.rmSync(dir, { recursive: true, force: true });
    // A file whose only change on our side is a line upstream also has.
    const r2 = tempRepo();
    NodeFS.writeFileSync(NodePath.join(r2.dir, "c.ts"), "keep\n");
    r2.g("add", "-A");
    r2.g("commit", "-qm", "base");
    const base2 = r2.g("rev-parse", "HEAD");
    r2.g("switch", "-qc", "up");
    NodeFS.writeFileSync(NodePath.join(r2.dir, "c.ts"), "keep\nshared\nupstream only\n");
    r2.g("commit", "-qam", "up");
    r2.g("switch", "-q", "main");
    NodeFS.writeFileSync(NodePath.join(r2.dir, "c.ts"), "keep\nshared\n");
    r2.g("commit", "-qam", "ours");
    const [c] = classifyConflicts(r2.dir, {
      base: base2,
      ours: "main",
      theirs: "up",
      paths: ["c.ts"],
    });
    NodeAssert.equal(c.tier, "take-upstream");
    NodeAssert.equal(c.own, 0);
    NodeFS.rmSync(r2.dir, { recursive: true, force: true });
  },
);

NodeTest.test(
  "the unit runs the installed job in the sync worktree and nothing enables the timer",
  () => {
    const systemd = NodePath.join(here, "..", "..", "systemd");
    const service = NodeFS.readFileSync(
      NodePath.join(systemd, "hbots-upstream-sync.service.in"),
      "utf8",
    );
    NodeAssert.match(service, /^WorkingDirectory=@AI@\/_wt\/hbots-sync$/m);
    NodeAssert.match(
      service,
      /^ExecStart=@NODE@ @HOME@\/\.personal-bots\/run\/hbots-upstream-sync\/sync\.mjs --run$/m,
    );
    NodeAssert.doesNotMatch(service, /--apply|hbots\.mjs sync/);
    const timer = NodeFS.readFileSync(NodePath.join(systemd, "hbots-upstream-sync.timer"), "utf8");
    NodeAssert.match(timer, /^OnCalendar=\*-\*-\* \d\d:\d\d:00$/m, "daily");
    const install = NodeFS.readFileSync(NodePath.join(here, "..", "install.sh"), "utf8");
    NodeAssert.doesNotMatch(install.replace(/^#.*$/gm, ""), /systemctl --user (enable|start)/);
    const units = NodeFS.readFileSync(NodePath.join(systemd, "..", "install-units.sh"), "utf8");
    NodeAssert.match(units, /MANUAL_UNITS=\(hbots-upstream-sync\.timer/);
  },
);

NodeTest.test("the job never restarts, deploys or arms, and merges only nightly tags", () => {
  const src = NodeFS.readFileSync(NodePath.join(here, "..", "sync.mjs"), "utf8");
  const code = src.replace(/^\s*\/\/.*$/gm, "");
  NodeAssert.doesNotMatch(
    code,
    /restartServer|systemctl --user (restart|start|stop)|hbots\.mjs["'], *["'](restart|start|activate)/,
  );
  NodeAssert.doesNotMatch(
    code,
    /hbots-release-launch\.mjs["'`]\s*,\s*["'`]?\$?\{?P/,
    "arm only from arm.sh, never run by the job",
  );
  NodeAssert.doesNotMatch(code, /"merge",[^\]]*upstream\/main/);
  NodeAssert.doesNotMatch(code, /push", "--force|push", "-f"|--force-with-lease/);
  NodeAssert.match(code, /"merge", "--no-ff", "--no-commit", tag\]/);
  // Sync reports have their own notice kind; never a release-waiter notice
  // (it named a fake release and said "re-arm").
  NodeAssert.doesNotMatch(code, /notify-release\.mjs|"--outcome", "failed"/);
  NodeAssert.match(code, /kind: "upstream_sync"/);
  NodeAssert.match(code, /liveSupportsSyncNotice\(\)/);
  // The runner refuses every mode without --notify-thread (15 Dec candidate run
  // went red on it): params.sh always passes it, defaulting to the sync's chat.
  NodeAssert.match(code, /NOTIFY_THREAD=\\\$\{NOTIFY_THREAD:-\$\{C\.notifyThread\}\}/);
  NodeAssert.match(code, /--notify-thread "\$NOTIFY_THREAD"\)/);
  NodeAssert.doesNotMatch(code, /\[ -n "\$NOTIFY_THREAD" \] && P\+=/);
  // A re-run of the same candidate keeps its unshipped version and moves the
  // release worktree instead of bumping again or shipping a stale worktree.
  NodeAssert.match(code, /already set on the branch/);
  NodeAssert.match(code, /git\(relWt, \["checkout", "--quiet", "--detach", mainSha\]\)/);
  // Repair (12:34Z run): the agent gets the failing lines; gate-evidence's own
  // notes edit is not a repair; nothing changed means one unchanged re-run;
  // an unresolved verdict never commits; .env is never named in a pathspec.
  NodeAssert.match(code, /failureExcerpt\(/);
  NodeAssert.match(code, /filter\(\(l\) => l\.slice\(3\) !== notesPath\)/);
  NodeAssert.match(code, /gates\("rerun"\)/);
  NodeAssert.match(code, /verdict\?\.status !== "resolved"\)\s*throw new Stop/);
  NodeAssert.doesNotMatch(code, /":!\.env"/);
  // The runner refuses a summary with quotes, backticks or $ (13:18Z run), and
  // a release-tools copy from an earlier notes commit (set aside, never deleted).
  NodeAssert.match(code, /--summary \$\{q\(runnerSummary\(notes\)\)\}/);
  NodeAssert.match(code, /replace\(\/\["`\$\]\/g, ""\)/);
  NodeAssert.match(code, /NodeFS\.renameSync\(dir, aside\)/);
  NodeAssert.doesNotMatch(code, /rmSync\([^)]*release-tools/);
  // A commit the hook refuses after a repair is a red stop, not a crash.
  NodeAssert.match(code, /if \(commit\.code !== 0\)\s*throw new Stop\(\s*"red"/);
  // A setup failure of the old-phone check is retried once, never called red.
  NodeAssert.match(code, /verdict\.kind === "setup"\)\s*throw new Stop\(\s*"error"/);
  // ... after a wait, so a rate-limited or dropped quick tunnel can recover.
  NodeAssert.match(
    code,
    /spawnSync\("sleep", \[String\(C\.phoneSetupRetryWaitSec\)\]\);\s*r = runOnce\(\)/,
  );
});
