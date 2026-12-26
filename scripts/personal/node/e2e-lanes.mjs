// e2e-smoke.mjs --lanes N: the same journeys, split over N runs of e2e-smoke.mjs side by side.
// Each run has its own throwaway server, root, browser and cleanup, so a journey that takes its
// server away takes nobody else's. The merged `--json` line has the shape of a single run.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

// Seconds in a full gate run. They only decide which lane a journey goes to: the list of journeys
// is run.mjs's, and one that is missing here still runs.
const JOURNEY_SECONDS = {
  "offline-screens": 63,
  "offline-queue": 42,
  "offline-network": 40,
  "cold-load-drop": 34,
  "stale-deploy": 32,
  "continue-chat": 13,
  "revoked-session": 8,
};
const OTHER_SECONDS = 5;

/** Longest first into the lightest lane; never an empty lane. */
export function splitIntoLanes(ids, count) {
  const seconds = (id) => JOURNEY_SECONDS[id] ?? OTHER_SECONDS;
  const lanes = Array.from({ length: Math.min(count, ids.length) }, () => ({ ids: [], total: 0 }));
  for (const id of [...ids].sort((a, b) => seconds(b) - seconds(a))) {
    const lane = lanes.reduce((best, next) => (next.total < best.total ? next : best));
    lane.ids.push(id);
    lane.total += seconds(id);
  }
  return lanes.map((lane) => lane.ids);
}

/**
 * One result from the lanes'. `lanes` is `{ ids, code, result }`, `result` being the lane's JSON
 * line or null. A journey that no lane reported is a failure, never a silent gap.
 */
export function mergeLaneResults(ids, lanes) {
  const failures = [];
  const leftovers = [];
  const journeys = [];
  let exit = 0;
  for (const lane of lanes) {
    // Both must say it passed: a lane can print a good result and still die in its cleanup.
    for (const code of [lane.code, lane.result?.exit ?? 2])
      exit = Math.max(exit, [0, 1, 2, 3].includes(code) ? code : 2);
    if (lane.result?.exit === 0 && lane.code !== 0)
      failures.push(`lane ${lane.ids.join(",")}: exit ${lane.code} after a passing result`);
    failures.push(...(lane.result?.failures ?? [`lane ${lane.ids.join(",")}: no result`]));
    leftovers.push(...(lane.result?.leftovers ?? []));
    journeys.push(...(lane.result?.journeys ?? []));
  }
  for (const id of ids) {
    if (!journeys.some((journey) => journey.id === id)) {
      failures.push(`${id}: not run`);
      exit = Math.max(exit, 2);
    }
  }
  journeys.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
  const passed = journeys.filter((journey) => journey.ok).length;
  return { exit, passed, failed: journeys.length - passed, failures, journeys, leftovers };
}

/** The journeys to run, in run.mjs's order. Throws on a name it does not know. */
export function wantedJourneys(known, wanted) {
  if (wanted === null) return known.defaults;
  const all = [...known.defaults, ...known.selftests];
  const unknown = wanted.filter((id) => !all.includes(id));
  if (unknown.length > 0) throw new Error(`unknown journey: ${unknown.join(", ")}`);
  return all.filter((id) => wanted.includes(id));
}

/** Runs the lanes, prints each one's output when it ends, and exits with the merged result. */
export async function runLanes({ smoke, ids, count, name, release, artifacts, extraArgs, json }) {
  const startedAt = Date.now();
  const children = new Set();
  // Each lane stops its own server; this process only passes the signal on and waits.
  let signalled = null;
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      signalled ??= signal;
      for (const child of children) child.kill(signal);
    });
  }
  const lanes = await Promise.all(
    splitIntoLanes(ids, count).map(async (laneIds, index) => {
      const label = `lane ${index + 1}`;
      const child = NodeChildProcess.spawn(
        process.execPath,
        [
          smoke,
          "--release",
          release,
          "--journey",
          laneIds.join(","),
          "--name",
          `${name.slice(0, 28)}-l${index + 1}`,
          "--artifacts-dir",
          NodePath.join(artifacts, `lane${index + 1}`),
          ...extraArgs,
          "--json",
        ],
        { stdio: ["ignore", "pipe", "pipe"], env: process.env },
      );
      children.add(child);
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      const code = await new Promise((resolve) => child.once("close", resolve));
      children.delete(child);
      const lines = output.trimEnd().split(/\r?\n/);
      const last = lines.findLast((line) => line.startsWith('{"exit":'));
      console.log(`--- ${label}: ${laneIds.join(", ")}`);
      console.log(lines.filter((line) => line !== last).join("\n"));
      return { ids: laneIds, code, result: last ? JSON.parse(last) : null };
    }),
  );
  if (signalled !== null) process.exit(signalled === "SIGINT" ? 130 : 143);
  const merged = mergeLaneResults(ids, lanes);
  const seconds = Math.round(((Date.now() - startedAt) / 1000) * 10) / 10;
  console.log(`e2e smoke exit ${merged.exit} in ${seconds} s over ${lanes.length} lanes`);
  if (json) {
    const { exit, passed, failed, failures, journeys, leftovers } = merged;
    console.log(
      JSON.stringify({
        exit,
        seconds,
        release,
        passed,
        failed,
        failures,
        journeys,
        leftovers,
        artifacts: exit === 0 ? null : artifacts,
      }),
    );
  }
  process.exit(merged.exit);
}
