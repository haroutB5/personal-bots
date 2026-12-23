// A single unanswered probe of our own T3 Connect address right after a restart logs one ERROR and recovers
// seconds later (nightly restart, 23 Dec 2026). That must not fail the startup log check; anything else still must.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { checksB } from "../lib/verify.mjs";

const start = (profiler = "detect") => [
  "[03:01:45.100] INFO (#90): stall recorder on",
  `  profiler: '${profiler}'`,
  "[03:01:45.101] INFO (#91): claude sdk warning filter installed",
];
const UP =
  "[03:02:20.156] INFO (#845): T3 Connect is reachable from other devices. Tunnel connected · 4 connections · QUIC";
const DOWN = [
  "[03:02:02.901] ERROR (#845): ",
  "✕ T3 Connect is NOT reachable from other devices",
  "  The T3 Connect address did not answer from this machine.",
  "  cause: timeout",
];
const check = (lines) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tunnel-blip-"));
  try {
    const serverLog = NodePath.join(dir, "server.log");
    NodeFS.writeFileSync(serverLog, `${lines.join("\n")}\n`);
    const a = { "migration-before": "254", "migration-after": "254" };
    const result = {};
    const notes = [];
    checksB({}, a, { serverLog, logByte: 0 }, result, (n) => notes.push(n));
    return { result, notes };
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
};

NodeTest.test("a tunnel error that recovers passes and is noted", () => {
  const { result, notes } = check([...start(), UP, ...DOWN, UP]);
  NodeAssert.equal(result.logErrors, 0);
  NodeAssert.equal(result.recoveredTunnelErrors, 1);
  NodeAssert.ok(notes.some((n) => /briefly unreachable 1 time/.test(n)));
});
NodeTest.test("a tunnel error with no recovery fails", () => {
  NodeAssert.throws(() => check([...start(), UP, ...DOWN]), /1 error lines/);
});
NodeTest.test("a second tunnel error after the recovery fails", () => {
  NodeAssert.throws(() => check([...start(), ...DOWN, UP, ...DOWN]), /1 error lines/);
});
NodeTest.test("another error next to a recovered tunnel error fails", () => {
  const other = "[03:02:03.000] ERROR (#12): something else broke";
  NodeAssert.throws(() => check([...start(), ...DOWN, other, UP]), /something else broke/);
});
NodeTest.test("an unrelated error with an empty first line fails even when the tunnel is up", () => {
  const other = ["[03:02:03.000] ERROR (#12): ", "Database is broken"];
  NodeAssert.throws(() => check([...start(), ...other, UP]), /1 error lines/);
});
NodeTest.test("the stall profiler may be continuous or detect, never off", () => {
  check(start("continuous"));
  check(start("detect"));
  NodeAssert.throws(() => check(start("off")), /profiler startup marker absent/);
});
