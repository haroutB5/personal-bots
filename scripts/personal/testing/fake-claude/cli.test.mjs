// Tests for the fake Claude CLI's trigger parsing (test tool only; never a real account).
// Run: node --test scripts/personal/testing/fake-claude/cli.test.mjs
// A stub MCP server records every tools/call; prompts go in as stream-json lines like the SDK sends them.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
// The real header and footer the server writes (apps/server/src/personal/memory/memoryBlock.ts,
// apps/server/src/personal/sessionHandoff.ts), abridged after the part the fake matches.
const MEMORY_HEADER =
  "Known facts (from memory), added by the app; the user did not type them. When these disagree with something else, the order is: ...";
const HANDOFF_HEADER =
  "Earlier in this chat (carried over from a previous session that could not be continued; the owner can see all of it, so do not repeat it back):";
const HANDOFF_FOOTER = "End of earlier messages. The owner's new message follows.";

let server;
let calls = [];
let pidDir;
let cli;
let pending = null;
const taskFrames = [];

NodeTest.before(async () => {
  server = NodeHttp.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const msg = JSON.parse(body);
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const reply = (payload) => {
        res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": "stub" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...payload }));
      };
      if (msg.method === "initialize")
        return reply({ result: { protocolVersion: "2025-06-18", capabilities: {} } });
      if (msg.method === "tools/list")
        return reply({
          result: {
            tools: ["list_bots", "computer_screenshot", "computer_click"].map((name) => ({
              name,
              inputSchema: { type: "object" },
            })),
          },
        });
      calls.push(msg.params);
      if (msg.params.name === "computer_screenshot")
        return reply({
          result: {
            content: [
              { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
              { type: "text", text: "1920x1080" },
            ],
          },
        });
      if (msg.params.name === "bad_tool")
        return reply({ error: { code: -32602, message: "Unknown tool: bad_tool" } });
      if (msg.params.name === "refuse_tool")
        return reply({
          result: { isError: true, content: [{ type: "text", text: "not allowed" }] },
        });
      return reply({ result: { content: [{ type: "text", text: "done" }] } });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  pidDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fake-cli-test-"));
  cli = NodeChildProcess.spawn(
    process.execPath,
    [
      NodePath.join(here, "cli.js"),
      "--mcp-config",
      JSON.stringify({ mcpServers: { "t3-code": { url, headers: {} } } }),
    ],
    { env: { ...process.env, FAKE_CLAUDE_PID_DIR: pidDir }, stdio: ["pipe", "pipe", "inherit"] },
  );
  const texts = [];
  NodeReadline.createInterface({ input: cli.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.type === "system" && msg.subtype?.startsWith("task_")) taskFrames.push(msg);
    if (msg.type === "assistant")
      texts.push(msg.message.content.map((part) => part.text ?? "").join(""));
    if (msg.type === "result" && pending) {
      const done = pending;
      pending = null;
      done(texts.splice(0).join("\n"));
    }
  });
});

NodeTest.after(async () => {
  cli.stdin.end();
  if (cli.exitCode === null) {
    const exited = new Promise((resolve) => cli.once("exit", resolve));
    cli.kill();
    await exited;
  }
  await new Promise((resolve) => server.close(resolve));
  const resolved = NodePath.resolve(pidDir);
  NodeAssert.equal(NodePath.dirname(resolved), NodePath.resolve(NodeOS.tmpdir()));
  NodeFS.rmSync(resolved, { recursive: true, force: true });
});

// Sends one prompt and resolves with the turn's assistant text once its result arrives.
function prompt(content) {
  calls = [];
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`no result for ${content.slice(0, 60)}`)),
      10000,
    );
    pending = (text) => {
      clearTimeout(timer);
      resolve(text);
    };
    cli.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n");
  });
}
const memoryBlock = (...lines) => [MEMORY_HEADER, ...lines].join("\n");

