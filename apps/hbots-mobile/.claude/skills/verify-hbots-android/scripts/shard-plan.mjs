// Splits the flows over emulators and joins their verdicts, for verify-shards.sh.
// CLI: shard-plan.mjs plan <shards> [1,2,3] | join <wanted flows> <evidence folder of each shard...>
// Join exits 0 (every wanted flow passed), 1 (a flow failed) or 2 (a flow has no verdict).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { F10_FILLERS, FLOWS } from "./select-flows.mjs";

/** Seconds of each flow with its reset, release 1.68.19 on the laptop (cicd-10x finding 07). */
export const SECONDS = {
  1: 7,
  2: 14,
  3: 5,
  4: 13,
  5: 15,
  6: 16,
  7: 9,
  8: 16,
  9: 12,
  10: 35,
  11: 16,
  12: 34,
  13: 16,
  14: 17,
  15: 46,
  16: 8,
  17: 47,
  18: 73,
  19: 12,
};
/** Flow 10 waits for the server's 2-minute decline; its fillers run during that wait. */
const F10_WAIT = 120;

/** Flows that must share one emulator: 4 and 8 use one seed, 10 is filled by its fillers. */
function groups(flows) {
  const left = new Set(flows);
  const take = (wanted) => wanted.filter((flow) => left.delete(flow));
  const seconds = (group) => group.reduce((sum, flow) => sum + SECONDS[flow], 0);
  const out = [];
  if (left.has(10)) {
    const fillers = take(F10_FILLERS);
    take([10]);
    out.push({
      flows: [10, ...fillers],
      seconds: SECONDS[10] + Math.max(F10_WAIT, seconds(fillers)),
    });
  }
  const seeded = take([4, 8]);
  if (seeded.length > 0) out.push({ flows: seeded, seconds: seconds(seeded) });
  for (const flow of left) out.push({ flows: [flow], seconds: SECONDS[flow] });
  return out;
}

/** Longest group first, each to the emulator with the least work. Never an empty shard. */
export function planShards(count, flows = FLOWS) {
  const unknown = flows.filter((flow) => !FLOWS.includes(flow));
  if (unknown.length > 0 || flows.length === 0 || new Set(flows).size !== flows.length)
    throw new Error(`not a list of flows: ${flows.join(",") || "empty"}`);
  if (!Number.isInteger(count) || count < 1) throw new Error(`not a number of shards: ${count}`);
  const shards = Array.from({ length: count }, () => ({ flows: [], seconds: 0 }));
  for (const group of groups(flows).toSorted((a, b) => b.seconds - a.seconds)) {
    const shard = shards.reduce((least, next) => (next.seconds < least.seconds ? next : least));
    shard.flows.push(...group.flows);
    shard.seconds += group.seconds;
  }
  return shards
    .filter((shard) => shard.flows.length > 0)
    .map((shard) => ({ ...shard, flows: shard.flows.toSorted((a, b) => a - b) }));
}

/**
 * One verdict from all shards. `rows` is every [flow, name, verdict, seconds, reason] any shard
 * wrote. A flow nobody judged, or that two shards judged, is a setup failure: never a pass.
 */
export function joinShards(wanted, rows) {
  const lines = [];
  const missing = [];
  let failed = 0;
  for (const flow of wanted) {
    const mine = rows.filter((row) => row[0] === String(flow));
    for (const [, name, verdict, seconds, reason] of mine)
      lines.push(`flow ${flow} ${name} ${verdict} (${seconds} s): ${reason}`);
    if (mine.length !== 1 || !["PASS", "FAIL"].includes(mine[0][2])) missing.push(flow);
    else if (mine[0][2] === "FAIL") failed += 1;
  }
  const flaky = rows.filter((row) => row[4]?.startsWith("FLAKY")).map((row) => row[0]);
  const code = missing.length > 0 ? 2 : failed > 0 ? 1 : 0;
  const passed = wanted.length - failed - missing.length;
  const summary = [
    `${passed} of ${wanted.length} flows passed`,
    ...(failed > 0 ? [`${failed} failed`] : []),
    ...(flaky.length > 0 ? [`FLAKY ${flaky.join(",")}`] : []),
    ...(missing.length > 0 ? [`no single verdict for ${missing.join(",")}`] : []),
  ].join(", ");
  return { code, lines, summary };
}

const readRows = (folder) => {
  const path = NodePath.join(folder, "results.tsv");
  if (!NodeFS.existsSync(path)) return [];
  const text = NodeFS.readFileSync(path, "utf8").trimEnd();
  return text === "" ? [] : text.split("\n").map((line) => line.split("\t"));
};

const isMain =
  process.argv[1] && NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url);
if (isMain) {
  const [command, first, ...rest] = process.argv.slice(2);
  const list = (text) => text.split(",").map(Number);
  if (command === "plan") {
    for (const { flows } of planShards(Number(first), rest[0] ? list(rest[0]) : FLOWS))
      console.log(flows.join(","));
  } else if (command === "join") {
    const { code, lines, summary } = joinShards(list(first), rest.flatMap(readRows));
    const time = new Date().toISOString().slice(11, 19);
    for (const line of lines) console.log(`${time} ${line}`);
    console.log(summary);
    process.exitCode = code;
  } else {
    console.error(
      "usage: shard-plan.mjs plan <shards> [flows] | join <flows> <evidence folder...>",
    );
    process.exitCode = 2;
  }
}
