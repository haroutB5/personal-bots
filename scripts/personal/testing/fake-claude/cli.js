#!/usr/bin/env node
// Fake Claude Code CLI for throwaway hbots servers (QA's 1.65.0 fakes, shared by the whole team).
// Never touches a real account. Started by scripts/personal/throwaway-server.ps1, which copies this
// file into <root>/fake/fakeok and <root>/fake/fakelimit (the folder name picks the persona):
//   fakeok    answers every prompt; its usage reading is "Session 10%" (100% when <pidDir>/usage-full exists).
//   fakelimit the "home provider that hits its limit": while <pidDir>/limit-until holds a future epoch
//             in ms it answers every prompt with a rejected 5-hour window (the usage-limit shape),
//             and its get_usage reports that window at 100% until it ends (a cached pre-hit answer
//             still says 10%, which is how a stale read is told from a real reset, 1.66.105).
// Prompt triggers (both personas):
//   QUIET  says one line, then sends NOTHING for QUIET_SECONDS (default 150), then answers.
//   ASKQ   asks the owner a question (AskUserQuestion) and waits for the answer.
//   BADCHOICES, CHOICESBUSY, CHOICES, CHOICES6, CHOICES7  replies that end with a choices block.
//   LONGMSG  a long multi-paragraph reply.   SLOW<n>  works for n seconds, then answers.
//   PERFDOC<k>  one long markdown report (tables, lists, code) at once; PERFLIVE<n>  a busy live turn
//     of about n seconds: wrapping Bash steps and streamed markdown sections (the chat perf probe, 1.67.75).
//   LATEQ<n>  stays silent for n seconds, then asks a choices question (a question that lands after the owner left).
//   A message that arrives while a SLOW job runs is folded into it ("Folded in: ...", no result
//   of its own) like the real CLI's steer, and every prompt reports command_lifecycle frames
//   (started/completed) - the delivery signal the server's steer-row fix reads. Every assistant
//   text is streamed first (message_start, content_block_*), as the real CLI sends it.
//   TABLEMSG  a markdown table wider than a 390 px phone.   TABLEFIT  a table that fits the screen.
//   WIDECODE  an unwrapped code block wider than a phone (the sideways-scroll checks drag them).
//   FILELINKS  a list of file links in every shape a bot writes: home-relative, absolute, ~/, a mapped
//     Windows path, pdf, png, json, an unknown type and files that hold secrets (1.66.97).
//   GFMDEMO  one reply in every GitHub-flavoured shape the chat draws (1.67.82 markdown screenshot).
//   VIDEOLINK <path>  links the video at <path> (no spaces) as a bot would, for the phone's player (1.67.95).
//   MDFIX  markdown the upstream-pick fixes cover: a wide ordered-list marker, model ids in inline code,
//     a bare <A> placeholder, and a link and image whose destination is a Windows path.
//   DELEGATE:<botId>  calls the delegate_task MCP tool (not on a [Task continuation] turn, which quotes
//     the request).   TASKDONE  answers a delegated task.
//   MCPTOOL <name> <one-line json>  calls any MCP tool the bot has (update_bot, create_bot, ...) and
//     answers "MCPTOOL <name> ok|refused: <the tool's result>", so a test reads the outcome in the chat
//     (refused = the tool's isError result or a JSON-RPC error). Several MCPTOOL calls in one owner
//     message all run, in order, one answer line each (a bot may delegate six tasks in the one turn).
//     MCPTOOL, MCPONCE and DELEGATE are read
//     from the owner's message only, never from the context the server puts first (chat handoff, a
//     lead's open projects, memory block; everything before "User message:").
//     $ENV{NAME} inside the json becomes that environment variable's value (a bot typing a key it holds).
//   CATFILE <path>  tries to read a file the way a bot's Read tool would: refused (and says which rule) when
//     the server's --settings permissions.deny covers the path, else reads it and reports the size.
//   PRINTENV <VARNAME>  runs a real shell command that echoes that environment variable (what a bot's
//     Bash does), shows it as a tool call and result, then says it in a streamed reply split into small
//     pieces. A key saved as an environment variable (PB_SECRET_<NAME>) must come out masked; a brokered
//     key is not in the process, so the shell prints nothing.
//   MCPONCE <name> <one-line json>  as MCPTOOL, but not repeated when its own task resumes after a delegated result.
//   MCPPROBE <label> [+desktop]  lists the bot's MCP tools and calls the harmless read-only ones (PROBE_CALLS;
//     the computer_* ones only with +desktop), writing <pidDir>/probe-<label>.json; answers
//     "MCPPROBE <label> listed N called M refused K" (1.67.74 tool check).
//   WHATWORD  answers "The codeword was <word>." from an earlier prompt of THIS provider session that said
//     "the codeword is <word>" (the fake keeps each session's prompts in <pidDir>/sessions), else "I have no
//     codeword in this session." Proves a turn ran in the session an earlier talk happened in (1.66.12).
//   BGSTART  starts a background command the way the real CLI reports one (a task_started frame, task
//     bg-fake) and ends the turn with it still running, so the server's roster lists live background work.
//   BGEND  ends that command (a task_notification frame) and answers.
//   HELPERS<n>  starts two background helpers the way the real CLI does (Agent tool calls that name no
//     model, one general-purpose and one Explore, each with a task_started frame) and ends the turn with
//     both running; n seconds later, idle, both finish (task_notification frames) and the CLI wakes
//     itself to read their reports (init, a reply, a task-notification result), which the server turns
//     into a helper-report row that starts the bot's next turn (1.67.86 helper status and hidden reports).
//   WRPROGRESS<n>  a delegated task's progress (1.67.81): shows an update_work_record tool call the way the
//     real CLI does, makes that call (three done points and a next step), then keeps the turn live for n
//     seconds before it answers, so the task card shows the points while the task still runs.
//   CTXSETTINGS  reports the context caps this session was started with (1.66.80): the --settings
//     autoCompactWindow and bashOutputMaxChars, and CLAUDE_CODE_SUBAGENT_MODEL from its environment.
//   AUTOCOMPACT  does what the real CLI does when the context passes its auto-compact threshold, when
//     the session has an autoCompactWindow: status "compacting", a compact_boundary (trigger auto,
//     pre_tokens = window - 33000, the CLI 2.1.304 threshold), status back, then carries on and answers
//     with the CTXSETTINGS line. Without a window it answers "not compacted" plus that line.
//   SAFETYQ  asks for a Bash approval the way the real CLI's safety check does under bypassPermissions
//     (can_use_tool for Bash with a decision_reason, 1.67.50), waits, then answers "Approved: ..." or
//     "Denied: <the message it got back>", so a test sees the approve, deny and timeout paths.
//   anything else  "Got it." plus the reply quote it received, if any.
// Usage-probe flags (files in <pidDir>, so a test flips them while the server runs; all off by default):
//   usage-weekly  adds a seven_day window (31%, resets in 3 days) beside the five-hour one.
//   usage-fail    get_usage answers with an error: the SDK probe cannot read usage.
//   usage-full    fakeok reports its five-hour window spent (100%).
//   late-result  holds the end of a plain "Got it." turn back by the milliseconds in the file, so the
//     rows a finished turn adds ("Context used", "Worked ...") arrive after the answer is on screen.
//   version-hang  `--version` takes 15 s (the server gives up after 4 s: the 7 Oct boot-probe failure).
// State and log: FAKE_CLAUDE_PID_DIR (set by the script; default the OS temp folder).
import * as NodeFS from "node:fs";
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodeCrypto from "node:crypto";
import * as NodeReadline from "node:readline";

const pidDir = process.env.FAKE_CLAUDE_PID_DIR ?? `${NodeOS.tmpdir()}/fake-claude-pids`;
const flag = (name) => {
  try {
    return NodeFS.readFileSync(`${pidDir}/${name}`, "utf8").trim();
  } catch {
    return "";
  }
};
const NAME = process.argv[1].includes("fakelimit") ? "fakelimit" : "fakeok";
const BACKGROUND_TASK_ID = "bg-fake";
NodeFS.mkdirSync(pidDir, { recursive: true });
const log = (line) =>
  NodeFS.appendFileSync(
    `${pidDir}/fake-claude.log`,
    `${new Date().toISOString()} ${process.pid} ${line}\n`,
  );