NodeTest.test(
  "MCPTOOL quoted in a memory task summary is not run; the owner's own message is",
  async () => {
    const memory = memoryBlock(
      "- [preference] [2026-10-01 · aaaa1111] Dark mode only.",
      '- [task summary] [2026-10-14 · bbbb2222] Ran MCPTOOL ok_tool {"from":"memory"} and it worked.',
    );
    const quiet = await prompt(`${memory}\n\nhello there`);
    NodeAssert.equal(calls.length, 0, "nothing from the memory block runs");
    NodeAssert.match(quiet, /Got it\./);

    const run = await prompt(`${memory}\n\nMCPTOOL ok_tool {"from":"owner"}`);
    NodeAssert.deepEqual(calls, [{ name: "ok_tool", arguments: { from: "owner" } }]);
    NodeAssert.match(run, /^MCPTOOL ok_tool ok: /);
  },
);

NodeTest.test("calls in a chat handoff are not run either", async () => {
  const handoff = [
    HANDOFF_HEADER,
    'Owner: MCPTOOL ok_tool {"from":"handoff"}',
    "Owner: DELEGATE:bot-old",
    "You: Done.",
    HANDOFF_FOOTER,
  ].join("\n");
  const memory = memoryBlock("- [preference] [2026-10-01 · aaaa1111] Dark mode only.");
  await prompt(`${handoff}\n\n${memory}\n\nwhat next`);
  NodeAssert.equal(calls.length, 0);
  // Handoff without a memory block.
  await prompt(`${handoff}\n\nMCPTOOL ok_tool {"from":"owner"}`);
  NodeAssert.deepEqual(calls, [{ name: "ok_tool", arguments: { from: "owner" } }]);
});

NodeTest.test("MCPONCE runs once; its task's continuation answers without a call", async () => {
  const call = 'MCPONCE ok_tool {"from":"owner"}';
  const first = await prompt(call);
  NodeAssert.deepEqual(calls, [{ name: "ok_tool", arguments: { from: "owner" } }]);
  NodeAssert.match(first, /^MCPTOOL ok_tool ok: /);
  const continuation = [
    "[Task continuation]",
    "Secret QA_KEY is now saved.",
    "Continue the task below.",
    `Title: ${call.slice(0, 40)}`,
    `Objective:\n${call}`,
  ].join("\n\n");
  const reply = await prompt(continuation);
  NodeAssert.equal(calls.length, 0, "no second call");
  NodeAssert.doesNotMatch(reply, /bad JSON/);
  NodeAssert.match(reply, /Got it\./);
});

NodeTest.test(
  "a lead's continuation behind its open projects runs neither MCPONCE nor DELEGATE again",
  async () => {
    // The shape the server sends a lead with an open goal (ContextHandoffDelivery.ts
    // withInlineContext): context, a blank line, "User message:", then the continuation.
    // 1.67.70 QA flow 14: the fake delegated BGSTART a second time here.
    const call = 'MCPONCE ok_tool {"from":"owner"}';
    const projects = [
      "Open projects (yours, kept with update_project):",
      "- QA background build: step 1 of 1 (QA background build); no estimate; quiet 1 min",
    ].join("\n");
    const continuation = [
      "[Task continuation] Your delegated tasks have finished. Their results:",
      "### QA background build (cancelled)\nTask cancelled: Cancelled.",
      "Project QA background build: update its steps and estimate with update_project.",
      "Continue the task below with these results and give your final answer.",
      `Title: ${call.slice(0, 40)}`,
      `Objective:\n${call}\nPlease DELEGATE:bot-a now`,
    ].join("\n\n");
    const reply = await prompt(`${projects}\n\nUser message:\n${continuation}`);
    NodeAssert.equal(calls.length, 0, "no second call and no second delegation");
    NodeAssert.doesNotMatch(reply, /bad JSON|Delegated to/);
    NodeAssert.match(reply, /Got it\./);
    // With a handoff and the memory block in the context too.
    const handoff = [HANDOFF_HEADER, "Owner: hello", "You: Hi.", HANDOFF_FOOTER].join("\n");
    const memory = memoryBlock("- [preference] [2026-10-01 · aaaa1111] Dark mode only.");
    await prompt(`${handoff}\n\n${projects}\n\n${memory}\n\nUser message:\n${continuation}`);
    NodeAssert.equal(calls.length, 0);
    // A call quoted in memory stays quiet behind the label as well.
    await prompt(
      `${memoryBlock('- [task summary] [2026-10-14 · bbbb2222] Ran MCPTOOL ok_tool {"from":"memory"}.')}\n\nUser message:\nhello there`,
    );
    NodeAssert.equal(calls.length, 0);
    // The owner's own message behind the same context still runs.
    const run = await prompt(`${projects}\n\nUser message:\n${call}`);
    NodeAssert.deepEqual(calls, [{ name: "ok_tool", arguments: { from: "owner" } }]);
    NodeAssert.match(run, /^MCPTOOL ok_tool ok: /);
  },
);

