// e2e-smoke.mjs cleans up after itself even when it is stopped. Before 1.67.71 a stopped gate
// run left an e2e throwaway server serving for nine hours: the suite had no signal handler, so
// its `throwaway.mjs stop` never ran, and its leftover check looked for `hbots-tw-<name>`, a
// folder that never exists (roots are `hbots-tw-<name>-<8 hex>`). The suite runs here from a
// copy beside a fake throwaway.mjs and a fake runner, so no release or browser is needed.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

const HERE = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const SMOKE = NodePath.join(HERE, "..", "e2e-smoke.mjs");

// start makes a root and prints the JSON line the suite reads; stop deletes it (unless told to
// keep it) after FAKE_TW_STOP_MS, so a second signal can land while the stop runs.
const FAKE_THROWAWAY = `import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
export function foundRootFor(name) {
  const hit = fs.readdirSync(os.tmpdir()).find((entry) => entry.startsWith("hbots-tw-" + name + "-"));
  return hit ? path.join(os.tmpdir(), hit) : null;
}
if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const [command, , name] = process.argv.slice(2);
  fs.appendFileSync(process.env.FAKE_TW_LOG, command + " " + name + "\\n");
  const root = path.join(os.tmpdir(), "hbots-tw-" + name + "-0123abcd");
  if (command === "start") {
    fs.mkdirSync(root, { mode: 0o700 });
    fs.writeFileSync(path.join(root, "throwaway.json"), JSON.stringify({ name, root, bin: "fake" }));
    console.log(JSON.stringify({ url: "http://127.0.0.1:9", root, pairing: "fake" }));
  }
  if (command === "stop") {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_TW_STOP_MS ?? 0));
    if (process.env.FAKE_TW_KEEP_ROOT !== "1") fs.rmSync(root, { recursive: true, force: true });
    console.log("Stopped '" + name + "': fake server.");
  }
}
`;

// Waits to be stopped, or (FAKE_RUNNER_PASS=1) writes a passing result and exits.
const FAKE_RUNNER = `import fs from "node:fs";
import path from "node:path";
const out = process.argv[process.argv.indexOf("--out") + 1];
fs.writeFileSync(process.env.FAKE_RUNNER_UP, String(process.pid));
if (process.env.FAKE_RUNNER_PASS === "1") {
  fs.writeFileSync(path.join(out, "result.json"), JSON.stringify({ ok: true, passed: 1, failed: 0, results: [{ id: "fake", ok: true, ms: 1 }] }));
} else {
  setInterval(() => {}, 1000);
}
`;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function fixture(extraEnv) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hbots-e2e-stop-"));
  NodeFS.mkdirSync(NodePath.join(root, "node"));
  NodeFS.mkdirSync(NodePath.join(root, "e2e"));
  NodeFS.mkdirSync(NodePath.join(root, "tmp"));
  NodeFS.copyFileSync(SMOKE, NodePath.join(root, "node", "e2e-smoke.mjs"));
  NodeFS.copyFileSync(
    NodePath.join(HERE, "..", "e2e-lanes.mjs"),
    NodePath.join(root, "node", "e2e-lanes.mjs"),
  );
  NodeFS.writeFileSync(NodePath.join(root, "node", "throwaway.mjs"), FAKE_THROWAWAY);
  NodeFS.writeFileSync(NodePath.join(root, "e2e", "run.mjs"), FAKE_RUNNER);
  const log = NodePath.join(root, "throwaway.log");
  const up = NodePath.join(root, "runner.pid");
  const name = `stop-${process.pid}`;
  const out = [];
  const child = NodeChildProcess.spawn(
    process.execPath,
    [NodePath.join(root, "node", "e2e-smoke.mjs"), "--release", "fake", "--name", name, "--json"],
    {
      // Its own group, as the gate collector starts it.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        TMPDIR: NodePath.join(root, "tmp"),
        FAKE_TW_LOG: log,
        FAKE_RUNNER_UP: up,
        ...extraEnv,
      },
    },
  );
  child.stdout.on("data", (data) => out.push(String(data)));
  child.stderr.on("data", (data) => out.push(String(data)));
  const exited = new Promise((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  const runnerPid = () => (NodeFS.existsSync(up) ? Number(NodeFS.readFileSync(up, "utf8")) : 0);
  const cleanup = () => {
    for (const pid of [runnerPid(), child.exitCode === null ? child.pid : 0]) {
      if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
    }
    NodeFS.rmSync(root, { recursive: true, force: true });
  };
  return { root, name, log, up, out, child, exited, runnerPid, cleanup };
}

async function until(check, what, out) {
  const end = Date.now() + 20_000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`no ${what}: ${out.join("").slice(-1500)}`);
    await pause(50);
  }
}

NodeTest.test(
  "a stopped e2e smoke stops its throwaway server and runner, even on a second signal",
  async () => {
    const f = fixture({ FAKE_TW_STOP_MS: "800" });
    try {
      await until(() => f.runnerPid() > 0, "runner", f.out);
      const runner = f.runnerPid();
      f.child.kill("SIGTERM");
      // The second one lands while the throwaway stop runs.
      await until(
        () => NodeFS.readFileSync(f.log, "utf8").includes(`stop ${f.name}`),
        "stop",
        f.out,
      );
      f.child.kill("SIGTERM");
      const end = await Promise.race([f.exited, pause(20_000).then(() => null)]);
      const text = f.out.join("");
      NodeAssert.ok(end, `the suite ended: ${text}`);
      NodeAssert.deepEqual(end, { code: 143, signal: null }, text);
      NodeAssert.match(
        text,
        new RegExp(`^e2e smoke stopped by SIGTERM; Stopped '${f.name}': fake server\\.$`, "m"),
      );
      NodeAssert.deepEqual(NodeFS.readFileSync(f.log, "utf8").trim().split("\n"), [
        `start ${f.name}`,
        `stop ${f.name}`,
      ]);
      NodeAssert.deepEqual(
        NodeFS.readdirSync(NodePath.join(f.root, "tmp")).filter((e) => e.startsWith("hbots-tw-")),
        [],
      );
      let gone = false;
      for (let i = 0; i < 40 && !gone; i += 1) {
        gone = !alive(runner);
        if (!gone) await pause(50);
      }
      NodeAssert.ok(gone, "the runner is gone");
    } finally {
      f.cleanup();
    }
  },
);

NodeTest.test("a root the throwaway stop left behind is reported as a leftover", async () => {
  const f = fixture({ FAKE_RUNNER_PASS: "1", FAKE_TW_KEEP_ROOT: "1" });
  try {
    const end = await Promise.race([f.exited, pause(20_000).then(() => null)]);
    const text = f.out.join("");
    NodeAssert.ok(end, `the suite ended: ${text}`);
    NodeAssert.equal(end.code, 3, text);
    const root = NodePath.join(f.root, "tmp", `hbots-tw-${f.name}-0123abcd`);
    NodeAssert.match(
      text,
      new RegExp(
        `^e2e LEFTOVERS: root ${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} still exists$`,
        "m",
      ),
    );
    const json = JSON.parse(
      text
        .trim()
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .pop(),
    );
    NodeAssert.deepEqual(json.leftovers, [`root ${root} still exists`]);
  } finally {
    f.cleanup();
  }
});
