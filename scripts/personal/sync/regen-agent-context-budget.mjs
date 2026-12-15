#!/usr/bin/env node
// Rewrites apps/server/src/provider/agentContextBudget.json to the values
// AgentContextBudget.test.ts measures, then runs the test again to prove it.
//
// The file is a measurement, not a choice: after an upstream merge neither our
// value nor upstream's is right, so the sync's merge rule takes upstream's file
// and this script (the rule's `then`) sets the measured values. It reads the
// test's own "- Expected / + Received" diff, so it measures exactly what the
// test asserts and never edits the test.
//
//   node scripts/personal/sync/regen-agent-context-budget.mjs   (from the repo root)
// Exit 0: the test passes (changed or not). Exit 1: it still fails or no values parsed.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const repo = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../../..");
const serverDir = NodePath.join(repo, "apps/server");
const budgetFile = NodePath.join(serverDir, "src/provider/agentContextBudget.json");
const TEST = "src/provider/AgentContextBudget.test.ts";

/** Received values from the test's object diff ("+   \"key\": 123,"). Pure. */
export function receivedValues(output) {
  const out = {};
  for (const m of output.matchAll(/^\s*\+\s+"(\w+)":\s*(\d+),?\s*$/gm)) out[m[1]] = Number(m[2]);
  return out;
}

function runTest() {
  const r = NodeChildProcess.spawnSync(
    "vp",
    ["test", "run", TEST, "-t", "agent context matches the committed budget"],
    {
      cwd: serverDir,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_ENV: "test",
        NO_COLOR: "1",
        FORCE_COLOR: "0",
        PATH: [NodePath.join(repo, "node_modules/.bin"), process.env.PATH].join(":"),
      },
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  return { code: r.status ?? 1, output: `${r.stdout ?? ""}\n${r.stderr ?? ""}` };
}

function main() {
  const first = runTest();
  if (first.code === 0) {
    console.log("agentContextBudget.json already matches the measured values");
    return 0;
  }
  const received = receivedValues(first.output);
  const current = JSON.parse(NodeFS.readFileSync(budgetFile, "utf8"));
  const unknown = Object.keys(received).filter((k) => !Object.hasOwn(current, k));
  if (Object.keys(received).length === 0 || unknown.length) {
    console.error(
      `could not read the measured values from the test output${unknown.length ? ` (unknown keys ${unknown.join(", ")})` : ""}`,
    );
    console.error(first.output.slice(-4000));
    return 1;
  }
  const next = { ...current, ...received };
  NodeFS.writeFileSync(budgetFile, `${JSON.stringify(next, null, 2)}\n`);
  const second = runTest();
  if (second.code !== 0) {
    console.error("the budget test still fails after setting the measured values");
    console.error(second.output.slice(-4000));
    return 1;
  }
  console.log(`agentContextBudget.json set to the measured values: ${JSON.stringify(received)}`);
  return 0;
}

if (process.argv[1] && NodeURL.fileURLToPath(import.meta.url) === NodePath.resolve(process.argv[1]))
  process.exit(main());