NodeTest.test(
  "DELEGATE runs on the owner's prompt but not on a [Task continuation] that quotes it",
  async () => {
    const first = await prompt("Please DELEGATE:bot-a now");
    NodeAssert.equal(calls.length, 1);
    NodeAssert.equal(calls[0].name, "delegate_task");
    NodeAssert.equal(calls[0].arguments.targetBot, "bot-a");
    NodeAssert.match(first, /Delegated to bot-a\./);

    const continuation = [
      "[Task continuation] Your delegated tasks have finished. Their results:",
      "### QA 1650 task for bot-a (completed)\nTASKDONE",
      "Continue the task below with these results and give your final answer.",
      "Please DELEGATE:bot-a now",
    ].join("\n\n");
    await prompt(continuation);
    NodeAssert.equal(calls.length, 0, "no second delegation");
    // Also when the memory block comes first.
    await prompt(
      `${memoryBlock("- [preference] [2026-10-01 · aaaa1111] Dark mode only.")}\n\n${continuation}`,
    );
    NodeAssert.equal(calls.length, 0);
    // A DELEGATE quoted only in memory does not run.
    await prompt(
      `${memoryBlock("- [task summary] [2026-10-14 · cccc3333] Sent DELEGATE:bot-b earlier.")}\n\nstatus?`,
    );
    NodeAssert.equal(calls.length, 0);
  },
);

