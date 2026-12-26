#!/usr/bin/env node
// Runs the release-tools gate's test files side by side instead of one at a time.
//
//   release-tools-run.mjs <test file>...
//
// Three lanes run at once. One holds the runner fixtures (real throwaway systemd
// units): compact.test.mjs first, then release.test.mjs, never both, each split
// into shards with a fixture cache of its own so one shard's reaper cannot see
// another's fixtures. One splits the collector tests the same way. The last runs
// every remaining file.
// Exit code: 0 when every process passed and the shards add up to whole files, else 1.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// Fixture files run one after the other, in this order; self-contained files beside the rest.
const FIXTURE_SHARDS = { "compact.test.mjs": 3, "release.test.mjs": 4 };
const SPLIT_SHARDS = { "tools.test.mjs": 4 };
const OTHERS_CONCURRENCY = 4;

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("release-tools-run: name the test files to run");
  process.exit(1);
}

let tests = 0;
const cacheBase = NodePath.join(NodeOS.homedir(), ".cache", "hbots-fixture-shards");

function run(label, args, env = {}) {
  const started = Date.now();
  return new Promise((resolve) => {
    const out = [];
    const child = NodeChildProcess.spawn(process.execPath, args, {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => out.push(d));
    child.on("close", (code, signal) => {
      // The last summary is node's own; an earlier one is a test's output.
      const summary = [
        ...Buffer.concat(out)
          .toString()
          .matchAll(/^(?:#|ℹ) tests (\d+)$/gm),
      ].at(-1);
      tests += Number(summary?.[1] ?? 0);
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      process.stdout.write(
        `\n=== ${label}: ${code === 0 ? "PASS" : `FAIL (${signal ?? code})`} in ${seconds} s\n`,
      );
      process.stdout.write(Buffer.concat(out));
      resolve(code === 0);
    });
  });
}

const fileNamed = (name) => files.find((f) => NodePath.basename(f) === name);

/** Every shard saw the same tests, and together they took each one once. */
function wholeFile(name, reports) {
  const seen = reports.map((report) => report?.registered);
  const taken = reports.reduce((sum, report) => sum + (report?.taken ?? 0), 0);
  const ok = seen[0] > 0 && seen.every((count) => count === seen[0]) && taken === seen[0];
  console.log(
    `\n=== ${name}: ${ok ? "" : "FAIL, "}the shards ran ${taken} of ${seen.map((count) => count ?? "?").join("/")} tests`,
  );
  return ok;
}

let cacheCount = 0;
async function shards(name, file, count) {
  const reports = [];
  const results = await Promise.all(
    Array.from({ length: count }, (_, i) => {
      // The directory name must not repeat the file name: tests search their logs for words.
      const cache = NodePath.join(cacheBase, `${process.pid}-${(cacheCount += 1)}`);
      const report = `${cache}.json`;
      NodeFS.mkdirSync(cacheBase, { recursive: true });
      return run(`${name} shard ${i + 1}/${count}`, ["--test", file], {
        FIXTURE_SHARD: `${i + 1}/${count}`,
        FIXTURE_SHARD_REPORT: report,
        HBOTS_RELEASE_FIXTURE_CACHE: cache,
      }).then((ok) => {
        try {
          reports[i] = JSON.parse(NodeFS.readFileSync(report, "utf8"));
          NodeFS.unlinkSync(report);
        } catch {
          reports[i] = null;
        }
        // A passing shard leaves its cache empty; a failed one keeps it.
        try {
          NodeFS.rmdirSync(cache);
        } catch {}
        return ok;
      });
    }),
  );
  return [...results, wholeFile(name, reports)];
}

async function fixtureLane() {
  const results = [];
  for (const [name, count] of Object.entries(FIXTURE_SHARDS)) {
    const file = fileNamed(name);
    if (file) results.push(...(await shards(name, file, count)));
  }
  return results.every(Boolean);
}

async function splitLane() {
  const results = await Promise.all(
    Object.entries(SPLIT_SHARDS).map(([name, count]) =>
      fileNamed(name) ? shards(name, fileNamed(name), count) : [],
    ),
  );
  return results.flat().every(Boolean);
}

async function otherLane() {
  const rest = files.filter((f) => {
    const name = NodePath.basename(f);
    return !(name in FIXTURE_SHARDS) && !(name in SPLIT_SHARDS);
  });
  if (rest.length === 0) return true;
  return run(`${rest.length} other files`, [
    "--test",
    `--test-concurrency=${OTHERS_CONCURRENCY}`,
    ...rest,
  ]);
}

const started = Date.now();
const results = await Promise.all([fixtureLane(), splitLane(), otherLane()]);
const ok = results.every(Boolean);
console.log(
  `\nrelease-tools-run: ${ok ? "PASS" : "FAIL"}, ${tests} tests in ${((Date.now() - started) / 1000).toFixed(1)} s`,
);
process.exit(ok ? 0 : 1);
