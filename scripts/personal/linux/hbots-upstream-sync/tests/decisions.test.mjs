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

// ---------------------------------------------------------------- HANDOFF evidence block

import { carriedEvidence } from "../lib/notes.mjs";

NodeTest.test("the HANDOFF keeps gate-evidence's block for this release only", () => {
  const sha = "2dbe8d7074a8bd5b4662ee2ac2f52a0251439327";
  const block = `<!-- gate-evidence:begin sha=${sha} release=2dbe8d7074a8 json-sha256=${"a".repeat(64)} result=PASS -->\n- server-tests: PASS, exit 0\n<!-- gate-evidence:end -->`;
  const timing = "<!-- gate-timing:begin -->\n```\nx\n```\n<!-- gate-timing:end -->";
  const notes = `# old\n\n## Gate evidence\n\n${block}\n\n${timing}\n`;
  NodeAssert.equal(carriedEvidence(notes, "2dbe8d7074a8"), `${block}\n\n${timing}`);
  NodeAssert.equal(carriedEvidence(notes, "85c5c8ad3ce7"), null, "another release's block");
  NodeAssert.equal(
    carriedEvidence(notes.replace("result=PASS", "result=FAIL"), "2dbe8d7074a8"),
    null,
  );
  NodeAssert.equal(carriedEvidence("# no block\n", "2dbe8d7074a8"), null);
});

// ---------------------------------------------------------------- red gates

import { failedGates, failureExcerpt } from "../lib/gateFailures.mjs";

NodeTest.test("a red gate run hands the repair agent its failing lines", () => {
  NodeAssert.deepEqual(
    failedGates([
      "server-tests: FAIL (exit 1, 1029 s, 4 jobs)",
      "web-tests: PASS (exit 0, 118 s, 1 job)",
      "FAIL: /x/gate-evidence.json",
    ]),
    ["server-tests"],
  );
  // The 15 Dec 12:43Z server lane 1 failure, as vitest printed it (with colour codes).
  const log = [
    "\u001b[32m ✓\u001b[39m src/a.test.ts (3 tests)",
    " ❯ src/provider/providerMaintenanceRunner.test.ts (29 tests | 1 failed) 944ms",
    "   × a caller that goes away does not cancel a queued update 19ms",
    "",
    " FAIL  src/provider/providerMaintenanceRunner.test.ts > a caller that goes away does not cancel a queued update",
    "AssertionError: expected false to equal true",
    ...Array.from({ length: 30 }, (_, i) => `filler ${i}`),
    " Test Files  1 failed | 178 passed (179)",
  ].join("\n");
  const out = failureExcerpt(log, { context: 2 });
  NodeAssert.match(out, /× a caller that goes away/);
  NodeAssert.match(out, /AssertionError: expected false to equal true/);
  NodeAssert.match(out, /Test Files {2}1 failed/);
  NodeAssert.doesNotMatch(out, /\u001b\[/);
  NodeAssert.doesNotMatch(out, /filler 20/);
  NodeAssert.match(out, /\.\.\./);
  NodeAssert.equal(failureExcerpt("all good\n"), "");
  NodeAssert.ok(
    failureExcerpt(Array(500).fill("FAIL  x").join("\n"), { maxLines: 10 }).split("\n").length <=
      11,
  );
});

// ---------------------------------------------------------------- old-phone verdicts

import { emulatorVerdict } from "../lib/gateFailures.mjs";

NodeTest.test(
  "a lost tunnel is a setup failure, not an app verdict; the newest RESULT counts",
  () => {
    const pass =
      "RESULT PASS in 147s total, 1s waiting for a heavy-job slot, 146s of work (emulator boot 26s, setup+drive 60s, flows 48s), device laptop";
    const setup =
      "RESULT SETUP-FAIL (link lost at flow 1 (chat-send-reply), not an app verdict, flows 1,9,12 not judged, rerun: the public tunnel URL does not answer (http 000)) in 148s total";
    const fail = "RESULT FAIL (flow 9 long-press-reply) in 130s total";
    NodeAssert.equal(emulatorVerdict(`${pass}\n...\n${setup}\n`, 2).kind, "setup");
    NodeAssert.equal(emulatorVerdict(`${setup}\n...\n${pass}\n`, 0).kind, "pass");
    NodeAssert.equal(emulatorVerdict(`${pass}\n${fail}\n`, 1).kind, "fail");
    NodeAssert.equal(emulatorVerdict("verify: usage\n", 2).kind, "setup");
    NodeAssert.equal(
      emulatorVerdict(`${pass}\n`, 1).kind,
      "fail",
      "a non-zero exit is never a pass",
    );
  },
);

import { hookErrors } from "../lib/gateFailures.mjs";

NodeTest.test("a refused repair commit is reported with the hook's error lines", () => {
  const out = [
    "\u001b[32m✔\u001b[0m vp fmt --no-error-on-unmatched-pattern",
    "✖ node scripts/lint-staged.ts",
    "✖ Failed to run tasks for staged files!",
    "apps/server/src/personal/desktop/routes.test.ts:1:1: error t3code(require-suppression-reason): Write this as `oxlint-disable[-next-line] effecttsgo/<rule-in-kebab-case> -- reason`.",
    "VITE+ - pre-commit script failed (code 1)",
  ].join("\n");
  NodeAssert.match(
    hookErrors(out),
    /^apps\/server\/src\/personal\/desktop\/routes\.test\.ts:1:1: error t3code\(require-suppression-reason\)/,
  );
  NodeAssert.doesNotMatch(hookErrors(out), /Failed to run tasks/);
  NodeAssert.equal(hookErrors("all fine"), "no error lines in the hook output");
});
