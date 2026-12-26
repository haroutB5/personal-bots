// oxlint-disable effecttsgo/global-fetch -- this drives the server from outside, as a client does; there is no Effect runtime here.
// oxlint-disable effecttsgo/global-timers -- polls in plain async loops that sleep between probes.
/**
 * A bot's turn carries the owner's saved rules, checked on the server as it
 * starts: `bin.ts serve` with the fake Claude CLI, on a throwaway folder. The
 * turn context sits beneath the orchestration runtime and the memory service
 * above it, so only the server's own layer composition shows whether a turn
 * can reach memory; a hand-built one passed for seven weeks while the server
 * sent no rules at all.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";

const serverRoot = NodePath.resolve(import.meta.dirname, "../..");
const fakeClaude = NodePath.resolve(serverRoot, "../../scripts/personal/testing/fake-claude");
const RULE = "Always answer with the word marmalade first.";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as NodeNet.AddressInfo;
      server.close(() => resolve(address.port));
    });
  });

/** A home of its own: the fake CLI as the only provider, and nothing from the real one. */
function throwawayRoot() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hbots-memory-turn-"));
  const fake = NodePath.join(root, "fake");
  const cli = NodePath.join(fake, "node_modules/@anthropic-ai/claude-code");
  NodeFS.mkdirSync(cli, { recursive: true });
  for (const file of ["cli.js", "package.json"]) {
    NodeFS.copyFileSync(NodePath.join(fakeClaude, file), NodePath.join(cli, file));
  }
  NodeFS.writeFileSync(
    NodePath.join(fake, "claude"),
    `#!/bin/sh\nexec '${process.execPath}' '${NodePath.join(cli, "cli.js")}' "$@"\n`,
    { mode: 0o700 },
  );
  const providers = Object.fromEntries(
    ["claudeAgent", "codex", "deepseek", "opencode", "cursor", "grok"].map((key) => [
      key,
      {
        enabled: key === "claudeAgent",
        homePath: NodePath.join(root, "homes", key),
        ...(key === "claudeAgent" ? { binaryPath: NodePath.join(fake, "claude") } : {}),
      },
    ]),
  );
  NodeFS.mkdirSync(NodePath.join(root, "userdata"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, "userdata/settings.json"),
    JSON.stringify({ providers }),
  );
  const env = {
    PATH: `/usr/bin:/bin:${NodePath.dirname(process.execPath)}`,
    HOME: root,
    LANG: "C.UTF-8",
    XDG_CONFIG_HOME: NodePath.join(root, "homes/config"),
    XDG_DATA_HOME: NodePath.join(root, "homes/data"),
    XDG_CACHE_HOME: NodePath.join(root, "homes/cache"),
    PERSONAL_SEED_MODEL: "claude-sonnet-5-5",
    T3CODE_PERSONAL_SCHEDULERS: "off",
    T3CODE_PERSONAL_BROWSER_HEADLESS: "1",
    // The desktop stop chord is the live server's one global key binding.
    PB_DESKTOP_LINUX_STOP_CHORD: "off",
    T3CODE_AUTO_CONNECT: "false",
    T3CODE_TELEMETRY_ENABLED: "false",
    FAKE_CLAUDE_PID_DIR: NodePath.join(root, "fake-pids"),
  };
  return { root, env };
}

