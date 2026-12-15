// node --test scripts/personal/linux/hbots-upstream-sync/tests/*.test.mjs
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { matchDecision, readDecisionLog, sortDecisions } from "../lib/decisions.mjs";

const here = NodePath.dirname(new URL(import.meta.url).pathname);
const repoLog = () =>
  readDecisionLog(
    NodeFS.readFileSync(
      NodePath.join(here, "..", "..", "..", "sync", "held-upstream.json"),
      "utf8",
    ),
  );

// The two decisions the 15 Dec 11:43Z run held on (nightly 20261215.6253),
// exactly as the triage agent named them.
const TITLE = { id: "thread-title-style-short", shas: ["b6d2b6a2130"] };
const USAGE = { id: "usage-page-per-account-revert", shas: ["8a6dda0df6c"] };

NodeTest.test("Harout's 15 Dec decisions are settled in held-upstream.json", () => {
  const { fresh, settled, pending } = sortDecisions([TITLE, USAGE], repoLog());
  NodeAssert.deepEqual(fresh, []);
  NodeAssert.deepEqual(pending, []);
  NodeAssert.deepEqual(
    settled.map((s) => [s.decision.id, s.key, s.by]),
    [
      ["thread-title-style-short", "thread-title-style-short", "id"],
      ["usage-page-per-account-revert", "usage-by-account-withdrawn", "alias"],
    ],
  );
});

NodeTest.test("a renamed decision still matches by its upstream sha", () => {
  const renamed = { id: "titles-sentence-case-v2", shas: ["b6d2b6a2130f00"] };
  NodeAssert.deepEqual(matchDecision(renamed, repoLog()), {
    status: "accepted",
    key: "thread-title-style-short",
    by: "sha",
  });
});

NodeTest.test("held entries stay pending, new decisions hold", () => {
  const log = readDecisionLog(
    JSON.stringify({
      held: [{ id: "claude-reset-credit-options", shas: [] }],
      accepted: [{ key: "a", aliases: ["b"], shas: ["1234567abc"] }],
    }),
  );
  const out = sortDecisions(
    [
      { id: "claude-reset-credit-options", shas: [] },
      { id: "something-new", shas: ["9999999"] },
      { id: "b", shas: [] },
    ],
    log,
  );
  NodeAssert.deepEqual(
    out.fresh.map((d) => d.id),
    ["something-new"],
  );
  NodeAssert.deepEqual(
    out.pending.map((p) => p.key),
    ["claude-reset-credit-options"],
  );
  NodeAssert.deepEqual(
    out.settled.map((p) => [p.key, p.by]),
    [["a", "alias"]],
  );
});

NodeTest.test("short or empty shas never match, bad JSON reads as empty", () => {
  const log = readDecisionLog(JSON.stringify({ accepted: [{ key: "a", shas: ["abc"] }] }));
  NodeAssert.equal(matchDecision({ id: "x", shas: ["abc"] }, log), null);
  NodeAssert.equal(matchDecision({ id: "x", shas: [] }, log), null);
  NodeAssert.deepEqual(readDecisionLog("{not json"), { held: [], accepted: [] });
  NodeAssert.deepEqual(readDecisionLog(undefined), { held: [], accepted: [] });
});
