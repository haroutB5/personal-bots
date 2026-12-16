// node --test scripts/personal/linux/hbots-upstream-sync/tests/*.test.mjs
// Rename-aware tiering, merge rules and their scripted resolution (phase 3 step 1).
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  agentTierFiles,
  classifyConflicts,
  readMergeRules,
  resolveScripted,
  scriptTierFiles,
  tierCounts,
} from "../lib/conflicts.mjs";

function repo() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sync-rules-"));
  const g = (...args) =>
    NodeChildProcess.execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  const gTry = (...args) =>
    NodeChildProcess.spawnSync("git", args, { cwd: dir, encoding: "utf8" }).status;
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.invalid");
  g("config", "user.name", "t");
  const write = (p, s) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, p)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, p), s);
  };
  const rm = (p) => g("rm", "-q", p);
  const cleanup = () => NodeFS.rmSync(dir, { recursive: true, force: true });
  return { dir, g, gTry, write, rm, cleanup };
}

const lines = (n, tag = "line") =>
  Array.from({ length: n }, (_, i) => `${tag} number ${i} of a long enough file`).join("\n") + "\n";

/**
 * A base, an upstream branch `up` and our `main`, shaped like nightly 6253:
 *   - upstream renames src/AdapterV2.ts -> src/Adapter.ts and edits it; we edit the old name
 *     (with our own line, and in a second file with only a line upstream also has);
 *   - upstream moves dir story/specs -> stories; we added story/specs/personal.story.ts;
 *   - upstream deletes gone.test.ts, which we changed;
 *   - we delete stale.test.ts, which upstream changed;
 *   - both sides edit weights.json and budget.json (rule files).
 */
function fixture() {
  const r = repo();
  r.write("src/AdapterV2.ts", lines(30));
  r.write("src/SharedV2.ts", lines(30, "shared"));
  r.write("story/specs/a.story.ts", lines(20, "story a"));
  r.write("story/specs/b.story.ts", lines(20, "story b"));
  r.write("gone.test.ts", lines(10, "gone"));
  r.write("stale.test.ts", lines(10, "stale"));
  r.write("weights.json", '{\n  "a": 1,\n  "b": 2\n}\n');
  r.write("budget.json", '{\n  "bytes": 100\n}\n');
  r.g("add", "-A");
  r.g("commit", "-qm", "base");
  const base = r.g("rev-parse", "HEAD");

  r.g("switch", "-qc", "up");
  r.g("mv", "src/AdapterV2.ts", "src/Adapter.ts");
  r.write("src/Adapter.ts", lines(30).replace("line number 3 of", "line number 3 (upstream) of"));
  r.g("mv", "src/SharedV2.ts", "src/Shared.ts");
  r.write(
    "src/Shared.ts",
    lines(30, "shared").replace("shared number 3 of", "shared number 3 (upstream) of") +
      "a line both sides added to the file\n",
  );
  r.g("mv", "story/specs", "stories");
  r.rm("gone.test.ts");
  r.write("stale.test.ts", lines(10, "stale").replace("stale number 2", "stale number 2 (up)"));
  r.write("weights.json", '{\n  "a": 1.5,\n  "b": 2\n}\n');
  r.write("budget.json", '{\n  "bytes": 120\n}\n');
  r.g("add", "-A");
  r.g("commit", "-qm", "upstream");

  r.g("switch", "-q", "main");
  r.write("src/AdapterV2.ts", lines(30).replace("line number 3 of", "line number 3 (ours) of"));
  r.write(
    "src/SharedV2.ts",
    lines(30, "shared").replace("shared number 3 of", "shared number 3 (upstream) of") +
      "a line both sides added to the file\n",
  );
  r.write("story/specs/personal.story.ts", lines(5, "our personal story"));
  r.write("gone.test.ts", lines(10, "gone") + "our extra assertion in a deleted file\n");
  r.rm("stale.test.ts");
  r.write("weights.json", '{\n  "a": 9,\n  "b": 2\n}\n');
  r.write("budget.json", '{\n  "bytes": 140\n}\n');
  r.g("add", "-A");
  r.g("commit", "-qm", "ours");
  return { ...r, base };
}

const conflictedPaths = (r) => {
  const mt = NodeChildProcess.spawnSync(
    "git",
    ["merge-tree", "--write-tree", "--name-only", "--no-messages", "main", "up"],
    { cwd: r.dir, encoding: "utf8" },
  );
  return mt.stdout.split("\n").filter(Boolean).slice(1);
};

