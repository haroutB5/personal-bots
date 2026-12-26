// Lets one slow test file run as several processes: FIXTURE_SHARD=2/4 registers
// every fourth test, starting at the second. Unset, every test is registered.
import * as NodeTest from "node:test";

const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(process.env.FIXTURE_SHARD ?? "");
if (process.env.FIXTURE_SHARD && !match)
  throw new Error(`FIXTURE_SHARD must be i/n, not ${process.env.FIXTURE_SHARD}`);
let registered = 0;

export const test = match
  ? (...args) => {
      const mine = registered++ % Number(match[2]) === Number(match[1]) - 1;
      return mine ? NodeTest.test(...args) : undefined;
    }
  : NodeTest.test;
