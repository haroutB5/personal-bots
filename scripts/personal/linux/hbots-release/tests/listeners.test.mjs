// "Expected one loopback listener" must mean the server's own address. A stranger on the same port number at
// [::1] (the Android emulator takes random ones) once made a good release roll back.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";
import * as NodeTest from "node:test";
import { distinctListeners, listenerPids, loopbackListeners } from "../lib/proc.mjs";

const line = (local, peer, pids) =>
  `LISTEN 0 511 ${local} ${peer} users:(${pids.map((pid) => `("node",pid=${pid},fd=20)`).join(",")})`;

const proc = (pid, ppid) => [pid, { pid, ppid, startTicks: 1, cpu: 0, cmdline: `p${pid}` }];

NodeTest.test("a stranger on the same port at [::1] is not a second server", async (t) => {
  const server = NodeNet.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const stranger = NodeChildProcess.spawn(
    process.execPath,
    ["-e", `require("net").createServer().listen(${port}, "::1", () => console.log("up"))`],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(() => stranger.kill("SIGKILL"));
  await new Promise((resolve, reject) => {
    stranger.stdout.once("data", resolve);
    stranger.once("exit", (code) => reject(new Error(`the stranger exited with ${code}`)));
  });
  NodeAssert.deepEqual(listenerPids(port), [process.pid]);
});

NodeTest.test("every address that serves 127.0.0.1 counts, others do not", () => {
  const out = [
    line("127.0.0.1:3773", "0.0.0.0:*", [1]),
    line("0.0.0.0:3773", "0.0.0.0:*", [2]),
    line("*:3773", "*:*", [3]),
    line("[::ffff:127.0.0.1]:3773", "*:*", [4]),
    line("[::1]:3773", "[::]:*", [5]),
    line("[::]:3773", "[::]:*", [6]),
    line("192.168.0.97:3773", "0.0.0.0:*", [7]),
  ].join("\n");
  NodeAssert.deepEqual(loopbackListeners(out), [1, 2, 3, 4]);
  NodeAssert.deepEqual(loopbackListeners(""), []);
});

NodeTest.test("a child holding its parent's socket is the same server, a stranger is not", () => {
  const snap = new Map([proc(10, 1), proc(11, 10), proc(20, 1)]);
  NodeAssert.deepEqual(distinctListeners([10, 11], snap), [10]);
  NodeAssert.deepEqual(distinctListeners([10, 99], snap), [10], "a fork that is already gone");
  NodeAssert.deepEqual(distinctListeners([10, 20], snap), [10, 20]);
  NodeAssert.deepEqual(distinctListeners([], snap), []);
});
