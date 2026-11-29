// hbots perf: tables and budgets for the Android 3G journeys (run.sh writes android3g.json).
//
//   node check.mjs --table <android3g.json>                     the journeys' medians (min-max) as a markdown table
//   node check.mjs --compare <before.json> <after.json>         before and after, side by side
//   node check.mjs --budget budget.json <android3g.json>        exit 1 when a median is over its budget
//   node check.mjs --budget budget.json <android3g.json> --ratchet   also lower each budget the run beat
//
// A budget is a ceiling on a journey's median: {"cold.usable_s": {"max": 4.0, "headroom": 0.4}}.
// Times get wide headroom (the emulator and the tunnel are noisy); byte counts get tight headroom
// plus an absolute `slack`. --ratchet lowers a ceiling to p75 x (1 + headroom) + slack, never
// raises one (raising a budget needs Harout's OK and a hand edit with the reason).
import * as NodeFS from "node:fs";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => argv[argv.indexOf(name) + 1];
const files = argv.filter(
  (arg, index) => !arg.startsWith("--") && !argv[index - 1]?.startsWith("--"),
);

/** The numbers the table and the budgets read, in reading order, with their unit. */
export const METRICS = [
  ["cold", "usable_s", "App open, cold: chat list usable", "s"],
  ["cold", "live_s", "App open, cold: live (socket up, no offline line)", "s"],
  ["cold", "synced_s", "App open, cold: link quiet (synced)", "s"],
  ["cold", "down_kb", "App open, cold: downloaded", "KB"],
  ["cold", "update_check_s", "Update check (client-compat) answered", "s"],
  ["warm", "usable_s", "App open, warm: chat list usable", "s"],
  ["warm", "live_s", "App open, warm: live", "s"],
  ["warm", "down_kb", "App open, warm: downloaded", "KB"],
  ["chat_open", "shown_s", "Open the long chat: last message shown", "s"],
  ["chat_open", "synced_s", "Open the long chat: link quiet", "s"],
  ["chat_open", "down_kb", "Open the long chat: downloaded", "KB"],
  ["send", "echo_s", "Send: own message shown", "s"],
  // 1.67.73: as a bubble, or as the header's live line when replies come in one go (the phone's default).
  ["send", "first_words_s", "Send: bot's first words shown (bubble or live line)", "s"],
  ["send", "finished_s", "Send: bot's answer shown", "s"],
  ["long_reply", "done_s", "Long reply (6 KB over 8 s): answer shown", "s"],
  ["long_reply", "down_kb", "Long reply: downloaded", "KB"],
  ["computer", "tabs_s", "Computer tab: Live and Stats tabs shown", "s"],
  ["computer", "stats_live_s", "Stats: status Live", "s"],
  ["computer", "stream_kb_at_live", "Stats: stream bytes until Live", "KB"],
  ["tasks", "shown_s", "Tasks tab: list shown", "s"],
  ["stall", "noticed_s", "Dead link: offline line shown", "s"],
  ["stall", "back_s", "Link back: live again", "s"],
];

const read = (path) => JSON.parse(NodeFS.readFileSync(path, "utf8"));

function values(result, journey, key) {
  return (result.runs ?? [])
    .map((run) => run[journey]?.[key])
    .filter((entry) => typeof entry === "number" && Number.isFinite(entry))
    .sort((a, b) => a - b);
}

function quantile(sorted, q) {
  if (sorted.length === 0) return null;
  const at = (sorted.length - 1) * q;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return sorted[low] + (sorted[high] - sorted[low]) * (at - low);
}

const round = (number) => (number === null ? null : Math.round(number * 100) / 100);

function cell(result, journey, key) {
  const sorted = values(result, journey, key);
  const failed = (result.runs ?? []).filter((run) => run[journey]?.fail).length;
  if (sorted.length === 0) return failed ? `FAIL x${failed}` : "-";
  const p50 = round(quantile(sorted, 0.5));
  const spread = sorted.length > 1 ? ` (${sorted[0]}-${sorted.at(-1)})` : "";
  return `${p50}${spread}${failed ? ` FAIL x${failed}` : ""}`;
}

function table(result) {
  const lines = [`| Journey | p50 (min-max), n=${result.runs?.length ?? 0} |`, "| --- | --- |"];
  for (const [journey, key, label, unit] of METRICS)
    lines.push(`| ${label} | ${cell(result, journey, key)} ${unit} |`);
  return lines.join("\n");
}

function compare(before, after) {
  const lines = ["| Journey | Before p50 | After p50 | Change |", "| --- | --- | --- | --- |"];
  for (const [journey, key, label, unit] of METRICS) {
    const a = quantile(values(before, journey, key), 0.5);
    const b = quantile(values(after, journey, key), 0.5);
    const change = a !== null && b !== null && a > 0 ? `${Math.round(((b - a) / a) * 100)}%` : "-";
    lines.push(
      `| ${label} | ${cell(before, journey, key)} ${unit} | ${cell(after, journey, key)} ${unit} | ${change} |`,
    );
  }
  return lines.join("\n");
}

function budget(path, result, ratchet) {
  const file = read(path);
  const over = [];
  const lowered = [];
  for (const [name, entry] of Object.entries(file.budgets)) {
    const [journey, key] = name.split(".");
    const sorted = values(result, journey, key);
    const failed = (result.runs ?? []).filter((run) => run[journey]?.fail).length;
    if (failed) {
      over.push(`${name}: ${failed} run(s) failed`);
      continue;
    }
    if (sorted.length === 0) {
      over.push(`${name}: no reading`);
      continue;
    }
    const p50 = quantile(sorted, 0.5);
    if (p50 > entry.max) over.push(`${name}: p50 ${round(p50)} over the budget ${entry.max}`);
    const next = round(
      quantile(sorted, 0.75) * (1 + (entry.headroom ?? file.headroom ?? 0.4)) + (entry.slack ?? 0),
    );
    if (ratchet && next < entry.max) {
      lowered.push(`${name}: ${entry.max} -> ${next}`);
      entry.max = next;
    }
  }
  if (ratchet && lowered.length) NodeFS.writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
  for (const line of lowered) console.log(`lowered ${line}`);
  for (const line of over) console.log(`OVER ${line}`);
  console.log(
    over.length
      ? `android3g budget: ${over.length} over`
      : `android3g budget: all ${Object.keys(file.budgets).length} within`,
  );
  return over.length ? 1 : 0;
}

if (flag("--table")) {
  console.log(table(read(value("--table"))));
} else if (flag("--compare")) {
  console.log(compare(read(value("--compare")), read(files.at(-1))));
} else if (flag("--budget")) {
  process.exitCode = budget(value("--budget"), read(files.at(-1)), flag("--ratchet"));
} else {
  console.error(
    "usage: check.mjs --table R | --compare BEFORE AFTER | --budget budget.json R [--ratchet]",
  );
  process.exitCode = 2;
}