NodeTest.test(
  "a JSON-RPC error is labelled refused, an isError result refused, a normal result ok",
  async () => {
    NodeAssert.match(
      await prompt("MCPTOOL bad_tool {}"),
      /^MCPTOOL bad_tool refused: \{"code":-32602/,
    );
    NodeAssert.match(await prompt("MCPTOOL refuse_tool {}"), /^MCPTOOL refuse_tool refused: /);
    NodeAssert.match(await prompt("MCPTOOL ok_tool {}"), /^MCPTOOL ok_tool ok: /);
  },
);

NodeTest.test(
  "several MCPTOOL calls after a memory block that quotes a cut-off call all run",
  async () => {
    // QA 1.66.96 repro: the memory task summary quotes a call that was cut off
    // mid-JSON, so the one-line greedy match fails and the brace-matched path
    // runs. That path used offsets into the owner's message to slice the whole
    // prompt (memory block included), so every call came out as bad JSON.
    const memory = memoryBlock(
      '- [task summary] [2026-10-26 · 3301dd42] Task "MCPTOOL delegate_task {"targetBot":"Researcher","objective":"$ENV{SV} Baseline j"',
    );
    const run = await prompt(
      `${memory}\n\nMCPTOOL ok_tool {"n":1} MCPTOOL ok_tool {"n":2} MCPTOOL ok_tool {"n":3}`,
    );
    NodeAssert.deepEqual(
      calls.map((call) => call.arguments),
      [{ n: 1 }, { n: 2 }, { n: 3 }],
    );
    NodeAssert.match(run, /^MCPTOOL ok_tool ok: /);
  },
);

NodeTest.test("several MCPTOOL calls in one owner message all run, in order", async () => {
  const run = await prompt('MCPTOOL first_tool {"n":1}\nMCPTOOL second_tool {"n":2}');
  NodeAssert.deepEqual(
    calls.map((call) => call.name),
    ["first_tool", "second_tool"],
  );
  NodeAssert.deepEqual(
    calls.map((call) => call.arguments),
    [{ n: 1 }, { n: 2 }],
  );
  NodeAssert.match(run, /^MCPTOOL first_tool ok: /);
  NodeAssert.match(run, /MCPTOOL second_tool ok: /);
  // One bad call among good ones still runs the good ones and reports the bad one.
  const mixed = await prompt('MCPTOOL ok_tool {"n":1}\nMCPTOOL bad_tool {}');
  NodeAssert.equal(calls.length, 2);
  NodeAssert.match(mixed, /^MCPTOOL ok_tool ok: /);
  NodeAssert.match(mixed, /MCPTOOL bad_tool refused: \{"code":-32602/);
});

// The SDK names its span sdk_mcp_set_servers but sends the control request as subtype
// mcp_set_servers (claude-agent-sdk 0.3.322 sdk.mjs: s.request({subtype:"mcp_set_servers",...})).
NodeTest.test("answers mcp_set_servers with an errors map the SDK can read", async (t) => {
  const child = NodeChildProcess.spawn(process.execPath, [NodePath.join(here, "cli.js")], {
    env: { ...process.env, FAKE_CLAUDE_PID_DIR: pidDir },
    stdio: ["pipe", "pipe", "inherit"],
  });
  // Stop the child even when an assertion fails: a live child (it keeps a timer) kept the
  // whole test file from exiting, so a failure here used to look like a hang.
  t.after(() => {
    child.stdin.end();
    child.kill();
  });
  const lines = NodeReadline.createInterface({ input: child.stdout });
  const ask = (id, servers) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no control response for ${id}`)), 10000);
      lines.on("line", (raw) => {
        const message = JSON.parse(raw);
        if (message.type === "control_response" && message.response?.request_id === id) {
          clearTimeout(timer);
          resolve(message.response);
        }
      });
      child.stdin.write(
        JSON.stringify({
          type: "control_request",
          request_id: id,
          request: { subtype: "mcp_set_servers", servers },
        }) + "\n",
      );
    });
  NodeAssert.deepEqual(await ask("mcp-set-1", {}), {
    subtype: "success",
    request_id: "mcp-set-1",
    response: { added: [], removed: [], errors: {} },
  });
  NodeAssert.deepEqual(
    await ask("mcp-set-2", { "t3-code": { type: "http", url: "http://127.0.0.1:1/mcp" } }),
    {
      subtype: "success",
      request_id: "mcp-set-2",
      response: { added: ["t3-code"], removed: [], errors: {} },
    },
  );
});

NodeTest.test("BGSTART leaves a background task running and BGEND ends it", async () => {
  taskFrames.length = 0;
  NodeAssert.match(await prompt("BGSTART"), /^BGSTART running bg-fake/);
  NodeAssert.deepEqual(
    taskFrames.map((frame) => [frame.subtype, frame.task_id, frame.is_backgrounded]),
    [["task_started", "bg-fake", true]],
  );
  taskFrames.length = 0;
  NodeAssert.match(await prompt("BGEND"), /^BGEND ended bg-fake/);
  NodeAssert.deepEqual(
    taskFrames.map((frame) => [frame.subtype, frame.task_id, frame.status]),
    [["task_notification", "bg-fake", "completed"]],
  );
});

NodeTest.test(
  "HELPERS<n> starts two model-less helpers, then wakes itself with their reports",
  async () => {
    taskFrames.length = 0;
    NodeAssert.match((await prompt("HELPERS1")).trim(), /^HELPERS started 2 helpers/);
    NodeAssert.deepEqual(
      taskFrames.map((frame) => [frame.subtype, frame.task_type, frame.is_backgrounded]),
      [
        ["task_started", "local_agent", true],
        ["task_started", "local_agent", true],
      ],
    );
    const started = taskFrames.map((frame) => frame.task_id);
    taskFrames.length = 0;
    // Nothing is sent: the CLI wakes on its own once both helpers finish.
    const wake = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no wake turn")), 10000);
      pending = (text) => {
        clearTimeout(timer);
        resolve(text);
      };
    });
    NodeAssert.match(wake, /^HELPERS done: both helpers reported back/);
    NodeAssert.deepEqual(
      taskFrames.map((frame) => [frame.subtype, frame.task_id, frame.status]),
      started.map((id) => ["task_notification", id, "completed"]),
    );
  },
);

NodeTest.test("VIDEOLINK links the video it is given as a markdown file link", async () => {
  const reply = await prompt("VIDEOLINK /home/h/qa/closecall-in-near-baseline.mp4");
  NodeAssert.equal(
    reply,
    "The replay is ready: [closecall-in-near-baseline.mp4](/home/h/qa/closecall-in-near-baseline.mp4). Tap it to play.",
  );
});

NodeTest.test("LATEQ<n> answers nothing at first, then asks a choices question", async () => {
  const reply = await prompt("LATEQ1");
  NodeAssert.match(reply, /Which build should go out tonight\?/);
  NodeAssert.match(reply, /```choices\nShip it\nHold it\n```/);
});

NodeTest.test("MCPPROBE leaves the desktop alone unless asked for +desktop", async () => {
  const text = await prompt("MCPPROBE plain");
  NodeAssert.equal(text, "MCPPROBE plain listed 3 called 1 refused 0");
  NodeAssert.deepEqual(
    calls.map((call) => call.name),
    ["list_bots"],
  );
});

NodeTest.test(
  "MCPPROBE calls only its harmless read-only tools and reports no image data",
  async () => {
    const text = await prompt("MCPPROBE member +desktop");
    NodeAssert.equal(text, "MCPPROBE member listed 3 called 2 refused 0");
    NodeAssert.deepEqual(
      calls.map((call) => call.name),
      ["list_bots", "computer_screenshot"],
    );
    const report = JSON.parse(
      NodeFS.readFileSync(NodePath.join(pidDir, "probe-member.json"), "utf8"),
    );
    NodeAssert.deepEqual(
      report.listed.map((tool) => tool.name),
      ["list_bots", "computer_screenshot", "computer_click"],
    );
    const screenshot = report.calls.find((call) => call.name === "computer_screenshot");
    NodeAssert.equal(screenshot.images, 1);
    NodeAssert.equal(screenshot.text, JSON.stringify("1920x1080"));
    NodeAssert.ok(!JSON.stringify(report).includes("aGVsbG8="));
  },
);

NodeTest.test("LONGPLAIN and LONGREPLY stream one long answer over the seconds asked", async () => {
  const startedAt = Date.now();
  const plain = await prompt("LONGPLAIN1");
  NodeAssert.ok(Date.now() - startedAt >= 900, "paced, not all at once");
  NodeAssert.match(plain, /^Paragraph 1 of the long reply\./);
  NodeAssert.match(plain, /End of the long reply\.$/);
  NodeAssert.ok(plain.length > 5000);

  const withTool = await prompt("LONGREPLY1");
  // The in-between line, the Bash step (no text), then the answer.
  NodeAssert.match(withTool, /^Checking the build first\.\n\nParagraph 1/);
  NodeAssert.match(withTool, /End of the long reply\.$/);

  // A tag tells one answer from another.
  const tagged = await prompt("LONGPLAIN1 t2");
  NodeAssert.match(tagged, /^Paragraph 1 of the long reply\. \[t2\] /);
  NodeAssert.match(tagged, /End of the long reply\. \[t2\]$/);
});

NodeTest.test(
  "the late-result flag holds the end of a plain turn back, not its answer",
  async () => {
    const file = NodePath.join(pidDir, "late-result");
    NodeFS.writeFileSync(file, "600\n");
    const startedAt = Date.now();
    const turn = prompt("hello");
    let answeredAt = 0;
    const onData = (chunk) => {
      if (answeredAt === 0 && String(chunk).includes("Got it.")) answeredAt = Date.now();
    };
    cli.stdout.on("data", onData);
    try {
      NodeAssert.equal(await turn, "Got it.");
    } finally {
      cli.stdout.off("data", onData);
      NodeFS.rmSync(file);
    }
    NodeAssert.ok(Date.now() - startedAt >= 590, "the result waits");
    NodeAssert.ok(answeredAt > 0 && Date.now() - answeredAt >= 500, "the answer does not");
    NodeAssert.equal(await prompt("hello"), "Got it.");
  },
);
