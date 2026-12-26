import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { mergeLaneResults, splitIntoLanes, wantedJourneys } from "../e2e-lanes.mjs";

const ids = ["a", "offline-screens", "offline-queue", "b", "cold-load-drop"];
const ran = (laneIds, ok = true) => ({
  ids: laneIds,
  code: ok ? 0 : 1,
  result: {
    exit: ok ? 0 : 1,
    failures: ok ? [] : [`${laneIds[0]}: broke`],
    leftovers: [],
    journeys: laneIds.map((id, index) => ({ id, ok: ok || index > 0, ms: 1 })),
  },
});

NodeTest.test("every journey lands in exactly one lane, and no lane is empty", () => {
  for (const count of [1, 2, 4, 9]) {
    const lanes = splitIntoLanes(ids, count);
    NodeAssert.equal(lanes.length, Math.min(count, ids.length));
    NodeAssert.ok(lanes.every((lane) => lane.length > 0));
    NodeAssert.deepEqual(lanes.flat().toSorted(), ids.toSorted());
  }
});

NodeTest.test("lanes merge into the shape of one run", () => {
  const merged = mergeLaneResults(["a", "b", "c"], [ran(["b"]), ran(["a", "c"])]);
  NodeAssert.equal(merged.exit, 0);
  NodeAssert.equal(merged.passed, 3);
  NodeAssert.deepEqual(
    merged.journeys.map((journey) => journey.id),
    ["a", "b", "c"],
  );
});

NodeTest.test("a failed, silent or incomplete lane fails the whole run", () => {
  NodeAssert.equal(mergeLaneResults(["a", "b"], [ran(["a"], false), ran(["b"])]).exit, 1);
  const silent = mergeLaneResults(["a", "b"], [ran(["a"]), { ids: ["b"], code: 0, result: null }]);
  NodeAssert.equal(silent.exit, 2);
  NodeAssert.match(silent.failures.join("\n"), /b: not run/);
  const short = mergeLaneResults(["a", "b"], [{ ...ran(["a"]), ids: ["a", "b"] }]);
  NodeAssert.equal(short.exit, 2);
});

NodeTest.test("a lane that prints a pass but exits with an error, or by a signal, fails", () => {
  for (const code of [1, null]) {
    const merged = mergeLaneResults(["a", "b"], [ran(["a"]), { ...ran(["b"]), code }]);
    NodeAssert.notEqual(merged.exit, 0);
    NodeAssert.match(merged.failures.join("\n"), /lane b: exit/);
  }
});

NodeTest.test("a journey name nobody knows is an error, not a shorter run", () => {
  const known = { defaults: ["a", "b"], selftests: ["s"] };
  NodeAssert.deepEqual(wantedJourneys(known, null), ["a", "b"]);
  NodeAssert.deepEqual(wantedJourneys(known, ["s", "b"]), ["b", "s"]);
  NodeAssert.throws(() => wantedJourneys(known, ["a", "typo"]), /unknown journey: typo/);
});