const RULES_JSON = JSON.stringify({
  held: [],
  mergeRules: [
    { path: "weights.json", action: "take-upstream", why: "our timings live elsewhere" },
    {
      path: "budget.json",
      action: "take-upstream",
      why: "measured",
      followUp: "scripts/personal/sync/regen-agent-context-budget.mjs",
    },
    { path: "stale.test.ts", action: "keep-our-delete", why: "its subject is gone" },
    { path: "gone.test.ts", action: "accept-upstream-delete", why: "moved upstream" },
  ],
});

NodeTest.test(
  "rename-aware tiers without rules: real counts from the old name, structural cases stay rename",
  () => {
    const r = fixture();
    try {
      const paths = conflictedPaths(r);
      const byPath = Object.fromEntries(
        classifyConflicts(r.dir, { base: r.base, ours: "main", theirs: "up", paths }).map((c) => [
          c.path,
          c,
        ]),
      );
      // Upstream renamed AdapterV2 -> Adapter; our "(ours)" line is counted from the old name.
      NodeAssert.equal(byPath["src/Adapter.ts"].tier, "agent");
      NodeAssert.equal(byPath["src/Adapter.ts"].from, "src/AdapterV2.ts");
      NodeAssert.equal(byPath["src/Adapter.ts"].own, 1); // our "(ours)" line; upstream removed the original line too
      // Our file in the directory upstream moved.
      NodeAssert.equal(byPath["stories/personal.story.ts"].tier, "rename");
      NodeAssert.equal(byPath["stories/personal.story.ts"].from, "story/specs/personal.story.ts");
      NodeAssert.equal(byPath["stories/personal.story.ts"].own, 5);
      // Upstream deleted a file holding one line of ours.
      NodeAssert.equal(byPath["gone.test.ts"].tier, "agent");
      NodeAssert.equal(byPath["gone.test.ts"].own, 1);
      // We deleted a file upstream changed.
      NodeAssert.equal(byPath["stale.test.ts"].tier, "rename");
      NodeAssert.equal(byPath["weights.json"].tier, "agent");
      NodeAssert.equal(byPath["budget.json"].tier, "agent");
    } finally {
      r.cleanup();
    }
  },
);

NodeTest.test("a renamed file whose lines of ours upstream already has is take-upstream", () => {
  const r = fixture();
  try {
    // SharedV2 -> Shared merges clean (no conflict); classify it directly as if it conflicted.
    const [c] = classifyConflicts(r.dir, {
      base: r.base,
      ours: "main",
      theirs: "up",
      paths: ["src/Shared.ts"],
    });
    NodeAssert.equal(c.tier, "take-upstream");
    NodeAssert.equal(c.own, 0);
    NodeAssert.equal(c.from, "src/SharedV2.ts");
  } finally {
    r.cleanup();
  }
});

NodeTest.test(
  "merge rules tier their exact paths, and only those count out of the agent's files",
  () => {
    const r = fixture();
    try {
      const { rules, invalid } = readMergeRules(RULES_JSON);
      NodeAssert.equal(invalid.length, 0);
      const paths = conflictedPaths(r);
      const classified = classifyConflicts(r.dir, {
        base: r.base,
        ours: "main",
        theirs: "up",
        paths,
        rules,
      });
      const byPath = Object.fromEntries(classified.map((c) => [c.path, c]));
      NodeAssert.equal(byPath["weights.json"].tier, "rule");
      NodeAssert.equal(byPath["weights.json"].action, "take-upstream");
      NodeAssert.equal(
        byPath["budget.json"].followUp,
        "scripts/personal/sync/regen-agent-context-budget.mjs",
      );
      NodeAssert.equal(byPath["stale.test.ts"].action, "keep-our-delete");
      NodeAssert.equal(byPath["gone.test.ts"].action, "accept-upstream-delete");
      NodeAssert.deepEqual(
        agentTierFiles(classified)
          .map((c) => c.path)
          .sort(),
        ["src/Adapter.ts", "stories/personal.story.ts"],
      );
      NodeAssert.deepEqual(tierCounts(classified), { agent: 1, rename: 1, rule: 4 });
    } finally {
      r.cleanup();
    }
  },
);

