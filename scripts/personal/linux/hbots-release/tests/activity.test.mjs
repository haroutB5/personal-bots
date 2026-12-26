// The server's idle report: believed only when it is fresh, from the running server and not contradicted.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { ACTIVITY_FILE, judgeActivity, pace } from "../lib/activity.mjs";
import { busyReasons } from "../lib/idle.mjs";
import { sleep } from "./env.mjs";
import { finished, prepared } from "./prepare.mjs";

const now = Date.parse("2026-12-26T12:00:00.000Z");
const iso = (agoS) => new Date(now - agoS * 1000).toISOString();
const good = { schema: 1, pid: 42, at: iso(3), busy: false, waiting: false, idleSince: iso(60) };
const judge = (report, eventsAgeMs = 60_000) =>
  judgeActivity(typeof report === "string" || report === null ? report : JSON.stringify(report), {
    serverPid: 42,
    now,
    eventsAgeMs,
    maxAgeMs: 25_000,
  });

NodeTest.test("only a fresh, whole report of the running server counts as idle", () => {
  NodeAssert.deepEqual(judge(good), { state: "idle", idleMs: 60_000 });
  NodeAssert.equal(judge({ ...good, busy: true, idleSince: null }).state, "busy");
  NodeAssert.equal(judge({ ...good, waiting: true, idleSince: null }).state, "waiting");
  for (const [name, report, why] of [
    ["missing", null, /no report/],
    ["cut off", JSON.stringify(good).slice(0, 30), /unreadable/],
    ["not an object", "null", /unknown format/],
    ["old", { ...good, at: iso(26) }, /26s old/],
    ["from another process", { ...good, pid: 41 }, /pid 41/],
    ["from the future", { ...good, at: iso(-10) }, /future/],
    ["without a time", { ...good, at: undefined }, /no time/],
    ["of a later format", { ...good, schema: 2 }, /unknown format/],
    ["without busy", { ...good, busy: undefined }, /incomplete/],
    ["with busy as text", { ...good, busy: "false" }, /incomplete/],
    ["idle without since when", { ...good, idleSince: null }, /incomplete/],
    ["idle since after it looked", { ...good, idleSince: iso(1) }, /incomplete/],
  ]) {
    const verdict = judge(report);
    NodeAssert.equal(verdict.state, "untrusted", name);
    NodeAssert.match(verdict.why, why, name);
  }
});

NodeTest.test("a wrong idle report loses against newer provider lines", () => {
  // Lines right after the turn ended are its own tail.
  NodeAssert.equal(judge(good, 51_000).state, "idle");
  NodeAssert.match(judge(good, 20_000).why, /a bot wrote after that/);
});

NodeTest.test("a report changes only the event guess, never the other checks", () => {
  const cfg = { cpuBudgetS: 0.3, eventsQuietMs: 90_000, reportQuietMs: 15_000 };
  const look = (activity, extra = {}) => ({
    toolProcs: [],
    cpu: 0,
    eventsAgeMs: 30_000,
    eventsName: "events.a.log",
    heavy: { held: false },
    activity,
    ...extra,
  });
  const idle = { state: "idle", idleMs: 31_000 };
  NodeAssert.deepEqual(busyReasons(look(idle), cfg), []);
  NodeAssert.match(busyReasons(look({ state: "idle", idleMs: 4000 }), cfg)[0], /only 4s/);
  for (const activity of [{ state: "waiting" }, { state: "untrusted", why: "x" }, undefined])
    NodeAssert.match(busyReasons(look(activity), cfg)[0], /^events=30s/);
  // Busy holds on its own, however quiet the outside looks.
  NodeAssert.match(
    busyReasons(look({ state: "busy" }, { eventsAgeMs: 9e9 }), cfg)[0],
    /^server=busy/,
  );
  const tool = { pid: 5, cmd: "make", ageSec: 9, orphan: false, ignored: false };
  NodeAssert.match(busyReasons(look(idle, { toolProcs: [tool] }), cfg)[0], /^tools=1/);
  NodeAssert.match(busyReasons(look(idle, { cpu: 1 }), cfg)[0], /^cpu=/);
  NodeAssert.match(busyReasons(look(idle, { heavy: { held: true } }), cfg)[0], /^heavy-lock/);
});

NodeTest.test("only an idle report shortens the wait", () => {
  const cfg = { quietLooks: 4, lookMs: 15_000, reportLooks: 2, reportLookMs: 5000 };
  NodeAssert.deepEqual(pace(cfg, { state: "idle" }), { mode: "report", looks: 2, lookMs: 5000 });
  for (const state of ["busy", "waiting", "untrusted"])
    NodeAssert.deepEqual(pace(cfg, { state }), { mode: "outside", looks: 4, lookMs: 15_000 });
});

NodeTest.test(
  "a busy report holds the restart, an old one falls back, an idle one lets it go",
  async (t) => {
    const env = await prepared(t, {
      constants: {
        REPORT_LOOK_MS: 500,
        REPORT_QUIET_MS: 1000,
        REPORT_MAX_AGE_MS: 3000,
        QUIET_LOOKS: 8,
      },
    });
    t.after(() => env.stop());
    const pid = env.serverJson().pid;
    const file = NodePath.join(env.home, "dev", "userdata", ACTIVITY_FILE);
    let busy = true;
    const idleSince = {};
    const beat = () => {
      if (busy === null) return;
      if (!busy) idleSince.at ??= new Date().toISOString();
      const report = {
        schema: 1,
        pid,
        at: new Date().toISOString(),
        busy,
        waiting: false,
        idleSince: busy ? null : idleSince.at,
      };
      NodeFS.writeFileSync(`${file}.tmp`, JSON.stringify(report));
      NodeFS.renameSync(`${file}.tmp`, file);
    };
    beat();
    const timer = setInterval(beat, 300);
    t.after(() => clearInterval(timer));

    const launched = env.launch(null);
    NodeAssert.equal(launched.status, 0, launched.stdout + launched.stderr);
    await sleep(8000);
    NodeAssert.equal(env.serverJson().pid, pid, "still the old server");
    const held = env.result();
    NodeAssert.equal(held.status, "waiting_for_idle");
    NodeAssert.match(held.idleLooks.at(-1).busyReason, /server=busy/);

    busy = null; // the report stops: it gets old and the outside check takes over
    await sleep(4500);
    const old = env.result().idleLooks.at(-1);
    NodeAssert.match(old.serverReport, /old/);
    NodeAssert.equal(old.needed, 8);
    NodeAssert.equal(env.serverJson().pid, pid, "a missing report never shortens the wait");

    busy = false;
    const done = await finished(env);
    NodeAssert.equal(done.status, "live_verified", done.error);
    const last = done.idleLooks.at(-1);
    NodeAssert.equal(last.serverReport, "idle");
    NodeAssert.equal(last.needed, 2);
  },
);
