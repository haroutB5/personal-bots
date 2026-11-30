// The live tool check (1.67.74): every kind of bot lists its MCP tools on a throwaway server and
// calls the harmless read-only ones (the fake CLI's MCPPROBE), and the lists are checked against
// what the bots are told to use. Only a throwaway server: never the live one.
//
//   node scripts/personal/e2e/toolCheck.mjs --origin <url> --pair <pairing link> \
//     --pid-dir <throwaway root>/fake-pids --bin <release>/apps/server/dist/bin.mjs --out <dir> \
//     [--desktop]
//
// --desktop also has the lead call computer_screenshot, computer_cursor_position and
// computer_release. Those act on the real desktop of the machine running the throwaway server
// (a screenshot of whatever is on screen), so the step is off unless asked for.
//
// Kinds: lead (Assistant's chat), member (Researcher's chat), task (a Developer task the
// Researcher delegates), routine (an event routine fired by its webhook), group (a group chat with
// the Developer and the Researcher). Writes tool-check.json and tool-check.md to --out; exit 1
// when a check fails.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { launchBrave } from "./browser.mjs";
import {
  composer,
  loadPlaywright,
  newChatOnBotScreen,
  openPhone,
  pairContext,
  send,
  transcript,
} from "./lib.mjs";

const { values: flags } = NodeUtil.parseArgs({
  options: {
    origin: { type: "string" },
    pair: { type: "string" },
    "pid-dir": { type: "string" },
    bin: { type: "string" },
    out: { type: "string" },
    desktop: { type: "boolean", default: false },
  },
});
for (const name of ["origin", "pair", "pid-dir", "out"]) {
  if (!flags[name]) throw new Error(`--${name} is required`);
}
const origin = flags.origin.replace(/\/$/, "");
const pidDir = flags["pid-dir"];
const out = flags.out;
NodeFS.mkdirSync(out, { recursive: true });
const desktop = flags.desktop === true;
if (desktop) {
  console.warn(
    "WARNING: --desktop: the lead bot takes a real screenshot of this machine's desktop and reads its cursor. Close anything private on screen.",
  );
}

const DESKTOP = [
  "computer_screenshot",
  "computer_zoom",
  "computer_click",
  "computer_mouse_down",
  "computer_mouse_up",
  "computer_move",
  "computer_drag",
  "computer_scroll",
  "computer_type",
  "computer_key",
  "computer_hold_key",
  "computer_cursor_position",
  "computer_release",
];
// Desktop T3 tools a bot is never shown (McpToolExposure PERSONAL_BOT_HIDDEN_DESKTOP_TOOLS and the
// pull-request toolkit); a bot listing one of these is the bug class this release fixes.
const NEVER = [
  /^t3_(?!background_wait$)/,
  /^orchestrator_capabilities$/,
  /^task_(status|cancel)$/,
  /^(create_threads|schedule_task|list_scheduled_tasks|delete_scheduled_task|run_scheduled_task_now)$/,
  /pull_request/,
];
const NOT_A_TOOL = /No such tool|Unknown tool|not found: tool/i;

// Chat and group names must be new on the server, so a rerun gets its own.
const run = Date.now().toString(36).slice(-5);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lines = [];
const note = (line) => {
  const stamped = `${new Date().toISOString()} ${line}`;
  console.log(stamped);
  lines.push(stamped);
};
const reportFile = (label) => NodePath.join(pidDir, `probe-${label}.json`);
// A report from an earlier run on the same server would pass for this one.
for (const label of ["lead", "member", "group", "task", "routine"]) {
  NodeFS.rmSync(reportFile(label), { force: true });
}
async function waitForReport(label, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (NodeFS.existsSync(reportFile(label))) {
      return JSON.parse(NodeFS.readFileSync(reportFile(label), "utf8"));
    }
    await sleep(1000);
  }
  return null;
}
async function say(page, text, waitFor, timeoutMs = 60_000) {
  await send(page, text);
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const seen = await transcript(page)
      .innerText()
      .catch(() => "");
    if (waitFor.test(seen)) return seen;
    await sleep(1000);
  }
  return transcript(page)
    .innerText()
    .catch(() => "");
}

function check(kind, report) {
  const problems = [];
  if (report === null) return ["no probe report (the bot never ran MCPPROBE)"];
  const names = report.listed.map((tool) => tool.name);
  const listed = new Set(names);
  for (const name of DESKTOP) if (!listed.has(name)) problems.push(`does not list ${name}`);
  if (!listed.has("t3_background_wait")) problems.push("does not list t3_background_wait");
  for (const name of names) {
    if (NEVER.some((pattern) => pattern.test(name)))
      problems.push(`lists hidden desktop tool ${name}`);
  }
  const required = (name) => report.listed.find((tool) => tool.name === name)?.required ?? [];
  if (!required("delegate_task").includes("targetBot")) {
    problems.push("delegate_task is not the bots version (no targetBot)");
  }
  if (!required("request_secret").includes("name")) {
    problems.push("request_secret is not the bots version (no name)");
  }
  // The routine is the Assistant's, so it runs with the lead's tools.
  if ((kind === "lead" || kind === "routine") !== listed.has("update_project")) {
    problems.push(
      `update_project ${listed.has("update_project") ? "listed" : "missing"} for ${kind}`,
    );
  }
  if ((kind === "group") !== listed.has("call_vote")) {
    problems.push(`call_vote ${listed.has("call_vote") ? "listed" : "missing"} for ${kind}`);
  }
  for (const call of report.calls) {
    if (NOT_A_TOOL.test(call.text)) problems.push(`${call.name}: ${call.text}`);
  }
  return problems;
}

