import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const TOOL = path.join(import.meta.dirname, "..", "throwaway-server.mjs");
const ROOT_PREFIX = "hbots-tw-";
let sequence = 0;

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function statOf(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    return { pgrp: Number(fields[2]), ticks: fields[19] };
  } catch {
    return null;
  }
}

function groupPids(pgid) {
  return fs
    .readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .map(Number)
    .filter((pid) => statOf(pid)?.pgrp === pgid);
}

async function eventually(predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return predicate();
}

function firstLine(stream) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    stream.on("data", (chunk) => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end >= 0) resolve(buffer.slice(0, end));
    });
    stream.once("error", reject);
  });
}

async function spawnTree(root) {
  const script = `
const { spawn } = require("node:child_process");
const root = process.argv[1];
const fake = root + "/fake/fakeok/claude";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", fake], { stdio: "ignore" });
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", fake], { stdio: "ignore" });
console.log(JSON.stringify({ leader: process.pid, child: child.pid, grandchild: grandchild.pid }));
setInterval(() => {}, 1000);
`;
  const leader = spawn(process.execPath, ["-e", script, root], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const line = await firstLine(leader.stdout);
  return { leader: leader.pid, ...JSON.parse(line) };
}

function makeName() {
  sequence += 1;
  return `dtcleanup-${process.pid}-${sequence}`;
}

function writeRecord({ name, root, pid }) {
  const stat = statOf(pid);
  fs.writeFileSync(
    path.join(root, "throwaway.json"),
    JSON.stringify({
      tool: "linux-throwaway-v1",
      name,
      root,
      bin: process.execPath,
      pid,
      pgid: stat.pgrp,
      ticks: stat.ticks,
      schedulersOff: false,
      port: 1,
    }),
  );
}

function stop(name) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [TOOL, "stop", name], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.once("error", (error) => resolve({ status: 1, stdout, stderr: String(error) }));
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function killCaptured(pids) {
  for (const pid of pids) {
    if (!alive(pid)) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

test("dev-team stop kills an orphaned group after the leader crashed", async (t) => {
  const name = makeName();
  const root = path.join("/tmp", ROOT_PREFIX + name);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 }); // the tool owns only 0700 roots
  const tree = await spawnTree(root);
  const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", root], {
    stdio: "ignore",
  });
  const captured = [tree.leader, tree.child, tree.grandchild, helper.pid];
  t.after(() => {
    killCaptured(captured);
    fs.rmSync(root, { recursive: true, force: true });
  });

  writeRecord({ name, root, pid: tree.leader });
  process.kill(tree.leader, "SIGKILL");
  assert.ok(await eventually(() => !alive(tree.leader)));
  assert.ok(alive(tree.child) && alive(tree.grandchild));

  const result = await stop(name);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(await eventually(() => captured.slice(0, 3).every((pid) => !alive(pid))));
  assert.ok(alive(helper.pid), "a helper that only names the root survives");
  assert.deepEqual(groupPids(tree.leader), []);
  assert.equal(fs.existsSync(root), false);
});

test("dev-team stop kills a live leader's whole group", async (t) => {
  const name = makeName();
  const root = path.join("/tmp", ROOT_PREFIX + name);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 }); // the tool owns only 0700 roots
  const tree = await spawnTree(root);
  const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", root], {
    stdio: "ignore",
  });
  const captured = [tree.leader, tree.child, tree.grandchild, helper.pid];
  t.after(() => {
    killCaptured(captured);
    fs.rmSync(root, { recursive: true, force: true });
  });

  writeRecord({ name, root, pid: tree.leader });
  const result = await stop(name);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(await eventually(() => captured.slice(0, 3).every((pid) => !alive(pid))));
  assert.ok(alive(helper.pid), "a helper that only names the root survives");
  assert.deepEqual(groupPids(tree.leader), []);
  assert.equal(fs.existsSync(root), false);
});