async function startServer() {
  const { root, env } = throwawayRoot();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const bin = NodePath.join(serverRoot, "src/bin.ts");
  let log = "";
  const server = NodeChildProcess.spawn(
    process.execPath,
    [bin, "serve", "--base-dir", root, "--host", "127.0.0.1", "--port", `${port}`, "--no-browser"],
    { cwd: root, env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  const keep = (chunk: Buffer) => {
    log = (log + chunk.toString()).slice(-40_000);
  };
  server.stdout.on("data", keep);
  server.stderr.on("data", keep);
  const stop = async () => {
    const exited = new Promise((resolve) => server.once("exit", resolve));
    if (server.exitCode === null && server.signalCode === null) {
      try {
        process.kill(-server.pid!, "SIGTERM");
      } catch {}
      await Promise.race([exited, sleep(5_000)]);
      try {
        process.kill(-server.pid!, "SIGKILL");
      } catch {}
    }
    NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  };

  try {
    for (let attempt = 0; ; attempt++) {
      try {
        if ((await fetch(`${base}/.well-known/t3/environment`)).ok) break;
      } catch {}
      if (attempt > 300 || server.exitCode !== null) throw new Error("server did not listen");
      await sleep(200);
    }
    const paired = NodeChildProcess.execFileSync(
      process.execPath,
      [bin, "pair", "--base-dir", root, "--ttl", "15m"],
      { cwd: root, env, encoding: "utf8" },
    );
    const token = /^\s*Token:\s*(\S+)/m.exec(paired)![1]!;
    const tokenResponse = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: token,
        subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      }),
    });
    const { access_token } = (await tokenResponse.json()) as { access_token: string };
    const headers = {
      authorization: `Bearer ${access_token}`,
      "x-t3-orchestration-protocol": "2",
    };
    const ticket = (await (
      await fetch(`${base}/api/auth/websocket-ticket/rpc`, { method: "POST", headers })
    ).json()) as { ticket: string };
    const socket = new WebSocket(
      `ws://127.0.0.1:${port}/ws?wsTicket=${ticket.ticket}&orchestrationProtocol=2`,
    );
    const waiting = new Map<string, (exit: { _tag: string; value?: unknown }) => void>();
    let next = 1;
    socket.addEventListener("message", (event) => {
      for (const message of [JSON.parse(String(event.data))].flat()) {
        if (message._tag === "Exit") waiting.get(message.requestId)?.(message.exit);
        if (message._tag === "Ping") socket.send(JSON.stringify({ _tag: "Pong" }));
      }
    });
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", reject, { once: true });
    });
    const call = async <A>(tag: string, payload: unknown): Promise<A> => {
      const id = String(next++);
      const exit = await new Promise<{ _tag: string; value?: unknown }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${tag} timed out`)), 30_000);
        waiting.set(id, (value) => {
          clearTimeout(timer);
          resolve(value);
        });
        socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
      });
      if (exit._tag !== "Success") {
        throw new Error(`${tag} failed ${JSON.stringify(exit).slice(0, 600)}`);
      }
      return exit.value as A;
    };

    /** Sends one owner message and waits for its run to end. */
    const send = async (threadId: string, text: string, expected = "completed") => {
      await call("orchestration.dispatchCommand", {
        type: "message.dispatch",
        commandId: NodeCrypto.randomUUID(),
        threadId,
        messageId: NodeCrypto.randomUUID(),
        text,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
      });
      for (let attempt = 0; attempt < 300; attempt++) {
        await sleep(200);
        const response = await fetch(
          `${base}/api/orchestration/threads/${threadId}?orchestrationProtocol=2`,
          { headers },
        );
        const body = await response.text();
        if (!response.ok || !body) continue;
        const snapshot = JSON.parse(body);
        const projection = snapshot.projection ?? snapshot.snapshot?.projection ?? snapshot;
        const runs: Array<{ status: string }> = projection.runs ?? [];
        const ended = ["completed", "failed", "interrupted", "cancelled"];
        if (runs.length > 0 && runs.every((run) => ended.includes(run.status))) {
          expect(runs.at(-1)?.status).toBe(expected);
          return;
        }
      }
      throw new Error("run did not finish");
    };

    const openChat = async () => {
      let bots: Array<{ botId: string }> = [];
      for (let attempt = 0; attempt < 100 && bots.length === 0; attempt++) {
        bots = (await call<{ bots: Array<{ botId: string }> }>("personalBots.list", {})).bots;
        if (bots.length === 0) await sleep(200);
      }
      const threadId = NodeCrypto.randomUUID();
      await call("personalBots.createThread", { botId: bots[0]!.botId, threadId });
      return threadId;
    };

    /** The last thing the fake CLI was sent that holds `text`. */
    const promptHolding = (text: string) => {
      const dir = NodePath.join(root, "fake-pids/sessions");
      return NodeFS.readdirSync(dir)
        .flatMap((file) =>
          NodeFS.readFileSync(NodePath.join(dir, file), "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as string),
        )
        .findLast((prompt) => prompt.includes(text));
    };

    const write = (sql: string, ...params: Array<string>) => {
      const database = new NodeSqlite.DatabaseSync(NodePath.join(root, "userdata/statev2.sqlite"));
      try {
        database.exec("PRAGMA busy_timeout = 5000");
        database.prepare(sql).run(...params);
      } finally {
        database.close();
      }
    };

    const query = (sql: string, ...params: Array<string>) => {
      const database = new NodeSqlite.DatabaseSync(NodePath.join(root, "userdata/statev2.sqlite"), {
        readOnly: true,
      });
      try {
        return database.prepare(sql).all(...params);
      } finally {
        database.close();
      }
    };

    /** Releases the chat's provider session, as two idle minutes do. */
    const release = async (threadId: string) => {
      const session = query(
        `SELECT provider_session_id AS id FROM orchestration_v2_projection_provider_threads
         WHERE thread_id = ?`,
        threadId,
      )[0]!.id as string;
      await call("orchestration.dispatchCommand", {
        type: "provider-session.detach",
        commandId: NodeCrypto.randomUUID(),
        threadId,
        providerSessionId: session,
      });
      const open = () =>
        query(
          `SELECT status FROM orchestration_v2_projection_provider_sessions
           WHERE provider_session_id = ? AND status NOT IN ('stopped', 'error')`,
          session,
        );
      for (let attempt = 0; attempt < 100 && open().length > 0; attempt++) await sleep(100);
      expect(open()).toEqual([]);
    };

    /** Writes the transcript the real CLI keeps, without which a session cannot be resumed. */
    const keepTranscript = (threadId: string) => {
      const native = query(
        `SELECT json_extract(payload_json, '$.nativeThreadRef.nativeId') AS id
         FROM orchestration_v2_projection_provider_threads WHERE thread_id = ?`,
        threadId,
      )[0]!.id as string;
      const project = NodePath.join(root, "homes/claudeAgent/projects/test");
      NodeFS.mkdirSync(project, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(project, `${native}.jsonl`),
        `${JSON.stringify({ type: "user", message: { role: "user", content: "hello" } })}\n`,
      );
    };

    return {
      release,
      keepTranscript,
      write,
      openChat,
      send,
      promptHolding,
      query,
      log: () => log,
      stop: async () => {
        socket.close();
        await stop();
      },
    };
  } catch (error) {
    await stop();
    throw new Error(`${String(error)}\n${log.slice(-4_000)}`, { cause: error });
  }
}

// The fake CLI is a shell script, and the server's process group is stopped with a signal.
describe.skipIf(process.platform === "win32")("a bot turn on the running server", () => {
  let server: Awaited<ReturnType<typeof startServer>>;
  beforeAll(async () => {
    server = await startServer();
  });
  afterAll(async () => {
    await server?.stop();
  });

  it("holds the saved rules and records what it used", async () => {
    const teaching = await server.openChat();
    await server.send(
      teaching,
      `MCPTOOL save_memory ${JSON.stringify({
        kind: "preference",
        content: RULE,
        userRequest: RULE,
      })}`,
    );
    expect(
      server.query("SELECT content FROM personal_memory WHERE kind = 'preference'"),
    ).toContainEqual({ content: RULE });

    const chat = await server.openChat();
    await server.send(chat, "what should you do?");
    const prompt = server.promptHolding("what should you do?");
    expect(prompt).toContain("Known facts (from memory)");
    expect(prompt).toContain(RULE);
    expect(
      server.query("SELECT thread_id FROM personal_memory_usage WHERE thread_id = ?", chat),
    ).not.toEqual([]);

    // The session now holds the list, from its very first turn: the next turn only reminds.
    await server.send(chat, "and after that?");
    const second = server.promptHolding("and after that?");
    expect(second).toContain("saved preferences listed earlier in this chat still apply unchanged");
    expect(second).not.toContain(RULE);
  });

  /** Saves one more rule the way an owner does: told to a bot in another chat. */
  const teach = async (content: string) => {
    const chat = await server.openChat();
    await server.send(
      chat,
      `MCPTOOL save_memory ${JSON.stringify({ kind: "preference", content, userRequest: content })}`,
    );
  };

  it("sends the list again after a first message whose prompt left it out", async () => {
    const chat = await server.openChat();
    // A slash command goes to the CLI as typed, so nothing is put around it.
    await server.send(chat, "/speedoptimiser slash-first-marker");
    expect(server.promptHolding("slash-first-marker")).not.toContain(RULE);
    await server.send(chat, "second-turn-marker please");
    expect(server.promptHolding("second-turn-marker")).toContain(RULE);
  });

  it("sends a rule saved during background work after the provider wakes the bot", async () => {
    const chat = await server.openChat();
    await server.send(chat, "HELPERS8");
    const added = "Always finish every answer with the word kumquat.";
    await teach(added);
    // The wake turn sends no prompt of its own.
    const runs = () =>
      server.query("SELECT status FROM orchestration_v2_projection_runs WHERE thread_id = ?", chat);
    for (let attempt = 0; attempt < 300; attempt++) {
      if (runs().length > 1 && runs().every((run) => run.status === "completed")) break;
      await sleep(200);
    }
    expect(runs().length).toBeGreaterThan(1);
    await server.send(chat, "after-wake-marker");
    expect(server.promptHolding("after-wake-marker")).toContain(added);
  });

  it("sends the list again to the thread that replaces a broken one", async () => {
    const chat = await server.openChat();
    await server.send(chat, "before-broken-marker");
    server.write(
      `UPDATE orchestration_v2_projection_provider_threads
       SET status = 'error', payload_json = json_set(payload_json, '$.status', 'error')
       WHERE thread_id = ?`,
      chat,
    );
    await server.send(chat, "after-broken-marker");
    expect(server.promptHolding("after-broken-marker")).toContain(RULE);
  });

  const REMINDER = "saved preferences listed earlier in this chat still apply unchanged";

  it("only reminds a chat whose released session resumes the same thread", async () => {
    const chat = await server.openChat();
    await server.send(chat, "before-release-marker");
    server.keepTranscript(chat);
    await server.release(chat);
    await server.send(chat, "after-release-marker");
    const prompt = server.promptHolding("after-release-marker");
    expect(prompt).toContain(REMINDER);
    expect(prompt).not.toContain(RULE);
  });

  it("sends the list to the new thread when a released one cannot be resumed", async () => {
    const chat = await server.openChat();
    await server.send(chat, "before-loss-marker");
    await server.release(chat);
    await server.send(chat, "lost-marker");
    expect(server.promptHolding("lost-marker")).toContain(RULE);
    await server.send(chat, "after-loss-marker");
    expect(server.promptHolding("after-loss-marker")).toContain(REMINDER);
  });
});
