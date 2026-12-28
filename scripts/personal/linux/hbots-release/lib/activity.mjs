// The server's own idle report (<state dir>/server-activity.json, written by
// apps/server/src/personal/activity/ServerActivityReport.ts) and when to believe it.
// "Busy" is always believed. "Idle" is believed only from a fresh report of the running server that the
// provider logs do not contradict; anything else falls back to the outside check, which waits longer.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const ACTIVITY_FILE = "server-activity.json";
/** A clock step may put the report a moment ahead; more than this is not our clock. */
const FUTURE_SLACK_MS = 2000;
/** Provider lines that land just after a turn ended still belong to that turn. */
const TRAILING_EVENTS_MS = 10_000;

const untrusted = (why) => ({ state: "untrusted", why });
const timeOf = (value) => (typeof value === "string" ? Date.parse(value) : Number.NaN);

const BUSY_KINDS = new Set(["turn", "background", "subagent", "server"]);
const words = (value, max) => {
  if (typeof value !== "string") return null;
  const flat = value.replace(/[\s\p{Cc}]+/gu, " ").trim();
  return flat === "" ? null : flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
const clock = (value) => {
  const at = timeOf(value);
  if (Number.isNaN(at)) return null;
  const date = new Date(at);
  const two = (n) => String(n).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
};

/**
 * Who keeps the server busy, as { label, text } to print: from servers since 1.68.25, else empty.
 * Text only. Whether the server is busy is `busy` alone, whatever stands here.
 */
export function namesOfBusy(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 5).flatMap((entry) => {
    if (typeof entry !== "object" || entry === null || !BUSY_KINDS.has(entry.kind)) return [];
    const bot = words(entry.bot, 40);
    const title = words(entry.title, 80);
    const id = words(entry.threadId, 80);
    const task = words(entry.task, 80);
    const since = clock(entry.since);
    const who = bot ?? "a chat without a bot";
    const doing = {
      turn: "is in a turn",
      background: "waits for a background task",
      subagent: "has a subagent running",
      server: "has server work due",
    }[entry.kind];
    const chat = [title === null ? null : `"${title}"`, id].filter((part) => part !== null);
    return [
      {
        label: `${who} ${doing}`,
        text:
          `${who} ${doing}${task === null ? "" : ` "${task}"`}${since === null ? "" : ` since ${since}`}` +
          (chat.length === 0 ? "" : ` (chat ${chat.join(" ")})`),
      },
    ];
  });
}

/**
 * Pure. text: the file, or null when it is missing. Returns { state, why?, idleMs?, names? }:
 *   busy       a restart would cut something off; names says what, when the server told
 *   idle       nothing to cut off since idleMs
 *   waiting    a turn waits for a person: judged by the outside check
 *   untrusted  missing, old or wrong: judged by the outside check
 */
export function judgeActivity(text, { serverPid, now, eventsAgeMs, maxAgeMs }) {
  if (text === null) return untrusted("no report");
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    return untrusted("unreadable");
  }
  if (report?.schema !== 1) return untrusted("unknown format");
  if (report.pid !== serverPid) return untrusted(`from pid ${report.pid}, not the server`);
  const age = now - timeOf(report.at);
  if (Number.isNaN(age)) return untrusted("no time");
  if (age > maxAgeMs) return untrusted(`${Math.round(age / 1000)}s old`);
  if (age < -FUTURE_SLACK_MS) return untrusted("time is in the future");
  if (typeof report.busy !== "boolean" || typeof report.waiting !== "boolean")
    return untrusted("incomplete");
  if (report.busy) {
    const names = namesOfBusy(report.busyWith);
    return names.length === 0 ? { state: "busy" } : { state: "busy", names };
  }
  if (report.waiting) return { state: "waiting" };
  const idleSince = timeOf(report.idleSince);
  if (Number.isNaN(idleSince) || idleSince > timeOf(report.at)) return untrusted("incomplete");
  if (now - eventsAgeMs > idleSince + TRAILING_EVENTS_MS)
    return untrusted("says idle but a bot wrote after that");
  return { state: "idle", idleMs: now - idleSince };
}

export function readActivity(cfg, serverPid, eventsAgeMs) {
  if (cfg.ignoreServerReport) return untrusted("ignored by option");
  let text = null;
  try {
    text = NodeFS.readFileSync(NodePath.join(cfg.stateDir, ACTIVITY_FILE), "utf8");
  } catch {}
  return judgeActivity(text, {
    serverPid,
    now: Date.now(),
    eventsAgeMs,
    maxAgeMs: cfg.reportMaxAgeMs,
  });
}

/** How this look is judged: how many quiet looks in a row, how far apart. */
export const pace = (cfg, activity) =>
  activity?.state === "idle"
    ? { mode: "report", looks: cfg.reportLooks, lookMs: cfg.reportLookMs }
    : { mode: "outside", looks: cfg.quietLooks, lookMs: cfg.lookMs };