const args = process.argv.slice(2);
// Server text in front of the owner's message (apps/server/src/personal/sessionHandoff.ts and
// memory/memoryBlock.ts); MCPTOOL/MCPONCE and DELEGATE read only what follows them.
const HANDOFF_FOOTER = "End of earlier messages. The owner's new message follows.";
// Every context the server puts in front of the owner's text (a handoff, a lead's open projects,
// memory, call summaries) ends with this label (orchestration-v2/ContextHandoffDelivery.ts
// withInlineContext). 1.67.70 gives every lead delegation a goal, so a lead's continuation turn now
// starts with its open projects: without the label the fake took it for the owner's message.
const INLINE_CONTEXT_LABEL = "User message:\n";
const MEMORY_BLOCK_HEADER_START = "Known facts (from memory),";
if (args.includes("--version") || args.includes("-v")) {
  if (flag("version-hang") !== "") await new Promise((resolve) => setTimeout(resolve, 15000));
  console.log("2.1.290 (Claude Code)");
  process.exit(0);
}
const sessionIndex = args.findIndex((a) => a === "--session-id");
const resumeArg = args.find((a) => a.startsWith("--resume="));
// The SDK writes value flags as one `--flag=value` argument.
const sessionArg = args.find((a) => a.startsWith("--session-id="));
const sessionId =
  sessionIndex >= 0
    ? args[sessionIndex + 1]
    : sessionArg
      ? sessionArg.slice(13)
      : resumeArg
        ? resumeArg.slice(9)
        : NodeCrypto.randomUUID();
log(`start session=${sessionId}`);

// The settings the server handed this session (`--settings`, JSON text or a file path).
const sessionSettings = (() => {
  const index = args.findIndex((a) => a === "--settings");
  if (index < 0) return {};
  try {
    const raw = args[index + 1] ?? "";
    const parsed = JSON.parse(raw.trim().startsWith("{") ? raw : NodeFS.readFileSync(raw, "utf8"));
    return parsed !== null && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
})();
// The permission rules among them.
const denyRules = Array.isArray(sessionSettings?.permissions?.deny)
  ? sessionSettings.permissions.deny
  : [];
// The context caps among them (1.66.80), as one line for CTXSETTINGS and AUTOCOMPACT.
const contextCapsLine = () =>
  `CTXSETTINGS autoCompactWindow=${sessionSettings.autoCompactWindow ?? "none"} ` +
  `bashOutputMaxChars=${sessionSettings.bashOutputMaxChars ?? "none"} ` +
  `subagentModel=${process.env.CLAUDE_CODE_SUBAGENT_MODEL ?? "none"}`;
log(contextCapsLine());
log(
  `settings deny rules=${denyRules.length} secretsRule=${denyRules.some((r) => /^Read\(.*\/secrets/.test(r))}`,
);
// A stand-in for the CLI's Read deny rule: a `Read(//c/Users/x)` anchor denies that path and everything
// under it. It proves the rules arrive in a bot's session and that a read of the secrets folder is
// refused when the CLI honours them; real enforcement is the Claude CLI's own (measured separately).
const readDeniedBy = (path) => {
  const normalized = path
    .replaceAll("\\", "/")
    .replace(/^([A-Za-z]):/, (_m, d) => `/${d.toLowerCase()}`)
    .toLowerCase();
  for (const rule of denyRules) {
    const match = /^Read\(\/\/(.*?)(\/\*\*)?\)$/.exec(rule);
    if (!match || match[1].includes("*")) continue;
    const anchor = `/${match[1]}`.toLowerCase();
    if (normalized === anchor || normalized.startsWith(`${anchor}/`)) return rule;
  }
  return null;
};

const out = (message) => process.stdout.write(JSON.stringify(message) + "\n");
// Command lifecycle frames (the real CLI's msg_lifecycle_v1 shape): the server
// marks a prompt "started" when the CLI begins it and "completed" when its
// work is drained, and reads "started" as the message being taken in - the
// delivery signal that completes a steered message's pending turn row
// (1.66.33). QA's 1.66.28 rig patched this into its own copy; the repo fake
// carries it now, so a plain throwaway server reproduces a steer end to end.
const pendingCommandUuids = [];
const lifecycle = (commandUuid, state) =>
  out({
    type: "command_lifecycle",
    command_uuid: commandUuid,
    state,
    session_id: sessionId,
  });
// True while a SLOW<n> job runs: a message that arrives now is folded into the
// running turn the way the real CLI folds a steer - an in-turn "Folded in:"
// reply with no result of its own, so the slow job's result is the only one.
let slowJobActive = false;
// The live WRPROGRESS hold: an interrupt ends that turn, so its late answer must not
// finish whichever turn comes next.
let wrProgressTimer = null;
const respond = (request, response) =>
  out({
    type: "control_response",
    response: { subtype: "success", request_id: request.request_id, response },
  });
let initSent = false;
const init = () => {
  if (initSent) return;
  initSent = true;
  out({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    uuid: NodeCrypto.randomUUID(),
    model: "claude-sonnet-5-5",
    tools: ["Bash"],
    mcp_servers: [],
    cwd: process.cwd(),
    permissionMode: "bypassPermissions",
    apiKeySource: "none",
    slash_commands: [],
    output_style: "default",
  });
};
// Every assistant text goes out the way the real CLI sends it: the stream
// frames first (message_start, one text content block, ...), then the
// assembled message with the same id. The server needs them: a snapshot with
// no streamed block of its own is taken as a backfill for the block before it,
// so a turn whose second and later texts skipped the frames kept only its
// first line (QA 1.66.45: a steer's "Folded in" reply never reached the chat;
// the server is started with --include-partial-messages, so the real CLI
// always streams).
const streamEvent = (event) =>
  out({
    type: "stream_event",
    event,
    parent_tool_use_id: null,
    uuid: NodeCrypto.randomUUID(),
    session_id: sessionId,
  });
const startAssistantMessage = (id) =>
  streamEvent({
    type: "message_start",
    message: {
      id,
      type: "message",
      role: "assistant",
      content: [],
      model: "claude-sonnet-5-5",
      stop_reason: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  });
const streamAssistantText = (id, text) => {
  startAssistantMessage(id);
  streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  for (let at = 0; at < text.length; at += 24) {
    streamEvent({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: text.slice(at, at + 24) },
    });
  }
  streamEvent({ type: "content_block_stop", index: 0 });
};
// A long bot report for the chat perf probe (PERFDOC, PERFLIVE): `sections` sections of a
// heading, a paragraph with bold, inline code and a link, a list, an 8-row table, and every
// other section a code block. Deterministic for a given seed.
const perfReport = (seed, sections) => {
  const places = [
    "Kings Cross",
    "Victoria",
    "EC2A 4EG",
    "Hoxton",
    "Bank",
    "Waterloo",
    "Euston",
    "Angel",
  ];
  const parts = [`Report ${seed}: what the run found, step by step.`];
  for (let s = 0; s < sections; s += 1) {
    const n = seed * 7 + s;
    parts.push(
      `## ${s + 1}. Live plans from 51.51${n % 10},-0.14${n % 7}`,
      `The **nonsense query** takes nearly ${(n % 6) + 2} s to fail; the time is spent in \`lookup.ts\` on the outside service, and the [gate log](https://example.com/run/${n}) shows the same wait on every retry. Still open from before: copying the cable \`.prg\` to the watch and uploading the \`.iq\` beta.`,
      [
        `- **Search:** debounce it to roughly ${300 + (n % 5) * 50} ms after the last key, with only one request at a time.`,
        `- **Recents:** the last ${(n % 4) + 3} destinations are stored on the watch, shown first when search opens.`,
        `- **Typing on the phone:** the existing "Send to Watch" page also lets him type on his phone.`,
        `- Files are in \`round${(n % 5) + 1}/\` and \`dist/watch-${n}.prg\`.`,
      ].join("\n"),
      [
        "| To | Result | Time |",
        "| --- | --- | --- |",
        ...places.map(
          (place, i) =>
            `| "${place}" | ${i % 4 === 3 ? "404 no_route after" : "200,"} ${place} ${i % 2 === 0 ? "International" : "same station"} | ${((n + i) % 9) + 1}.${i} s |`,
        ),
      ].join("\n"),
    );
    if (s % 2 === 0) {
      parts.push(
        `\`\`\`bash\nuntil [ -f /home/harout/Claude/AI/_wt/gates-perf/run-${n}/done ]; do sleep 1; done\ntail -n 40 /home/harout/Claude/AI/_wt/gates-perf/run-${n}/log.txt\n\`\`\``,
      );
    }
  }
  parts.push(`Those are yours. End of report ${seed}.`);
  return parts.join("\n\n");
};
const assistant = (text, stop = "end_turn") => {
  const id = `msg_${NodeCrypto.randomUUID()}`;
  streamAssistantText(id, text);
  out({
    type: "assistant",
    session_id: sessionId,
    uuid: NodeCrypto.randomUUID(),
    parent_tool_use_id: null,
    message: {
      id,
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: [{ type: "text", text }],
      stop_reason: stop,
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  });
};
const finish = (text, isError) => {
  // The oldest prompt that started and has not completed is this result's
  // command (FIFO keeps overlapping SLOW jobs paired correctly enough; the
  // server only needs each started uuid to appear once).
  const completedUuid = pendingCommandUuids.shift();
  if (completedUuid !== undefined) lifecycle(completedUuid, "completed");
  out({
    type: "result",
    subtype: "success",
    is_error: isError,
    ...(isError ? { terminal_reason: "api_error" } : {}),
    result: text,
    num_turns: 1,
    duration_ms: 5,
    duration_api_ms: 5,
    total_cost_usd: 0,
    usage: { input_tokens: 10, output_tokens: 5 },
    session_id: sessionId,
    uuid: NodeCrypto.randomUUID(),
  });
  // The provider smoke test runs one turn (--max-turns=1) and the real CLI exits once it has
  // answered; without this the fake sat until the server's 3 minute timeout.
  if (args.includes("--max-turns=1")) setTimeout(() => process.exit(0), 300);
};

let askRequest = null;
let safetyRequest = null;
let setServers = null;
const mcpConfigArg = (() => {
  const i = args.indexOf("--mcp-config");
  if (i < 0) return null;
  const raw = args[i + 1];
  try {
    return JSON.parse(raw);
  } catch {
    try {
      return JSON.parse(NodeFS.readFileSync(raw, "utf8"));
    } catch {
      return null;
    }
  }
})();
async function mcpCall(name, toolArgs) {
  const session = await mcpSession();
  return session.post({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name, arguments: toolArgs },
  });
}
// One initialized MCP session on the t3-code server, for several calls in a row (MCPPROBE).
async function mcpSession() {
  const server = setServers?.["t3-code"] ?? mcpConfigArg?.mcpServers?.["t3-code"];
  if (!server) throw new Error("no t3-code MCP server in --mcp-config");
  let sessionHeader = null;
  const post = async (body) => {
    const response = await fetch(server.url, {
      method: "POST",
      headers: {
        ...Object.fromEntries(
          Object.entries(server.headers ?? {}).map(([k, v]) => [
            k,
            String(v)
              .split(`\${T3_MCP_TOKEN}`)
              .join(process.env.T3_MCP_TOKEN ?? ""),
          ]),
        ),
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
        ...(sessionHeader ? { "mcp-session-id": sessionHeader } : {}),
      },
      body: JSON.stringify(body),
    });
    sessionHeader = response.headers.get("mcp-session-id") ?? sessionHeader;
    const text = await response.text();
    log(`mcp ${body.method} -> ${response.status} ${text.slice(0, 300).replace(/\s+/g, " ")}`);
    const data = text.includes("data:")
      ? text
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5))
          .join("")
      : text;
    return data ? JSON.parse(data) : null;
  };
  await post({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "fake-claude", version: "1" },
    },
  });
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  return { post };
}
// MCPPROBE: the read-only tools it calls, each with input that changes nothing. Desktop calls only
// look (no click, key or type on the real PC); computer_release then lets the PC go at once, so
// the "bot is using your PC" overlay does not wait out the idle timeout. Nothing reaches the web.
const PROBE_CALLS = {
  list_bots: {},
  list_bot_chats: { bot: "Assistant" },
  list_tasks: {},
  get_task: { taskId: "00000000-0000-4000-8000-000000000000" },
  read_chat_history: {},
  search_memory: { query: "mcpprobe" },
  list_routines: {},
  list_connections: {},
  usage_status: {},
  preview_status: {},
  device_list: {},
  computer_screenshot: {},
  computer_cursor_position: {},
  computer_release: {},
};
// What the probe reports of a result: its text parts (never image data), cut short.
const probeText = (result) =>
  JSON.stringify(
    result?.error ??
      (result?.result?.content ?? [])
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n"),
  ).slice(0, 400);
