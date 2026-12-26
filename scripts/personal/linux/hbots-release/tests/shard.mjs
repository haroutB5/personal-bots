// Lets one slow test file run as several processes: FIXTURE_SHARD=2/4 registers
// every fourth test, starting at the second. Unset, every test is registered.
// FIXTURE_SHARD_REPORT names a file for what this shard saw and took, so the
// runner can prove that the shards together ran every test.
import * as NodeFS from "node:fs";
import * as NodeTest from "node:test";

const { FIXTURE_SHARD: shard = "", FIXTURE_SHARD_REPORT: report } = process.env;
// Not for the processes a test starts.
delete process.env.FIXTURE_SHARD;
delete process.env.FIXTURE_SHARD_REPORT;

const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard);
if (shard && !match) throw new Error(`FIXTURE_SHARD must be i/n, not ${shard}`);
/** True in an unsharded run and in shard 1: where tests that are not split are loaded. */
export const firstShard = !match || match[1] === "1";
let registered = 0;
let taken = 0;

export const test = match
  ? (...args) => {
      const mine = registered++ % Number(match[2]) === Number(match[1]) - 1;
      if (mine) taken += 1;
      return mine ? NodeTest.test(...args) : undefined;
    }
  : NodeTest.test;

if (match && report)
  process.once("exit", () => NodeFS.writeFileSync(report, JSON.stringify({ registered, taken })));
