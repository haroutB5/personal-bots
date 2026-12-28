// The server's idle report: believed only when it is fresh, from the running server and not contradicted.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { ACTIVITY_FILE, judgeActivity, pace } from "../lib/activity.mjs";
import {
  busyReasons,
  INHIBITOR_ONLY,
  isSleepInhibitor,
  lookBlockers,
  waitingSummary,
} from "../lib/idle.mjs";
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

const since = new Date(2026, 11, 28, 10, 59).toISOString();
const named = {
  kind: "background",
  threadId: "chat-1",
  bot: "Fable",
  title: "hbots release",
  since,
  task: "wait for the release",
};
const NAMED_TEXT =
  'Fable waits for a background task "wait for the release" since 10:59 (chat "hbots release" chat-1)';
const cfg = { cpuBudgetS: 0.3, eventsQuietMs: 90_000, reportQuietMs: 15_000 };
const lookOf = (activity, toolProcs = []) => ({
  toolProcs,
  cpu: 0,
  eventsAgeMs: 200_000,
  eventsName: "events.a.log",
  heavy: { held: false },
  activity,
});
const inhibitor = {
  pid: 7,
  cmd: "sleep 5",
  ageSec: 3,
  orphan: false,
  ignored: false,
  inhibitor: true,
};
const build = { pid: 8, cmd: "node build.mjs", ageSec: 90, orphan: false, ignored: false };

NodeTest.test("the waiting notice names the bot, the chat and what it does", () => {
  const activity = judge({ ...good, busy: true, idleSince: null, busyWith: [named] });
  const look = lookOf(activity, [inhibitor]);
  const reasons = busyReasons(look, cfg);
  NodeAssert.deepEqual(reasons, [`server=busy(${NAMED_TEXT})`]);
  const { short, full } = waitingSummary(lookBlockers(look, reasons), reasons.join(" "));
  NodeAssert.equal(full, NAMED_TEXT);
  NodeAssert.equal(short, "1 blocker, e.g. Fable waits for a background task");
  const kinds = ["turn", "subagent", "server"].map(
    (kind) =>
      judge({ ...good, busy: true, busyWith: [{ ...named, kind, bot: null, task: null }] }).names[0]
        .text,
  );
  NodeAssert.deepEqual(kinds, [
    'a chat without a bot is in a turn since 10:59 (chat "hbots release" chat-1)',
    'a chat without a bot has a subagent running since 10:59 (chat "hbots release" chat-1)',
    'a chat without a bot has server work due since 10:59 (chat "hbots release" chat-1)',
  ]);
});

NodeTest.test("a report of an older server, or with broken names, is judged as before", () => {
  const plain = { state: "busy" };
  NodeAssert.deepEqual(judge({ ...good, busy: true, idleSince: null }), plain);
  for (const busyWith of [null, "Fable", {}, [], [null, 3, "x"], [{ ...named, kind: "other" }]])
    NodeAssert.deepEqual(judge({ ...good, busy: true, idleSince: null, busyWith }), plain);
  // Names never make an idle server busy, and never a busy one idle.
  NodeAssert.deepEqual(judge({ ...good, busyWith: [named] }), { state: "idle", idleMs: 60_000 });
  const look = lookOf(plain, [inhibitor]);
  NodeAssert.deepEqual(busyReasons(look, cfg), ["server=busy(its own report)"]);
  NodeAssert.equal(
    waitingSummary(lookBlockers(look, busyReasons(look, cfg))).full,
    "the server says a bot is working",
  );
  const long = judge({
    ...good,
    busy: true,
    busyWith: Array.from({ length: 9 }, () => ({ ...named, task: "a\nb\u0007".repeat(200) })),
  }).names;
  NodeAssert.equal(long.length, 5);
  NodeAssert.ok(long[0].text.length < 400 && !/[\n\u0007]/.test(long[0].text));
});

NodeTest.test("the sleep inhibitor is not named, but alone it still holds the gate", () => {
  const idle = { state: "idle", idleMs: 60_000 };
  const alone = lookOf(idle, [inhibitor]);
  NodeAssert.deepEqual(busyReasons(alone, cfg), [`awake(${INHIBITOR_ONLY})`]);
  NodeAssert.equal(
    waitingSummary(lookBlockers(alone, busyReasons(alone, cfg))).full,
    INHIBITOR_ONLY,
  );
  const both = lookOf(idle, [inhibitor, build]);
  NodeAssert.match(busyReasons(both, cfg)[0], /^tools=1\(pid=8 /);
  NodeAssert.deepEqual(
    lookBlockers(both, busyReasons(both, cfg)).map((entry) => entry.pid),
    [8],
  );
  NodeAssert.deepEqual(busyReasons(lookOf(idle), cfg), []);
});

NodeTest.test("only the server's own inhibitor counts as one", () => {
  const script = 'echo && while kill -0 "$0" 2>/dev/null; do sleep 5; done';
  const shell = { cmdline: `sh -c ${script} 42` };
  const is = (cmdline, parent) => isSleepInhibitor({ cmdline }, parent, 42);
  NodeAssert.ok(
    is(
      `systemd-inhibit --what=sleep --who=T3 Code --why=Agents are working --mode=block sh -c ${script} 42`,
    ),
  );
  NodeAssert.ok(is(shell.cmdline));
  NodeAssert.ok(is("sleep 5", shell));
  NodeAssert.ok(!is("sleep 5", { cmdline: "bash wait.sh" }));
  NodeAssert.ok(!is("sleep 5", undefined));
  NodeAssert.ok(!is("sleep 6", shell));
  NodeAssert.ok(!is(`sh -c ${script} 43`));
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
