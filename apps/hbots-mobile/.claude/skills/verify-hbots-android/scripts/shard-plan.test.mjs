// Run: node --test apps/hbots-mobile/.claude/skills/verify-hbots-android/scripts/shard-plan.test.mjs
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { FLOWS } from "./select-flows.mjs";
import { joinShards, planShards, SECONDS } from "./shard-plan.mjs";

const sorted = (flows) => flows.toSorted((a, b) => a - b);
const row = (flow, verdict = "PASS", reason = "ok") => [String(flow), "name", verdict, "3", reason];

NodeTest.test("every flow lands on exactly one emulator, whatever the number", () => {
  NodeAssert.deepEqual(sorted(Object.keys(SECONDS).map(Number)), sorted(FLOWS));
  for (const count of [1, 2, 3, 4, 9]) {
    const shards = planShards(count);
    NodeAssert.deepEqual(sorted(shards.flatMap((shard) => shard.flows)), sorted(FLOWS));
    for (const { flows } of shards) {
      NodeAssert.ok(flows.length > 0);
      NodeAssert.equal(flows.includes(4), flows.includes(8), "flows 4 and 8 share a seed");
    }
  }
});

NodeTest.test("two emulators get about the same work", () => {
  const [a, b] = planShards(2).map((shard) => shard.seconds);
  NodeAssert.ok(Math.abs(a - b) < 15, `${a} and ${b}`);
});

NodeTest.test("a chosen list of flows is split, and a wrong one refused", () => {
  NodeAssert.deepEqual(
    planShards(2, [3]).map((shard) => shard.flows),
    [[3]],
  );
  for (const flows of [[], [99], [1, 1], [Number.NaN]])
    NodeAssert.throws(() => planShards(2, flows));
  NodeAssert.throws(() => planShards(0));
});

NodeTest.test("only one PASS for every wanted flow is a pass", () => {
  NodeAssert.equal(joinShards([1, 2], [row(1), row(2)]).code, 0);
  NodeAssert.equal(joinShards([1, 2], [row(1), row(2, "FAIL")]).code, 1);
  NodeAssert.equal(joinShards([1, 2], [row(1)]).code, 2, "nobody judged flow 2");
  NodeAssert.equal(joinShards([1, 2], [row(1), row(1), row(2)]).code, 2, "judged twice");
  NodeAssert.equal(joinShards([1, 2], [row(1), row(2, "LINK-LOST")]).code, 2);
  NodeAssert.equal(
    joinShards([1, 2], [row(1, "FAIL")]).code,
    2,
    "a missing verdict outranks a failure",
  );
});

NodeTest.test("a flaky flow is named in the summary and keeps its verdict", () => {
  const strict = joinShards([1], [row(1, "FAIL", "FLAKY: failed once (x), then passed")]);
  NodeAssert.equal(strict.code, 1);
  NodeAssert.match(strict.summary, /FLAKY 1/u);
  NodeAssert.match(strict.lines[0], /^flow 1 name FAIL \(3 s\): FLAKY/u);
  const allowed = joinShards([1], [row(1, "PASS", "FLAKY: failed once (x), then passed")]);
  NodeAssert.equal(allowed.code, 0);
  NodeAssert.match(allowed.summary, /FLAKY 1/u);
});
