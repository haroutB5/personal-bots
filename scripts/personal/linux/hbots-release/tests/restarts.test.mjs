// Crash and rollback detection with the live unit's settings: Restart=on-failure, RestartSec=5 and no
// crash file (80-fast-recovery.conf). A server that crashed and came back 5 s later is a failed release.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { crashReason } from "../lib/restarts.mjs";
import { sh, sleep } from "./env.mjs";
import { prepared } from "./prepare.mjs";

const TERMINAL = ["live_verified", "rolled_back", "rollback_failed", "failed"];

/** The fixture unit with the settings hbots.service has live. */
function fastRecovery(env) {
  const unit = NodeFS.readFileSync(env.unitFile, "utf8");
  NodeFS.writeFileSync(
    env.unitFile,
    unit.replace(
      "[Service]\n",
      "[Service]\nRestart=on-failure\nRestartSec=5\nLimitCORE=0:infinity\n",
    ),
  );
  NodeAssert.equal(sh("systemctl", ["--user", "daemon-reload"]).status, 0);
  NodeAssert.equal(
    sh("systemctl", ["--user", "show", env.unit, "-p", "RestartUSec", "--value"]).stdout.trim(),
    "5s",
  );
}

/** Puts `code` at the top of a release's server and keeps its evidence in step with the new file. */
function breakServer(env, sha, code) {
  const dir = NodePath.join(env.home, "releases", sha);
  const bin = NodePath.join(dir, "dist", "bin.mjs");
  NodeFS.writeFileSync(bin, `${code}\n${NodeFS.readFileSync(bin, "utf8")}`);
  const file = NodePath.join(dir, "gate-evidence.json");
  const evidence = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  evidence.binSha256 = NodeCrypto.createHash("sha256")
    .update(NodeFS.readFileSync(bin))
    .digest("hex");
  NodeFS.writeFileSync(file, JSON.stringify(evidence));
}

const die = `process.kill(process.pid, "SIGKILL")`;
const starts = (env, sha) =>
  NodeFS.readFileSync(NodePath.join(env.home, "logs", "server-fixture.log"), "utf8")
    .split("\n")
    .filter((line) => line.includes(`serve release ${sha} `)).length;

async function release(env, extra = []) {
  const launched = env.launch("", extra);
  NodeAssert.equal(launched.status, 0, launched.stdout + launched.stderr);
  const end = Date.now() + 90_000;
  while (Date.now() < end) {
    const result = env.result();
    if (TERMINAL.includes(result.status)) return result;
    await sleep(250);
  }
  throw new Error("the runner did not finish");
}

const seconds = (result) => (Date.parse(result.updatedAt) - Date.parse(result.idleAt)) / 1000;

NodeTest.test("the unit's restart count, not its state, decides what a crash is", () => {
  const up = { restarts: 3, active: "active", sub: "running", result: "success" };
  NodeAssert.equal(crashReason({ restarts: 3 }, up), null);
  NodeAssert.match(crashReason({ restarts: 2 }, up), /crashed after the start/);
  // The 5 s before systemd starts it again already count.
  const waiting = { restarts: 3, active: "activating", sub: "auto-restart", result: "signal" };
  NodeAssert.match(
    crashReason({ restarts: 3 }, waiting),
    /1 automatic restart, last result signal/,
  );
  NodeAssert.equal(crashReason({ restarts: 3 }, waiting, 1), null);
  NodeAssert.match(
    crashReason({ restarts: 3 }, { ...waiting, restarts: 4 }, 1),
    /2 automatic restarts/,
  );
  NodeAssert.match(
    crashReason({ restarts: 0 }, { ...up, restarts: 0, active: "failed", result: "exit-code" }),
    /unit failed/,
  );
  NodeAssert.match(
    crashReason({ restarts: 0 }, { ...up, restarts: 0, active: "inactive" }),
    /stopped by itself/,
  );
  // systemctl could not be asked: nothing is claimed, the process check still runs.
  NodeAssert.equal(crashReason({ restarts: 0 }, null), null);
});

NodeTest.describe("a server that crashes with RestartSec=5", { concurrency: true }, () => {
  NodeTest.it(
    "one crash at the start is rolled back although the next start is fine",
    async (t) => {
      const env = await prepared(t, {}, (e) => {
        fastRecovery(e);
        const once = JSON.stringify(NodePath.join(e.home, "flags", "crashed-once"));
        breakServer(
          e,
          e.release,
          `import * as Fs from "node:fs";\nif (!Fs.existsSync(${once})) { Fs.writeFileSync(${once}, "1"); ${die}; }`,
        );
      });
      const result = await release(env);
      NodeAssert.equal(result.status, "rolled_back", JSON.stringify(result.error));
      NodeAssert.match(result.error, /crashed after the start/);
      NodeAssert.equal(env.serverJson().release, env.rollback);
    },
  );

  NodeTest.it("a crash loop is rolled back in seconds, not after the start timeout", async (t) => {
    const env = await prepared(t, {}, (e) => {
      fastRecovery(e);
      breakServer(e, e.release, `${die};`);
    });
    const result = await release(env);
    NodeAssert.equal(result.status, "rolled_back", JSON.stringify(result.error));
    NodeAssert.match(result.error, /crashed after the start/);
    NodeAssert.ok(seconds(result) < 20, `took ${seconds(result)} s, start timeout is 40 s`);
    NodeAssert.equal(env.serverJson().release, env.rollback);
  });

  NodeTest.it(
    "a crash inside the stability window ends the smoke test and rolls back",
    async (t) => {
      const env = await prepared(t, {}, (e) => {
        fastRecovery(e);
        breakServer(e, e.release, `setTimeout(() => ${die}, 3000);`);
      });
      const result = await release(env, ["--stable-seconds", "10"]);
      NodeAssert.equal(result.status, "rolled_back", JSON.stringify(result.error));
      NodeAssert.match(result.serverCrashed, /crashed|gone|replaced/);
      NodeAssert.equal(starts(env, env.release), 1, "rolled back before systemd started it again");
    },
  );

  NodeTest.it("both releases crash: rollback_failed, and it says so quickly", async (t) => {
    const env = await prepared(t, {}, (e) => {
      fastRecovery(e);
      breakServer(e, e.release, `${die};`);
      // The live server is already running; only its next start crashes.
      breakServer(e, e.rollback, `${die};`);
    });
    const result = await release(env);
    NodeAssert.equal(result.status, "rollback_failed", JSON.stringify(result.error));
    NodeAssert.match(result.error, /rollback: the server crashed after the start/);
    NodeAssert.ok(seconds(result) < 30, `took ${seconds(result)} s`);
  });

  NodeTest.it("a healthy release still goes live with the same unit settings", async (t) => {
    const env = await prepared(t, {}, fastRecovery);
    const result = await release(env);
    NodeAssert.equal(result.status, "live_verified", JSON.stringify(result.error));
    NodeAssert.equal(result.serverCrashed, null);
  });
});