NodeTest.test("a rule whose precondition does not hold falls back to normal tiering", () => {
  const r = fixture();
  try {
    const { rules } = readMergeRules(
      JSON.stringify({
        mergeRules: [
          // gone.test.ts is deleted upstream, so take-upstream cannot apply; stale.test.ts still
          // exists upstream, so accept-upstream-delete cannot either.
          { path: "gone.test.ts", action: "take-upstream", why: "x" },
          { path: "stale.test.ts", action: "accept-upstream-delete", why: "x" },
        ],
      }),
    );
    const byPath = Object.fromEntries(
      classifyConflicts(r.dir, {
        base: r.base,
        ours: "main",
        theirs: "up",
        paths: ["gone.test.ts", "stale.test.ts"],
        rules,
      }).map((c) => [c.path, c]),
    );
    NodeAssert.equal(byPath["gone.test.ts"].tier, "agent");
    NodeAssert.equal(byPath["stale.test.ts"].tier, "rename");
  } finally {
    r.cleanup();
  }
});

NodeTest.test(
  "malformed rules, globs, unknown actions and stray follow-up scripts are never applied",
  () => {
    const { rules, invalid } = readMergeRules(
      JSON.stringify({
        mergeRules: [
          { path: "apps/**/x.json", action: "take-upstream", why: "glob" },
          { path: "a.json", action: "take-ours", why: "unknown action" },
          { path: "b.json", action: "take-upstream" },
          { path: "c.json", action: "take-upstream", why: "x", followUp: "../../evil.sh" },
          { path: "d.json", action: "take-upstream", why: "ok" },
          { path: "d.json", action: "keep-our-delete", why: "duplicate" },
        ],
      }),
    );
    NodeAssert.deepEqual([...rules.keys()], ["d.json"]);
    NodeAssert.equal(invalid.length, 5);
    NodeAssert.equal(readMergeRules("not json").rules.size, 0);
    NodeAssert.equal(readMergeRules(JSON.stringify({ held: [] })).rules.size, 0);
  },
);

NodeTest.test(
  "resolveScripted settles every rule file in a real merge and leaves the agent's files",
  () => {
    const r = fixture();
    try {
      const { rules } = readMergeRules(RULES_JSON);
      const classified = classifyConflicts(r.dir, {
        base: r.base,
        ours: "main",
        theirs: "up",
        paths: conflictedPaths(r),
        rules,
      });
      NodeAssert.notEqual(r.gTry("merge", "--no-ff", "--no-commit", "up"), 0);
      const done = resolveScripted(r.dir, "up", scriptTierFiles(classified));
      NodeAssert.deepEqual(Object.fromEntries(done.map((d) => [d.path, d.did])), {
        "budget.json": "took upstream's file",
        "gone.test.ts": "deleted",
        "stale.test.ts": "deleted",
        "weights.json": "took upstream's file",
      });
      const unmerged = r
        .g("diff", "--name-only", "--diff-filter=U")
        .split("\n")
        .filter(Boolean)
        .sort();
      NodeAssert.deepEqual(unmerged, ["src/Adapter.ts", "stories/personal.story.ts"]);
      NodeAssert.equal(
        NodeFS.readFileSync(NodePath.join(r.dir, "weights.json"), "utf8"),
        '{\n  "a": 1.5,\n  "b": 2\n}\n',
      );
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(r.dir, "gone.test.ts")), false);
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(r.dir, "stale.test.ts")), false);
    } finally {
      r.cleanup();
    }
  },
);

NodeTest.test(
  "the repo's merge rules parse, name existing upstream paths and no personal path",
  () => {
    const here = NodePath.dirname(new URL(import.meta.url).pathname);
    const root = NodePath.resolve(here, "../../../../..");
    const text = NodeFS.readFileSync(
      NodePath.join(root, "scripts/personal/sync/held-upstream.json"),
      "utf8",
    );
    const { rules, invalid } = readMergeRules(text);
    NodeAssert.equal(invalid.length, 0);
    // 5 since nightly 6303 retired the spent FoundationPersistence.test.ts accept-upstream-delete.
    NodeAssert.ok(rules.size >= 5);
    for (const [path, rule] of rules) {
      NodeAssert.doesNotMatch(path, /\/personal\//, path);
      if (rule.followUp)
        NodeAssert.ok(NodeFS.existsSync(NodePath.join(root, rule.followUp)), rule.followUp);
      // Files we keep deleted are gone; the rest exist on our side today.
      NodeAssert.equal(
        NodeFS.existsSync(NodePath.join(root, path)),
        rule.action !== "keep-our-delete",
        path,
      );
    }
  },
);
