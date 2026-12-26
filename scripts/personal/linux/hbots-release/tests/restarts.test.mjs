// Crash and rollback detection with the live unit's settings: Restart=on-failure, RestartSec=5 and no
// crash file (80-fast-recovery.conf). A server that crashed and came back 5 s later is a failed release.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { crashReason } from "../lib/restarts.mjs";
import { HERE, sh, sleep } from "./env.mjs";
import { prepared } from "./prepare.mjs";

const TERMINAL = ["live_verified", "rolled_back", "rollback_failed", "failed"];

/** What install-units.sh puts beside hbots.service, so this test follows the template. */
const FAST_RECOVERY = NodePath.join(HERE, "../../systemd/hbots-fast-recovery.conf");

/** The fixture unit with the settings hbots.service has live. */
function fastRecovery(env) {
  const unit = NodeFS.readFileSync(env.unitFile, "utf8");
  NodeFS.writeFileSync(
    env.unitFile,
    unit.replace(
      "[Service]\n",
      `[Service]\nRestart=on-failure\n${NodeFS.readFileSync(FAST_RECOVERY, "utf8")
        .split("\n")
        .filter((line) => /^\w+=/.test(line))
        .join("\n")}\n`,
    ),
  );
  NodeAssert.equal(sh("systemctl", ["--user", "daemon-reload"]).status, 0);
  NodeAssert.deepEqual(
    sh("systemctl", ["--user", "show", env.unit, "-p", "RestartUSec,TimeoutStopUSec", "--value"])
      .stdout.trim()
      .split("\n")
      .sort(),
    ["10s", "5s"],
  );
}

/** Puts `code` at the top of a release's server and keeps its evidence in step with the new file. */
function breakServer(env, sha, code) {
  const dir = NodePath.join(env.home, "releases", sha);
  const bin = NodePath.join(dir, "dist", "bin.mjs");
  NodeFS.writeFileSync(bin, `${code}\n${NodeFS.readFileSync(bin, "utf8")}`);
  const file = NodePath.join(dir, "gate-evidence.json");
  const evidence = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  // The seal refuses files newer than the gate run, and a busy machine gets here late.
  evidence.startedAt = evidence.finishedAt = new Date(Date.now() + 1000).toISOString();
  evidence.binSha256 = NodeCrypto.createHash("sha256")
    .update(NodeFS.readFileSync(bin))
    .digest("hex");
  NodeFS.writeFileSync(file, JSON.stringify(evidence));
}

/** A helper like adb: it stays in the unit and ignores the stop signal, so systemd has to kill it. */
const stubbornChild = `(await import("node:child_process")).spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });`;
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
  // The process is dead but a helper keeps the unit from starting again.
  const stopping = { restarts: 3, active: "deactivating", sub: "stop-sigterm", result: "signal" };
  NodeAssert.match(crashReason({ restarts: 3 }, stopping), /crashed after the start/);
  NodeAssert.equal(crashReason({ restarts: 3 }, stopping, 1), null);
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

  NodeTest.it(
    "a crash with a child that ignores SIGTERM is rolled back all the same",
    async (t) => {
      const env = await prepared(t, {}, (e) => {
        fastRecovery(e);
        breakServer(e, e.release, `${stubbornChild}\nsetTimeout(() => ${die}, 2000);`);
      });
      const result = await release(env, ["--stable-seconds", "10"]);
      NodeAssert.equal(result.status, "rolled_back", JSON.stringify(result.error));
      NodeAssert.equal(starts(env, env.release), 1);
      NodeAssert.equal(env.serverJson().release, env.rollback);
      // Up to 10 s for the child, then the rollback's own start and smoke test.
      NodeAssert.ok(seconds(result) > 10, "the child did hold the unit");
      NodeAssert.ok(seconds(result) < 40, `took ${seconds(result)} s`);
    },
  );

  NodeTest.it("systemd itself brings a server with such a child back within 20 s", async (t) => {
    const env = await prepared(t, {}, (e) => {
      const once = JSON.stringify(NodePath.join(e.home, "flags", "crash-now"));
      breakServer(
        e,
        e.rollback,
        `import * as Fs from "node:fs";\n${stubbornChild}\nsetInterval(() => { if (Fs.existsSync(${once})) { Fs.rmSync(${once}); ${die}; } }, 200);`,
      );
      fastRecovery(e);
      NodeAssert.equal(sh("systemctl", ["--user", "restart", e.unit]).status, 0);
    });
    const pid = env.serverJson().pid;
    const crashedAt = Date.now();
    env.flag("crash-now");
    while (env.serverJson().pid === pid && Date.now() - crashedAt < 40_000) await sleep(200);
    const took = (Date.now() - crashedAt) / 1000;
    NodeAssert.notEqual(env.serverJson().pid, pid);
    NodeAssert.ok(took > 14 && took < 20, `back after ${took} s`);
  });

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
