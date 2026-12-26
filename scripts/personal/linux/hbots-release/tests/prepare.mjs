// One prepared fixture per test: the cleanup is registered on the test context before the prepare
// assertion, so a failed prepare cannot leave a started unit behind.
import * as NodeAssert from "node:assert/strict";
import { makeEnv, sleep } from "./env.mjs";

export async function prepared(t, opts = {}, setup) {
  const env = await makeEnv(opts);
  t.after(() => env.stop());
  env.start();
  env.target(opts.target);
  await setup?.(env);
  env.writePins();
  const r = env.runner("--prepare");
  NodeAssert.equal(r.status, 0, r.stdout + r.stderr);
  return env;
}

const FINISHED = ["live_verified", "rolled_back", "rollback_failed", "failed"];

/** The result of a launched real run, once it has ended. */
export async function finished(env, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const result = env.result();
      if (result.mode === "run" && FINISHED.includes(result.status)) return result;
    } catch {}
    await sleep(300);
  }
  throw new Error("runner did not finish in time");
}
