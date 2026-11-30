// chatperf:check - compares the Android chat perf probe (verify-hbots-android
// VERIFY_PROBE=chat-perf, its chat-perf.json) with chatperf-budget.json.
//
//   node scripts/personal/perf/chatperf-check.mjs --report <evidence>/chat-perf.json
//   node scripts/personal/perf/chatperf-check.mjs --report <file> --ratchet   # lower beaten budgets
//
// Same rules as slow3g-check.mjs: a budget is a ceiling, it only ever goes
// down, and --ratchet lowers a beaten one to the slowest cycle plus headroom
// (so one quick run cannot set a budget the next ordinary run fails). `slack`
// is an absolute floor for small values. A metric with `cycles` names the
// per-cycle array its slowest value comes from; without it the summary value
// itself is used. Lab only: the laptop emulator FindX9Pro-QA, swiftshader,
// during a live streamed turn (see README.md, "Android chat perf").
import * as NodeFS from "node:fs";

import { round } from "./lib.mjs";

const budgetFile = new URL("./chatperf-budget.json", import.meta.url);
const budget = JSON.parse(NodeFS.readFileSync(budgetFile, "utf8"));
const reportFlag = process.argv.indexOf("--report");
if (reportFlag < 0) {
  console.error("usage: chatperf-check.mjs --report <chat-perf.json> [--ratchet]");
  process.exit(2);
}
const ratchet = process.argv.includes("--ratchet");
const reportPath = process.argv[reportFlag + 1];
const report = JSON.parse(NodeFS.readFileSync(reportPath, "utf8"));

const pick = (object, path) =>
  path.split(".").reduce((value, key) => (value == null ? undefined : value[key]), object);

let failed = 0;
let lowered = 0;
for (const [path, rule] of Object.entries(budget.metrics)) {
  const observed = pick(report.summary, path);
  if (typeof observed !== "number") {
    console.log(`FAIL ${path}: no data`);
    failed += 1;
    continue;
  }
  const cycles = rule.cycles ? pick(report.summary, rule.cycles) : undefined;
  const slowest = Array.isArray(cycles) && cycles.length > 0 ? Math.max(...cycles) : observed;
  const ok = observed <= rule.max;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${path}=${observed} budget=${rule.max} (headroom ${(rule.headroom ?? 0) * 100}%, slowest ${slowest})`,
  );
  if (!ok) failed += 1;
  const candidate = round(
    Math.max(slowest * (1 + (rule.headroom ?? 0)), slowest + (rule.slack ?? 0)),
    1,
  );
  if (ratchet && ok && candidate < rule.max) {
    rule.max = candidate;
    lowered += 1;
  }
}
if (ratchet && lowered > 0) {
  budget.ratchetHistory = [
    ...(budget.ratchetHistory ?? []),
    { at: budget.ratchetedAt, from: budget.ratchetedFrom },
  ];
  budget.ratchetedAt = new Date().toISOString();
  budget.ratchetedFrom = reportPath;
  NodeFS.writeFileSync(budgetFile, `${JSON.stringify(budget, null, 2)}\n`);
  console.log(`ratchet: lowered ${lowered} budget(s); commit chatperf-budget.json with the change`);
}
console.log(
  failed === 0 ? "chatperf:check passed" : `chatperf:check FAILED (${failed} over budget)`,
);
process.exit(failed === 0 ? 0 : 1);