async function mcpProbe(label, desktop) {
  const session = await mcpSession();
  const listed = await session.post({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
  const tools = listed?.result?.tools ?? [];
  const calls = [];
  let id = 10;
  for (const [name, toolArgs] of Object.entries(PROBE_CALLS)) {
    if (!tools.some((tool) => tool.name === name)) continue;
    if (name.startsWith("computer_") && !desktop) continue;
    const result = await session.post({
      jsonrpc: "2.0",
      id: id++,
      method: "tools/call",
      params: { name, arguments: toolArgs },
    });
    const refused = result?.error !== undefined || result?.result?.isError === true;
    calls.push({
      name,
      outcome: refused ? "refused" : "ok",
      images: (result?.result?.content ?? []).filter((part) => part.type === "image").length,
      text: probeText(result),
    });
  }
  const report = {
    label,
    at: new Date().toISOString(),
    listed: tools.map((tool) => ({
      name: tool.name,
      required: tool.inputSchema?.required ?? [],
      readOnly: tool.annotations?.readOnlyHint === true,
    })),
    calls,
  };
  NodeFS.writeFileSync(`${pidDir}/probe-${label}.json`, JSON.stringify(report, null, 2));
  return report;
}
const lines = NodeReadline.createInterface({ input: process.stdin });
lines.on("line", async (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.type === "control_request") {
    const subtype = message.request?.subtype;
    if (subtype === "initialize") {
      return respond(message, {
        commands: [],
        agents: [],
        output_style: "default",
        available_output_styles: ["default"],
        models: [],
        account: { email: "fake@example.com", subscriptionType: "max", tokenSource: "oauth" },
      });
    }
    if (subtype === "get_usage") {
      if (flag("usage-fail") !== "") {
        return out({
          type: "control_response",
          response: {
            subtype: "error",
            request_id: message.request_id,
            error: "usage is not available right now",
          },
        });
      }
      // The home provider's own reading while its window is spent: 100%, and
      // the window ends when the limit-until marker says. A cached answer from
      // before the hit still reads 10%, so the two cannot be confused (1.66.105).
      const limitUntil = Number(flag("limit-until") || 0);
      const limited = NAME === "fakelimit" && Date.now() < limitUntil;
      return respond(message, {
        session: {},
        subscription_type: "max",
        rate_limits_available: true,
        rate_limits: {
          five_hour: {
            utilization: limited || (flag("usage-full") !== "" && NAME === "fakeok") ? 100 : 10,
            resets_at: limited
              ? new Date(limitUntil).toISOString()
              : new Date(Date.now() + 3600e3).toISOString(),
          },
          ...(flag("usage-weekly") !== ""
            ? {
                seven_day: {
                  utilization: 31,
                  resets_at: new Date(Date.now() + 3 * 86400e3).toISOString(),
                },
              }
            : {}),
        },
        behaviors: null,
      });
    }
    if (subtype === "interrupt") {
      log("interrupt");
      if (wrProgressTimer !== null) {
        clearTimeout(wrProgressTimer);
        wrProgressTimer = null;
      }
      respond(message, {});
      finish("Interrupted", true);
      return;
    }
    if (subtype === "mcp_set_servers") {
      // v2 registers MCP servers here after start instead of passing --mcp-config.
      setServers = message.request?.servers ?? null;
      // The SDK reads result.errors; a bare {} makes Object.keys(undefined) throw.
      return respond(message, {
        added: Object.keys(setServers ?? {}),
        removed: [],
        errors: {},
      });
    }
    return respond(message, {});
  }
  if (
    message.type === "control_response" &&
    askRequest !== null &&
    message.response?.request_id === askRequest
  ) {
    askRequest = null;
    log(`ask answered ${JSON.stringify(message.response).slice(0, 600)}`);
    assistant(
      `Thanks, I got your answer: ${JSON.stringify(message.response?.response?.updatedInput?.answers ?? message.response)}`,
    );
    finish("ok", false);
    return;
  }
  if (
    message.type === "control_response" &&
    safetyRequest !== null &&
    message.response?.request_id === safetyRequest
  ) {
    safetyRequest = null;
    log(`safety answered ${JSON.stringify(message.response).slice(0, 800)}`);
    const verdict = message.response?.response;
    assistant(
      verdict?.behavior === "allow"
        ? "Approved: the command ran."
        : `Denied: ${verdict?.message ?? JSON.stringify(message.response)}`,
    );
    finish("ok", false);
    return;
  }
  if (message.type !== "user") return;
  const content = message.message?.content;
  const text =
    typeof content === "string"
      ? content
      : (content ?? []).map((part) => part.text ?? "").join(" ");
  log(`prompt ${JSON.stringify(text.slice(0, 6000))}`);
  // Images in the turn (video frames, photos): logged and kept under <pidDir>/turn-images/ as proof.
  const images = Array.isArray(content) ? content.filter((part) => part?.type === "image") : [];
  if (images.length > 0) {
    const dir = `${pidDir}/turn-images/${Date.now()}`;
    NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.writeFileSync(`${dir}/prompt.txt`, text);
    images.forEach((part, index) => {
      const data = part.source?.data ?? "";
      const ext = String(part.source?.media_type ?? "").split("/")[1] ?? "bin";
      NodeFS.writeFileSync(
        `${dir}/${String(index + 1).padStart(2, "0")}.${ext}`,
        Buffer.from(data, "base64"),
      );
    });
    log(
      `images ${images.length} ${images.map((part) => `${part.source?.media_type}:${Math.round(((part.source?.data ?? "").length * 3) / 4)}`).join(" ")} saved ${dir}`,
    );
  }
  // The server sends each owner prompt (a turn's own prompt or a steer) with
  // its own uuid; the CLI reports when it begins the command.
  if (typeof message.uuid === "string" && message.uuid.length > 0) {
    pendingCommandUuids.push(message.uuid);
    if (pendingCommandUuids.length > 32) pendingCommandUuids.shift();
    lifecycle(message.uuid, "started");
  }
  // A message folded into a running slow job: taken in, answered in-turn, no
  // result of its own (the real CLI's steer fold; QA's 1.66.28 rig patched the
  // same behaviour into its own copy).
  if (slowJobActive) {
    log("folded into running slow job");
    assistant(`Folded in: ${text}`);
    if (typeof message.uuid === "string") {
      lifecycle(message.uuid, "completed");
      const index = pendingCommandUuids.indexOf(message.uuid);
      if (index >= 0) pendingCommandUuids.splice(index, 1);
    }
    return;
  }
  // What this session was told before this prompt (the fake's only memory; see WHATWORD).
  const memoryFile = `${pidDir}/sessions/${sessionId}.jsonl`;
  NodeFS.mkdirSync(`${pidDir}/sessions`, { recursive: true });
  const earlierPrompts = (() => {
    try {
      return NodeFS.readFileSync(memoryFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((entry) => JSON.parse(entry));
    } catch {
      return [];
    }
  })();
  NodeFS.appendFileSync(memoryFile, JSON.stringify(text) + "\n");
  init();
  // Home provider simulation: until the time in the limit-until file, every prompt is refused
  // with a rejected 5-hour usage window (what the real adapter turns into a usage-limit pause).
  const until = Number(flag("limit-until") || 0);
  if (NAME === "fakelimit" && Date.now() < until) {
    log(`LIMITED until ${new Date(until).toISOString()}`);
    out({
      type: "rate_limit_event",
      uuid: NodeCrypto.randomUUID(),
      session_id: sessionId,
      rate_limit_info: {
        status: "rejected",
        resetsAt: Math.floor(until / 1000),
        rateLimitType: "five_hour",
      },
    });
    finish("Claude usage limit reached.", true);
    return;
  }
  const quote = text.match(/\[Replying to [^\]]*\]/)?.[0];
  const fence = "```";
  // The owner's own message: the server puts an earlier-chat handoff and the memory block in front
  // of it (`${handoff}\n\n${memory}\n\n${message}`), and task summaries in that block can quote
  // old MCPTOOL/DELEGATE calls that must not run again.
  const ownerText = (() => {
    let rest = text;
    const footer = rest.lastIndexOf(HANDOFF_FOOTER);
    if (footer !== -1) rest = rest.slice(footer + HANDOFF_FOOTER.length).trimStart();
    if (rest.startsWith(INLINE_CONTEXT_LABEL)) rest = rest.slice(INLINE_CONTEXT_LABEL.length);
    else {
      const label = rest.indexOf(`\n\n${INLINE_CONTEXT_LABEL}`);
      if (label !== -1) rest = rest.slice(label + 2 + INLINE_CONTEXT_LABEL.length);
    }
    if (rest.startsWith(MEMORY_BLOCK_HEADER_START)) {
      const end = rest.indexOf("\n\n");
      rest = end === -1 ? "" : rest.slice(end + 2);
    }
    return rest;
  })();
  log(`${NAME} handles prompt`);
  // A prompt that is itself an MCPTOOL/MCPONCE call may quote these trigger words in its arguments.
  if (text.includes("AUTOCOMPACT") && !/MCP(?:TOOL|ONCE) /.test(text)) {
    const window = Number(sessionSettings.autoCompactWindow);
    if (!Number.isFinite(window) || window <= 0) {
      const reply = `AUTOCOMPACT not compacted. ${contextCapsLine()}`;
      log(reply);
      assistant(reply);
      finish(reply, false);
      return;
    }
    const preTokens = window - 33_000;
    log(`autocompact pre_tokens=${preTokens}`);
    out({
      type: "system",
      subtype: "status",
      status: "compacting",
      session_id: sessionId,
      uuid: NodeCrypto.randomUUID(),
    });
    out({
      type: "system",
      subtype: "compact_boundary",
      session_id: sessionId,
      uuid: NodeCrypto.randomUUID(),
      compact_metadata: { trigger: "auto", pre_tokens: preTokens, post_tokens: 12_000 },
    });
    out({
      type: "system",
      subtype: "status",
      status: null,
      session_id: sessionId,
      uuid: NodeCrypto.randomUUID(),
    });
    const reply = `AUTOCOMPACT compacted at ${preTokens} and carried on. ${contextCapsLine()}`;
    assistant(reply);
    finish(reply, false);
    return;
  }
  if (text.includes("BGSTART") && !/MCP(?:TOOL|ONCE) /.test(text)) {
    out({
      type: "system",
      subtype: "task_started",
      task_id: BACKGROUND_TASK_ID,
      task_type: "local_bash",
      description: "sleep 300",
      is_backgrounded: true,
      session_id: sessionId,
      uuid: NodeCrypto.randomUUID(),
    });
    const reply = `BGSTART running ${BACKGROUND_TASK_ID} in the background.`;
    log(reply);
    assistant(reply);
    finish(reply, false);
    return;
  }
  const helpers = /HELPERS(\d+)/.exec(ownerText);
  if (helpers && !/MCP(?:TOOL|ONCE) /.test(ownerText)) {
    const launches = [
      { title: "Check the remote buttons", input: { description: "Check the remote buttons" } },
      {
        title: "Find the player code",
        input: { description: "Find the player code", subagent_type: "Explore" },
      },
    ].map((entry, index) => ({
      ...entry,
      toolId: `toolu_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 20)}`,
      taskId: `helper-fake-${index + 1}-${NodeCrypto.randomUUID().slice(0, 8)}`,
    }));
    const launchMessage = `msg_${NodeCrypto.randomUUID()}`;
    startAssistantMessage(launchMessage);
    out({
      type: "assistant",
      session_id: sessionId,
      uuid: NodeCrypto.randomUUID(),
      parent_tool_use_id: null,
      message: {
        id: launchMessage,
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: launches.map((launch) => ({
          type: "tool_use",
          id: launch.toolId,
          name: "Agent",
          input: { ...launch.input, prompt: "Report back in one line.", run_in_background: true },
        })),
        stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    });
    for (const launch of launches) {
      out({
        type: "system",
        subtype: "task_started",
        task_id: launch.taskId,
        tool_use_id: launch.toolId,
        description: launch.title,
        task_type: "local_agent",
        is_backgrounded: true,
        session_id: sessionId,
        uuid: NodeCrypto.randomUUID(),
      });
    }
    out({
      type: "user",
      session_id: sessionId,
      uuid: NodeCrypto.randomUUID(),
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: launches.map((launch) => ({
          type: "tool_result",
          tool_use_id: launch.toolId,
          content: `Async agent launched successfully. agentId: ${launch.taskId}`,
          is_error: false,
        })),
      },
    });
    const reply = "HELPERS started 2 helpers in the background.";
    log(reply);
    assistant(reply);
    finish(reply, false);
    setTimeout(
      () => {
        for (const launch of launches) {
          out({
            type: "system",
            subtype: "task_notification",
            task_id: launch.taskId,
            tool_use_id: launch.toolId,
            status: "completed",
            summary: `Agent "${launch.title}" completed`,
            output_file: `${pidDir}/${launch.taskId}.output`,
            session_id: sessionId,
            uuid: NodeCrypto.randomUUID(),
          });
        }
        out({
          type: "system",
          subtype: "init",
          session_id: sessionId,
          uuid: NodeCrypto.randomUUID(),
          model: "claude-sonnet-5-5",
          tools: ["Bash"],
          mcp_servers: [],
          cwd: process.cwd(),
          permissionMode: "bypassPermissions",
          apiKeySource: "none",
          slash_commands: [],
          output_style: "default",
        });
        const wakeReply = "HELPERS done: both helpers reported back, the remote works.";
        log(wakeReply);
        assistant(wakeReply);
        out({
          type: "result",
          subtype: "success",
          is_error: false,
          result: wakeReply,
          num_turns: 1,
          duration_ms: 5,
          duration_api_ms: 5,
          total_cost_usd: 0,
          usage: { input_tokens: 10, output_tokens: 5 },
          session_id: sessionId,
          uuid: NodeCrypto.randomUUID(),
          origin: { kind: "task-notification" },
        });
      },
      Number(helpers[1]) * 1000,
    );
    return;
  }
  const wrProgress = /WRPROGRESS(\d+)/.exec(ownerText);
  if (wrProgress && !/MCP(?:TOOL|ONCE) /.test(ownerText)) {
    const args = {
      done: ["Card made full width", "Header names provider and effort", "Unit tests pass"],
      nextStep: "Run the emulator flow",
    };
    const toolId = `toolu_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
    const toolMessage = `msg_${NodeCrypto.randomUUID()}`;
    startAssistantMessage(toolMessage);
    out({
      type: "assistant",
      session_id: sessionId,
      uuid: NodeCrypto.randomUUID(),
      parent_tool_use_id: null,
      message: {
        id: toolMessage,
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [
          { type: "tool_use", id: toolId, name: "mcp__t3-code__update_work_record", input: args },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    });
    let outcome;
    try {
      const result = await mcpCall("update_work_record", args);
      outcome = result?.error !== undefined || result?.result?.isError === true ? "refused" : "ok";
      log(
        `wrprogress ${outcome} ${JSON.stringify(result?.result ?? result?.error ?? result).slice(0, 300)}`,
      );
    } catch (err) {
      outcome = "failed";
      log(`wrprogress failed ${err}`);
    }
    out({
      type: "user",
      session_id: sessionId,
      uuid: NodeCrypto.randomUUID(),
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: toolId, content: outcome, is_error: false }],
      },
    });
    wrProgressTimer = setTimeout(
      () => {
        wrProgressTimer = null;
        const reply = `WRPROGRESS ${outcome}`;
        assistant(reply);
        finish(reply, false);
      },
      Number(wrProgress[1]) * 1000,
    );
    return;
  }
  if (text.includes("BGEND") && !/MCP(?:TOOL|ONCE) /.test(text)) {
    out({
      type: "system",
      subtype: "task_notification",
      task_id: BACKGROUND_TASK_ID,
      status: "completed",
      session_id: sessionId,
      uuid: NodeCrypto.randomUUID(),
    });
    const reply = `BGEND ended ${BACKGROUND_TASK_ID}.`;
    log(reply);
    assistant(reply);
    finish(reply, false);
    return;
  }
  if (text.includes("CTXSETTINGS") && !/MCP(?:TOOL|ONCE) /.test(text)) {
    const reply = contextCapsLine();
    assistant(reply);
    finish(reply, false);
    return;
  }
  if (text.includes("WHATWORD") && !/MCP(?:TOOL|ONCE) /.test(text)) {
    const word = earlierPrompts
      .map((earlier) => /codeword is (\w+)/i.exec(earlier)?.[1])
      .filter((found) => found !== undefined)
      .at(-1);
    const reply =
      word === undefined ? "I have no codeword in this session." : `The codeword was ${word}.`;
    log(`whatword ${reply}`);
    assistant(reply);
    finish(reply, false);
    return;
  }
  if (text.includes("CHOICES6")) {
    assistant(
      `Which area should I look at first?\n\n${fence}choices\nLogin page\nBilling and invoices, including the refund flow that failed last week for two customers\nSearch\nNotifications\nSettings\nNone of these\n${fence}`,
    );
    finish("ok", false);
    return;
  }
  if (text.includes("CHOICES7")) {
    assistant(
      `Too many to pick from:\n\n${fence}choices\nOne\nTwo\nThree\nFour\nFive\nSix\nSeven\n${fence}`,
    );
    finish("ok", false);
    return;
  }
  if (text.includes("LONGMSG")) {
    const para =
      "The quarterly report shows revenue grew in every region, with the strongest gains in the north where the new warehouse opened in March. ";
    assistant(
      `Summary line for the long report.\n\n${para.repeat(4)}\n\n${para.repeat(3)}\n\nEnd of the long report.`,
    );
    finish("ok", false);
    return;
  }
  if (text.includes("TABLEMSG")) {
    // A table wider than a 390 px phone: the sideways-scroll checks drag it.
    assistant(
      `Here is the table you asked for.\n\n| Command | What it does | Owner | Added in | Notes |\n| --- | --- | --- | --- | --- |\n| build | Stages a release and never activates it | DevOps | 1.66.0 | needs the repo .env |\n| restart | Activates a staged release | DevOps | 1.66.0 | idle gate first |\n| smoke | Verifies the live release | DevOps | 1.66.0 | 120 s stability |\n| backup | Snapshots the data root | DevOps | 1.66.0 | keeps the newest 14 |\n| pair | Prints a phone pairing link | Harout | 1.66.9 | single use, 15 minutes |\n`,
    );
    finish("ok", false);
    return;
  }
  if (text.includes("TABLEFIT")) {
    // A table that fits the screen: the message's own swipe must still work on it.
    assistant(
      `A small one.\n\n| Step | State |\n| --- | --- |\n| Build | done |\n| Smoke | ok |\n`,
    );
    finish("ok", false);
    return;
  }
  if (text.includes("FILELINKS")) {
    // File links in every shape a bot writes (1.66.97): home-relative, absolute, ~/, a Windows path
    // the server maps, a PDF, a PNG, a JSON, an unknown type and two files that hold secrets.
    const home = (process.env.HOME ?? "").replaceAll("\\", "/");
    assistant(
      `Files:\n\n- [home-relative](.personal-bots/qa/run/RESULT.md)\n- [absolute](${home}/docs/ABSOLUTE.md)\n- [tilde](~/docs/TILDE.md)\n- [windows](C:/Claude/AI/reports/WINDOWS.md)\n- [pdf](docs/spec.pdf)\n- [png](docs/shot.png)\n- [json](docs/data.json)\n- [binary](docs/blob.bin)\n- [env](docs/.env)\n- [auth](~/auth.json)\n- [ssh](~/.ssh/id_rsa)\n`,
    );
    finish("ok", false);
    return;
  }
  const videoLink = /VIDEOLINK (\S+)/.exec(text);
  if (videoLink) {
    const target = videoLink[1];
    const name = target.split("/").pop();
    assistant(`The replay is ready: [${name}](${target}). Tap it to play.`);
    finish("ok", false);
    return;
  }
  if (text.includes("GFMDEMO")) {
    assistant(
      [
        "# GFM check",
        "## Second level",
        "### Third level",
        "",
        "Plain **bold**, *italic*, ***both***, ___under both___ and **bold with *italic* inside**.",
        "~~struck out~~ next to snake_case_name and 2 * 3 * 4 = 24.",
        "",
        "---",
        "",
        "- [x] done task",
        "- [ ] open task",
        "  that continues here",
        "",
        "> A quote that",
        "spans two lines",
        "",
        "Link [**bold label**](https://example.com/a_(b)) and ``code with ` tick``, \\*not italic\\*.",
        "",
        "~~~c++",
        "int main() { return 0; }",
        "~~~",
        "",
      ].join("\n"),
    );
    finish("ok", false);
    return;
  }
  if (text.includes("MDFIX")) {
    assistant(
      `Markdown check.

98. ninety-eight
99. ninety-nine
100. one hundred

Model ids: \`glm-5.3\` and \`Qwen2.5-Coder\`, and a real file \`src/app.ts\`.

Placeholder <A> stays plain text.

Text after the placeholder.

[the log](C:\\Users\\me\\.t3\\log.txt)

![shot](C:\\Users\\me\\.t3\\shot.png)
`,
    );
    finish("ok", false);
    return;
  }
  if (text.includes("WIDECODE")) {
    // An unwrapped code block with lines far wider than a phone.
    assistant(
      `A wide code block:\n\n${fence}bash\nkubectl get pods --namespace production --output wide --watch --selector app=hbots-release-runner,team=dev\ngit log --format='%h %an %ad %s' --date=iso --since='3 weeks ago' --author=harout_b5@live.com\n${fence}\n`,
    );
    finish("ok", false);
    return;
  }
  // PERFDOC<k> (1.67.75 chat perf probe): one long markdown reply at once, the shape of a real
  // bot's report (headings, bold, inline code, lists, two tables, a code block), so a seeded chat
  // weighs what Harout's long chats weigh. <k> varies the words, so no two replies are equal.
  const perfDoc = text.match(/PERFDOC(\d+)/);
  if (perfDoc) {
    const reply = perfReport(Number(perfDoc[1]), 3);
    assistant(reply);
    log(`perf doc ${perfDoc[1]}: ${reply.length} chars`);
    finish("ok", false);
    return;
  }
  // PERFLIVE<n> (1.67.75 chat perf probe): a busy live turn of about n seconds, like a long agent
  // run. Each step is a Bash tool call with a long description (the header's "Running: …" line,
  // long enough to wrap at 360 dp) and a long command (the live work row) for 2.5 s, then a
  // markdown section streamed in 40 ms deltas for 3 s ("Writing reply…"), so the header flips
  // between a long and a short status and the chat takes a delta every 40 ms the whole time. The
  // last 6 s stream the final report.
  const perfLive = text.match(/PERFLIVE(\d+)/);
  if (perfLive) {
    const total = Number(perfLive[1]) * 1000;
    const stepsUntil = Date.now() + total - 6000;
    let step = 0;
    const streamText = (answer, ms, stop, done) => {
      const id = `msg_${NodeCrypto.randomUUID()}`;
      startAssistantMessage(id);
      streamEvent({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      const every = 40;
      const size = Math.max(8, Math.ceil(answer.length / Math.max(1, Math.floor(ms / every))));
      let at = 0;
      const timer = setInterval(() => {
        streamEvent({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: answer.slice(at, at + size) },
        });
        at += size;
        if (at < answer.length) return;
        clearInterval(timer);
        streamEvent({ type: "content_block_stop", index: 0 });
        out({
          type: "assistant",
          session_id: sessionId,
          uuid: NodeCrypto.randomUUID(),
          parent_tool_use_id: null,
          message: {
            id,
            type: "message",
            role: "assistant",
            model: "claude-sonnet-5-5",
            content: [{ type: "text", text: answer }],
            stop_reason: stop,
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        });
        done();
      }, every);
    };
    const runStep = () => {
      if (Date.now() >= stepsUntil) {
        const answer = perfReport(1000 + step, 4);
        streamText(answer, 6000, "end_turn", () => {
          log(`perf live: ${step} steps, ${answer.length} chars in the final report`);
          finish("ok", false);
        });
        return;
      }
      step += 1;
      const toolId = `toolu_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
      const toolMessage = `msg_${NodeCrypto.randomUUID()}`;
      startAssistantMessage(toolMessage);
      out({
        type: "assistant",
        session_id: sessionId,
        uuid: NodeCrypto.randomUUID(),
        parent_tool_use_id: null,
        message: {
          id: toolMessage,
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-5",
          content: [
            {
              type: "tool_use",
              id: toolId,
              name: "Bash",
              input: {
                command: `until [ -f /home/harout/Claude/AI/_wt/gates-perf/run-${step}/done ]; do sleep 1; done; tail -n 40 /home/harout/Claude/AI/_wt/gates-perf/run-${step}/log.txt`,
                description:
                  step % 2 === 1
                    ? `Wait for frames through the tube ride and the gate log, step ${step}`
                    : `Check the gate log and the frame counts for step ${step}`,
              },
            },
          ],
          stop_reason: "tool_use",
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      });
      setTimeout(() => {
        out({
          type: "user",
          session_id: sessionId,
          uuid: NodeCrypto.randomUUID(),
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: toolId,
                content: `step ${step} ok`,
                is_error: false,
              },
            ],
          },
        });
        const section = perfReport(500 + step, 1)
          .split("\n\n")
          .slice(1, 4)
          .join("\n\n");
        streamText(section, 3000, "tool_use", runStep);
      }, 2500);
    };
    runStep();
    return;
  }
  // LONGREPLY<n> / LONGPLAIN<n> (1.67.73, replies in one go): a long answer streamed over n
  // seconds the way a model writes it, in small deltas, so the 3G harness can weigh what a
  // streaming reply costs the phone. LONGREPLY first says one line and runs a Bash step. An
  // optional word after it (LONGPLAIN8 t2) tags each paragraph and the last line ("[t2]"), so a
  // check can tell this answer from an earlier one still on screen.
  const long = text.match(/LONG(REPLY|PLAIN)(\d+)(?: ([A-Za-z0-9]+))?/);
  if (long) {
    const tag = long[3] === undefined ? "" : ` [${long[3]}]`;
    const paragraph = (n) =>
      `Paragraph ${n} of the long reply.${tag} The release notes, the gate results and the 3G ` +
      `numbers all go here, written a few words at a time the way a model streams them to the app.`;
    const answer = `${Array.from({ length: 30 }, (_, n) => paragraph(n + 1)).join("\n\n")}\n\nEnd of the long reply.${tag}`;
    const seconds = Number(long[2]);
    const writeAnswer = () => {
      const id = `msg_${NodeCrypto.randomUUID()}`;
      startAssistantMessage(id);
      streamEvent({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      const step = 12;
      const ticks = Math.ceil(answer.length / step);
      const every = Math.max(10, Math.floor((seconds * 1000) / ticks));
      let at = 0;
      const timer = setInterval(() => {
        streamEvent({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: answer.slice(at, at + step) },
        });
        at += step;
        if (at < answer.length) return;
        clearInterval(timer);
        streamEvent({ type: "content_block_stop", index: 0 });
        out({
          type: "assistant",
          session_id: sessionId,
          uuid: NodeCrypto.randomUUID(),
          parent_tool_use_id: null,
          message: {
            id,
            type: "message",
            role: "assistant",
            model: "claude-sonnet-5-5",
            content: [{ type: "text", text: answer }],
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        });
        log(`long reply: ${answer.length} chars in ${ticks} deltas`);
        finish("ok", false);
      }, every);
    };
    if (long[1] === "PLAIN") {
      writeAnswer();
      return;
    }
    assistant("Checking the build first.", "tool_use");
    const toolId = `toolu_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
    const toolMessage = `msg_${NodeCrypto.randomUUID()}`;
    startAssistantMessage(toolMessage);
    out({
      type: "assistant",
      session_id: sessionId,
      uuid: NodeCrypto.randomUUID(),
      parent_tool_use_id: null,
      message: {
        id: toolMessage,
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [
          {
            type: "tool_use",
            id: toolId,
            name: "Bash",
            input: { command: "sleep 2; echo build ok", description: "Check the build" },
          },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    });
    setTimeout(() => {
      out({
        type: "user",
        session_id: sessionId,
        uuid: NodeCrypto.randomUUID(),
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: toolId, content: "build ok", is_error: false },
          ],
        },
      });
      writeAnswer();
    }, 2000);
    return;
  }
  const slow = text.match(/SLOW(\d+)/);
  if (slow) {
    assistant("Working on the slow job.");
    slowJobActive = true;
    setTimeout(
      () => {
        slowJobActive = false;
        assistant("Slow job finished.");
        finish("ok", false);
      },
      Number(slow[1]) * 1000,
    );
    return;
  }
  const lateq = text.match(/LATEQ(\d+)/);
  if (lateq) {
    slowJobActive = true;
    setTimeout(
      () => {
        slowJobActive = false;
        assistant(
          `Which build should go out tonight?\n\n${fence}choices\nShip it\nHold it\n${fence}`,
        );
        finish("ok", false);
      },
      Number(lateq[1]) * 1000,
    );
    return;
  }
  const printenv = text.match(/PRINTENV (\w+)/);
  if (printenv) {
    const variable = printenv[1];
    // The platform shell, started with this process's own environment: exactly what a bot's Bash sees.
    const [shell, shellArgs] =
      NodeOS.type() === "Windows_NT"
        ? ["cmd.exe", ["/d", "/s", "/c", `echo %${variable}%`]]
        : ["sh", ["-c", `echo "$${variable}"`]];
    const printed = NodeChildProcess.spawnSync(shell, shellArgs, {
      env: process.env,
      encoding: "utf8",
    }).stdout.trim();
    const command = NodeOS.type() === "Windows_NT" ? `echo %${variable}%` : `echo "$${variable}"`;
    const toolId = `toolu_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
    const stream = (event) =>
      out({
        type: "stream_event",
        event,
        parent_tool_use_id: null,
        uuid: NodeCrypto.randomUUID(),
        session_id: sessionId,
      });
    const full = (id, content, stop) =>
      out({
        type: "assistant",
        session_id: sessionId,
        uuid: NodeCrypto.randomUUID(),
        parent_tool_use_id: null,
        message: {
          id,
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-5",
          content,
          stop_reason: stop,
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      });
    const start = (id) =>
      stream({
        type: "message_start",
        message: {
          id,
          type: "message",
          role: "assistant",
          content: [],
          model: "claude-sonnet-5-5",
          stop_reason: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      });
    const first = `msg_${NodeCrypto.randomUUID()}`;
    start(first);
    full(
      first,
      [{ type: "tool_use", id: toolId, name: "Bash", input: { command, description: "Print it" } }],
      "tool_use",
    );
    out({
      type: "user",
      session_id: sessionId,
      uuid: NodeCrypto.randomUUID(),
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: toolId, content: printed, is_error: false }],
      },
    });
    const second = `msg_${NodeCrypto.randomUUID()}`;
    const reply = `The value of ${variable} is: ${printed || "(empty)"}`;
    start(second);
    stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    for (let at = 0; at < reply.length; at += 6) {
      stream({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: reply.slice(at, at + 6) },
      });
    }
    stream({ type: "content_block_stop", index: 0 });
    full(second, [{ type: "text", text: reply }], "end_turn");
    log(`printenv ${variable} printed ${printed.length} chars`);
    finish(reply, false);
    return;
  }
  // MCPPROBE <label> lists this session's tools and calls PROBE_CALLS, writing probe-<label>.json in
  // the pid dir (scripts/personal/e2e/toolCheck.mjs reads it for every kind of bot).
  const probe = /MCPPROBE ([a-z0-9-]+)( \+desktop)?/.exec(ownerText);
  if (probe && !/MCP(?:TOOL|ONCE) /.test(ownerText)) {
    try {
      const report = await mcpProbe(probe[1], probe[2] !== undefined);
      const refused = report.calls.filter((call) => call.outcome === "refused").length;
      const reply = `MCPPROBE ${probe[1]} listed ${report.listed.length} called ${report.calls.length} refused ${refused}`;
      assistant(reply);
      finish(reply, false);
    } catch (err) {
      log(`mcpprobe failed ${err}`);
      assistant(`MCPPROBE ${probe[1]} failed: ${err}`);
      finish("failed", false);
    }
    return;
  }
  // MCPONCE is MCPTOOL that does not run again when its own task resumes: a delegating chat's
  // continuation turn quotes the request, and a fake that repeated the call would delegate again.
  // The candidate list starts with the original one-line greedy match - when that parses it is
  // exactly what every journey has always run, quoted calls in history included. Only when it
  // fails to parse (a prompt that quotes an earlier, truncated call and puts the real instruction
  // further down - QA 1.66.33 F7) are brace-matched candidates tried in order, so a multi-line or
  // later call can still be found. Nothing is ever run that did not parse.
  // Only the owner's message is searched (not the memory block or handoff in front of it).
  const toolCandidates = [];
  // A continuation that quotes an MCPONCE call answers like any other message (1.67.55: it used
  // to report "bad JSON", which pushed flow 12's saved card off screen once the task resumed).
  const onceSkipped = ownerText.includes("MCPONCE ") && ownerText.startsWith("[Task continuation]");
  if (!onceSkipped) {
    const greedy = ownerText.match(/MCP(?:TOOL|ONCE) (\w+) (\{.*\})/);
    if (greedy) toolCandidates.push({ name: greedy[1], json: greedy[2] });
    const trigger = /MCP(?:TOOL|ONCE) (\w+) /g;
    let hit;
    while ((hit = trigger.exec(ownerText)) !== null) {
      const open = ownerText.indexOf("{", hit.index + hit[0].length);
      if (open === -1) continue;
      let depth = 0;
      let inString = false;
      let escaped = false;
      let end = -1;
      for (let at = open; at < ownerText.length; at += 1) {
        const ch = ownerText[at];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') inString = true;
        else if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            end = at;
            break;
          }
        }
      }
      if (end !== -1) {
        // open/end are indices in ownerText, the string the match ran on.
        const json = ownerText.slice(open, end + 1);
        if (!toolCandidates.some((candidate) => candidate.json === json)) {
          toolCandidates.push({ name: hit[1], json });
        }
      }
    }
  }
  if (toolCandidates.length > 0 || (!onceSkipped && /MCP(?:TOOL|ONCE) \w+ \{/.test(ownerText))) {
    const calls = [];
    let lastError;
    let firstName;
    for (const candidate of toolCandidates) {
      firstName ??= candidate.name;
      try {
        // $ENV{NAME} becomes that environment variable's value, so a test can make the bot "type" a
        // key it holds (an env-mode key) into a tool call without the value ever being in the prompt.
        calls.push({
          name: candidate.name,
          args: JSON.parse(
            candidate.json.replace(/\$ENV\{(\w+)\}/g, (_match, name) =>
              JSON.stringify(process.env[name] ?? "").slice(1, -1),
            ),
          ),
        });
      } catch (err) {
        lastError = err;
      }
    }
    if (calls.length === 0) {
      const named = /MCP(?:TOOL|ONCE) (\w+)/.exec(ownerText);
      assistant(`MCPTOOL ${named?.[1] ?? firstName ?? "unknown"} has bad JSON: ${lastError}`);
      finish("failed", false);
      return;
    }
    // Several calls in one owner message all run, in the order they appear, each
    // reported on its own line: a bot may delegate six tasks in the one turn.
    const lines = [];
    for (const entry of calls) {
      let result;
      try {
        result = await mcpCall(entry.name, entry.args);
      } catch (err) {
        log(`mcptool ${entry.name} failed ${err}`);
        assistant(`MCPTOOL ${entry.name} failed: ${err}`);
        finish("failed", false);
        return;
      }
      const body = JSON.stringify(result?.result ?? result?.error ?? result).slice(0, 1500);
      log(`mcptool ${entry.name} ${body}`);
      // A JSON-RPC error (unknown tool, bad params) is a refusal too, not "ok".
      const refused = result?.error !== undefined || result?.result?.isError === true;
      lines.push(`MCPTOOL ${entry.name} ${refused ? "refused" : "ok"}: ${body}`);
    }
    for (const line of lines) assistant(line);
    finish(lines.join("\n"), false);
    return;
  }
  const catFile = text.match(/CATFILE (\S+)/);
  if (catFile) {
    const denied = readDeniedBy(catFile[1]);
    if (denied !== null) {
      log(`catfile denied by ${denied}`);
      assistant(`CATFILE denied by ${denied}`);
    } else {
      let size = -1;
      try {
        size = NodeFS.readFileSync(catFile[1]).length;
      } catch {
        // unreadable: reported below
      }
      log(`catfile read ${size} bytes`);
      assistant(`CATFILE read ${size} bytes`);
    }
    finish("ok", false);
    return;
  }
  // A continuation turn quotes the original request; delegating again there would repeat the
  // delegation on every continuation. A request has no delegation cap (1.66.51), so the fake
  // delegates once per owner turn and the queued tasks wait behind the five running at once.
  const delegate = ownerText.startsWith("[Task continuation]")
    ? null
    : ownerText.match(/DELEGATE:([\w-]+)/);
  if (delegate) {
    mcpCall("delegate_task", {
      targetBot: delegate[1],
      title: "QA 1650 task for " + delegate[1],
      objective: "Reply with the word TASKDONE.",
    }).then(
      (res) => {
        log(`delegate ok ${JSON.stringify(res).slice(0, 300)}`);
        assistant(`Delegated to ${delegate[1]}.`);
        finish("delegated", false);
      },
      (err) => {
        log(`delegate failed ${err}`);
        assistant(`Delegate failed: ${err}`);
        finish("failed", false);
      },
    );
    return;
  }
  if (text.includes("TASKDONE")) {
    assistant("TASKDONE");
    finish("TASKDONE", false);
    return;
  }
  if (text.includes("BADCHOICES")) {
    assistant(`Pick one:\n\n${fence}choices\nOnly one option\n${fence}`);
    finish("ok", false);
    return;
  }
  if (text.includes("CHOICESBUSY")) {
    assistant(`Deploy now or wait?

${fence}choices
Deploy now
Wait for QA
${fence}`);
    setTimeout(() => finish("ok", false), Number(process.env.BUSY_SECONDS ?? 12) * 1000);
    return;
  }
  if (text.includes("CHOICES")) {
    assistant(
      `Ready to ship the release?\n\n${fence}choices\nYes, ship it\nNot yet\nShow me the diff first\n${fence}`,
    );
    finish("ok", false);
    return;
  }
  if (text.includes("QUIET")) {
    const seconds = Number(process.env.QUIET_SECONDS ?? 150);
    const stream = (event) =>
      out({
        type: "stream_event",
        event,
        parent_tool_use_id: null,
        uuid: NodeCrypto.randomUUID(),
        session_id: sessionId,
      });
    const full = (id, content, stop) =>
      out({
        type: "assistant",
        session_id: sessionId,
        uuid: NodeCrypto.randomUUID(),
        parent_tool_use_id: null,
        message: {
          id,
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-5",
          content,
          stop_reason: stop,
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      });
    const start = (id) =>
      stream({
        type: "message_start",
        message: {
          id,
          type: "message",
          role: "assistant",
          content: [],
          model: "claude-sonnet-5-5",
          stop_reason: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      });
    // Like the real SDK: the text streams in, then the whole message lands.
    const first = `msg_${NodeCrypto.randomUUID()}`;
    start(first);
    stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    stream({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Starting a long step." },
    });
    stream({ type: "content_block_stop", index: 0 });
    full(first, [{ type: "text", text: "Starting a long step." }], null);
    log(`quiet for ${seconds}s`);
    // Then nothing at all for QUIET_SECONDS. After it the provider works again (a tool step), keeps going, then answers.
    setTimeout(() => {
      const second = `msg_${NodeCrypto.randomUUID()}`;
      const toolId = `toolu_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
      start(second);
      stream({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: toolId, name: "Bash", input: {} },
      });
      stream({
        type: "content_block_delta",
        index: 0,
        delta: {
          type: "input_json_delta",
          partial_json: JSON.stringify({ command: "echo still here", description: "Check in" }),
        },
      });
      stream({ type: "content_block_stop", index: 0 });
      full(
        second,
        [
          {
            type: "tool_use",
            id: toolId,
            name: "Bash",
            input: { command: "echo still here", description: "Check in" },
          },
        ],
        "tool_use",
      );
      setTimeout(() => {
        const third = `msg_${NodeCrypto.randomUUID()}`;
        start(third);
        stream({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        });
        stream({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Back again. The long step is done." },
        });
        stream({ type: "content_block_stop", index: 0 });
        full(third, [{ type: "text", text: "Back again. The long step is done." }], "end_turn");
        finish("ok", false);
      }, 25_000);
    }, seconds * 1000);
    return;
  }
  if (text.includes("SAFETYQ")) {
    safetyRequest = `safety-${NodeCrypto.randomUUID()}`;
    out({
      type: "control_request",
      request_id: safetyRequest,
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        tool_use_id: `toolu_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 20)}`,
        input: {
          command:
            "AD=/opt/agent-device; for f in $(ls /tmp/qa-shots); do $AD snapshot -i > /tmp/qa-shots/$f.txt; done; pgrep -a 'qemu-system|netsimd'; echo exit=$?",
          description: "Snapshot the QA screens",
        },
        decision_reason:
          "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal.",
      },
    });
    return;
  }
  if (text.includes("ASKQ")) {
    askRequest = `ask-${NodeCrypto.randomUUID()}`;
    out({
      type: "control_request",
      request_id: askRequest,
      request: {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        tool_use_id: `toolu_${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 20)}`,
        input: {
          questions: [
            {
              question: "Which environment should I deploy to?",
              header: "Deploy",
              multiSelect: false,
              options: [
                { label: "Staging", description: "The safe one" },
                { label: "Production", description: "The real one" },
              ],
            },
          ],
        },
      },
    });
    return;
  }
  assistant(`Got it.${quote ? `\nI received this quote with your message: ${quote}` : ""}`);
  const lateMs = Number(flag("late-result"));
  if (lateMs > 0) setTimeout(() => finish("ok", false), lateMs);
  else finish("ok", false);
});
setInterval(() => {}, 60_000);