const playwright = loadPlaywright(flags.bin);
const browser = await launchBrave(playwright);
const reports = {};
try {
  const state = await pairContext(browser, origin, flags.pair);
  const { page } = await openPhone(browser, origin, state);
  page.setDefaultTimeout(30_000);

  note("lead: Assistant's chat");
  await newChatOnBotScreen(page, origin, "Assistant", `Tool check lead ${run}`);
  // With --desktop only, the lead looks at the real desktop (screenshot, cursor position, then
  // computer_release). Every kind still lists the computer_* tools either way.
  note(desktop ? "lead: desktop step on (--desktop)" : "lead: desktop step skipped (no --desktop)");
  await say(page, `MCPPROBE lead${desktop ? " +desktop" : ""}`, /MCPPROBE lead (listed|failed)/);
  reports.lead = await waitForReport("lead", 10_000);

  note("routine: an event routine from the Assistant, fired by its webhook");
  const routineText = await say(
    page,
    `MCPTOOL create_routine ${JSON.stringify({
      title: `Tool check routine ${run}`,
      prompt: "MCPPROBE routine",
      frequency: "event",
      eventLabel: "tool check",
    })}`,
    /MCPTOOL create_routine (ok|refused)/,
  );
  // The hook URL is a credential: it lives in <root>/personal/routine-hooks/<file>, never in chat.
  const hookEnv = /"hookEnvPath":"(routine-[a-z0-9]+\.env)"/.exec(routineText)?.[1];
  const hookFile =
    hookEnv && NodePath.join(NodePath.dirname(pidDir), "personal", "routine-hooks", hookEnv);
  const hookUrl =
    hookFile && NodeFS.existsSync(hookFile)
      ? /^HBOTS_HOOK_URL=(.+)$/m.exec(NodeFS.readFileSync(hookFile, "utf8"))?.[1]?.trim()
      : undefined;
  if (hookUrl) {
    const response = await fetch(hookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ check: "tool" }),
    });
    note(`routine: webhook answered ${response.status}`);
    reports.routine = await waitForReport("routine", 120_000);
  } else {
    note(`routine: no hook env file in the create_routine answer: ${routineText.slice(-600)}`);
    reports.routine = null;
  }

  note("member: Researcher's chat");
  await newChatOnBotScreen(page, origin, "Researcher", `Tool check member ${run}`);
  await say(page, "MCPPROBE member", /MCPPROBE member (listed|failed)/);
  reports.member = await waitForReport("member", 10_000);

  note("task: the Researcher delegates MCPPROBE task to the Developer");
  await say(
    page,
    `MCPTOOL delegate_task ${JSON.stringify({
      targetBot: "Developer",
      objective: "MCPPROBE task",
      title: `Tool check task ${run}`,
    })}`,
    /MCPTOOL delegate_task (ok|refused)/,
  );
  reports.task = await waitForReport("task", 120_000);

  note("group: a group chat with the Developer and the Researcher");
  await page.goto(`${origin}/bots/groups/new`, { waitUntil: "load" });
  await page.getByPlaceholder("e.g. Launch crew").fill(`Tool check group ${run}`);
  for (const bot of ["Developer", "Researcher"]) {
    await page.locator("label").filter({ hasText: bot }).locator('input[type="checkbox"]').check();
  }
  await page.getByRole("button", { name: "Create group" }).tap();
  await page.waitForURL(/\/bots\/groups\/(?!new)/, { timeout: 30_000 });
  await composer(page).waitFor({ state: "visible" });
  await say(page, "MCPPROBE group", /MCPPROBE group (listed|failed)/, 120_000);
  reports.group = await waitForReport("group", 30_000);
  await page.screenshot({ path: NodePath.join(out, "group-chat.png") });
} finally {
  await browser.close();
}

const results = Object.fromEntries(
  ["lead", "member", "group", "task", "routine"].map((kind) => [
    kind,
    { report: reports[kind] ?? null, problems: check(kind, reports[kind] ?? null) },
  ]),
);
NodeFS.writeFileSync(NodePath.join(out, "tool-check.json"), JSON.stringify(results, null, 2));
const md = [
  "# Live tool check",
  "",
  `Throwaway server ${origin}, ${new Date().toISOString()}. Each bot kind listed its MCP tools and called the harmless read-only ones (fake CLI MCPPROBE). Desktop step: ${desktop ? "on (--desktop): the lead called computer_screenshot, computer_cursor_position and computer_release on the real desktop" : "skipped (no --desktop): no computer_* tool was called"}.`,
  "",
  "| Kind | Listed | Called | Refused | Problems |",
  "| --- | --- | --- | --- | --- |",
  ...Object.entries(results).map(([kind, { report, problems }]) =>
    report === null
      ? `| ${kind} | - | - | - | ${problems.join("; ")} |`
      : `| ${kind} | ${report.listed.length} | ${report.calls.length} | ${report.calls.filter((call) => call.outcome === "refused").length} | ${problems.length === 0 ? "none" : problems.join("; ")} |`,
  ),
  "",
  ...Object.entries(results).flatMap(([kind, { report }]) =>
    report === null
      ? []
      : [
          `## ${kind}`,
          "",
          `Listed: ${report.listed.map((tool) => tool.name).join(", ")}`,
          "",
          ...report.calls.map(
            (call) =>
              `- \`${call.name}\` ${call.outcome}${call.images ? ` (${call.images} image)` : ""}: ${call.text}`,
          ),
          "",
        ],
  ),
  "## Driver log",
  "",
  ...lines.map((line) => `    ${line}`),
  "",
].join("\n");
NodeFS.writeFileSync(NodePath.join(out, "tool-check.md"), md);
const failed = Object.values(results).some(({ problems }) => problems.length > 0);
console.log(failed ? "TOOL CHECK FAILED" : "TOOL CHECK PASSED");
process.exit(failed ? 1 : 0);
