// Runs the phone e2e smoke journeys against one throwaway server.
//   node run.mjs --url <http://127.0.0.1:port> --pair <pairing link> --bin <dist/bin.mjs> --out <dir>
//                [--journeys id,id]
//                [--name <throwaway name> --tw <throwaway-server.ps1> --root <its root>]  (Windows)
//                [--name <throwaway name> --tw-node <throwaway.mjs> --root <its root>]    (Linux)
//                (journeys that stop and restart the server, e.g. offline-queue, need these three;
//                --bin lets a journey mint a fresh pairing link)
// The browser is Brave, from the installed location or E2E_BROWSER_EXECUTABLE.
// Normally started by scripts/personal/e2e-smoke.ps1 (Windows) or node/e2e-smoke.mjs (Linux), which
// own the server (start, stop, root deletion). Exit code: 0 all passed, 1 a journey failed, 2 setup failed.
// A journey also fails on any uncaught page error or unhandled rejection that is not on the explicit
// allowlist in page-errors.mjs (empty by default).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import { CONTINUE_JOURNEYS } from "./continueChat.mjs";
import { JOURNEYS, SELFTEST_JOURNEYS } from "./journeys.mjs";
import { NETWORK_JOURNEYS } from "./offlineNetwork.mjs";
import { OFFLINE_JOURNEYS } from "./offlineQueue.mjs";
import { describePageErrors, splitPageErrors } from "./page-errors.mjs";
import { launchBrave, resolveBraveExecutable } from "./browser.mjs";
import {
  JOURNEY_LIMIT_MS,
  loadPlaywright,
  openPhone,
  pairContext,
  stepLogger,
  stopwatch,
} from "./lib.mjs";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith("--")) continue;
    out[argv[i].slice(2)] = argv[i + 1];
    i += 1;
  }
  return out;
}

// eslint-disable-next-line no-control-regex
const stripAnsi = (text) => text.replace(/\u001b\[[0-9;]*m/g, "");

const args = parseArgs(process.argv.slice(2));
// The default gate runs the five smoke journeys, the offline send queue (the server really goes away) and the
// phone-loses-network journeys. Self-tests only run by name.
const DEFAULT_JOURNEYS = [
  ...JOURNEYS,
  ...CONTINUE_JOURNEYS,
  ...OFFLINE_JOURNEYS,
  ...NETWORK_JOURNEYS,
];
// e2e-smoke.mjs --lanes asks for the names, to share them out.
if (process.argv.includes("--list")) {
  const ids = (journeys) => journeys.map((journey) => journey.id);
  console.log(
    JSON.stringify({ defaults: ids(DEFAULT_JOURNEYS), selftests: ids(SELFTEST_JOURNEYS) }),
  );
  process.exit(0);
}
const origin = args.url?.replace(/\/$/, "");
const outDir = args.out;
if (!origin || !args.pair || !outDir) {
  console.error(
    "usage: run.mjs --url <origin> --pair <pairing link> --out <dir> [--bin <bin.mjs>] [--journeys a,b]",
  );
  process.exit(2);
}
NodeFS.mkdirSync(outDir, { recursive: true });
const wanted = args.journeys
  ? args.journeys
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean)
  : null;
const selected = wanted
  ? [...DEFAULT_JOURNEYS, ...SELFTEST_JOURNEYS].filter((journey) => wanted.includes(journey.id))
  : DEFAULT_JOURNEYS;

/**
 * Takes the throwaway server away and brings it back (same root, same port) for a journey that needs the
 * laptop to disappear. Only the recorded PID is stopped, by the throwaway tool itself: the PowerShell
 * script on Windows, `throwaway.mjs` on Linux (`--tw-node`).
 */
function serverControl() {
  if (!args.name) return null;
  if (!args.tw && !args["tw-node"]) return null;
  const run = (flag) => {
    const [command, commandArgs] = args["tw-node"]
      ? [process.execPath, [args["tw-node"], flag, "--name", args.name]]
      : [
          "powershell.exe",
          [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            args.tw,
            `-${flag[0].toUpperCase()}${flag.slice(1)}`,
            args.name,
          ],
        ];
    const result = NodeChildProcess.spawnSync(command, commandArgs, {
      encoding: "utf8",
      timeout: 240_000,
    });
    if (result.status !== 0) {
      throw new Error(
        `throwaway ${flag} ${args.name} failed (exit ${result.status}): ${(result.stdout + result.stderr).trim().slice(-300)}`,
      );
    }
  };
  return { down: async () => run("down"), up: async () => run("up") };
}
const server = serverControl();

/**
 * What a journey that needs a session of its own can do to the throwaway server's auth, through the server's
 * own CLI (the way the owner revokes a phone from the laptop): a fresh single-use pairing link, the list of
 * active sessions, and revoking one.
 */
function authControl() {
  if (!args.bin || !args.root) return null;
  const cli = (extra) => {
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [args.bin, ...extra, "--base-dir", args.root],
      {
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    return {
      status: result.status,
      out: `${result.stdout}
${result.stderr}`,
    };
  };
  return {
    pairingLink: async () => {
      const token = /^\s*Token:\s*(\S+)/m.exec(cli(["pair"]).out);
      if (!token) throw new Error("could not mint a pairing link");
      return `${origin}/pair#token=${token[1]}`;
    },
    sessionIds: async () => {
      const { status, out } = cli(["auth", "session", "list", "--json"]);
      const start = out.indexOf("[");
      if (status !== 0 || start < 0) throw new Error(`could not list sessions (exit ${status})`);
      return JSON.parse(out.slice(start, out.lastIndexOf("]") + 1)).map(
        (session) => session.sessionId,
      );
    },
    revokeSession: async (sessionId) => {
      const { status, out } = cli(["auth", "session", "revoke", sessionId]);
      if (status !== 0 || !/Revoked session/.test(out))
        throw new Error(`could not revoke ${sessionId}: ${out.trim().slice(-200)}`);
    },
  };
}
if (selected.length === 0) {
  console.error(
    `No journey matches ${args.journeys}. Known: ${DEFAULT_JOURNEYS.map((j) => j.id).join(", ")}`,
  );
  process.exit(2);
}

const PAGE_ERROR_SETTLE_MS = 300;
const suiteElapsed = stopwatch();
let browser;
const results = [];
try {
  const { chromium } = loadPlaywright(args.bin);
  browser = await launchBrave({ chromium });
  console.log(`browser: Brave at ${resolveBraveExecutable()}`);
  // The ps1 kills this pid (and only this one) if the suite hangs past its limit.
  const cdp = await browser.newBrowserCDPSession();
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
  const pid = processInfo.find((info) => info.type === "browser")?.id;
  if (pid) NodeFS.writeFileSync(NodePath.join(outDir, "browser.pid"), String(pid));
  await cdp.detach().catch(() => undefined);
  const storageState = await pairContext(browser, origin, args.pair);
  console.log(`paired, ${selected.length} journey(s), ${suiteElapsed()} ms in`);

  for (const journey of selected) {
    const elapsed = stopwatch();
    const step = stepLogger(journey.id, elapsed);
    const { context, page, errors } = await openPhone(browser, origin, storageState);
    let failure = null;
    try {
      const limitMs = journey.limitMs ?? JOURNEY_LIMIT_MS;
      await Promise.race([
        journey.run({ page, context, origin, step, server, root: args.root, auth: authControl() }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error(`journey exceeded ${limitMs} ms`)), limitMs),
        ),
      ]);
      // Give a background throw or rejection a moment to surface before judging the journey.
      await page.waitForTimeout(PAGE_ERROR_SETTLE_MS);
      const { unexpected } = splitPageErrors(errors);
      if (unexpected.length > 0) throw new Error(describePageErrors(journey.id, unexpected));
    } catch (error) {
      failure = stripAnsi(String(error?.message ?? error));
      await page
        .screenshot({ path: NodePath.join(outDir, `${journey.id}.png`) })
        .catch(() => undefined);
      const text = await page.evaluate(() => document.body.innerText).catch(() => "");
      NodeFS.writeFileSync(
        NodePath.join(outDir, `${journey.id}.txt`),
        `url: ${page.url()}\n\nerror: ${failure}\n\npage errors:\n${errors.join("\n")}\n\nbody text:\n${text}\n`,
      );
    } finally {
      await context.close().catch(() => undefined);
    }
    const ms = elapsed();
    const { unexpected, allowed } = splitPageErrors(errors);
    results.push({
      id: journey.id,
      title: journey.title,
      ok: failure === null,
      ms,
      error: failure,
      pageErrors: errors,
      unexpectedPageErrors: unexpected,
      allowedPageErrors: allowed,
    });
    console.log(
      `${failure === null ? "PASS" : "FAIL"} ${journey.id} (${ms} ms)${failure ? `: ${failure}` : ""}`,
    );
    if (unexpected.length > 0)
      console.log(`     unexpected page errors: ${unexpected.join(" | ")}`);
    if (allowed.length > 0) console.log(`     allowed page errors: ${allowed.join(" | ")}`);
  }
} catch (error) {
  console.error(`setup failed: ${error?.stack ?? error}`);
  await browser?.close().catch(() => undefined);
  NodeFS.writeFileSync(
    NodePath.join(outDir, "result.json"),
    JSON.stringify({ ok: false, setupError: String(error), results }, null, 2),
  );
  process.exit(2);
}
await browser.close().catch(() => undefined);

const failed = results.filter((result) => !result.ok);
const summary = {
  ok: failed.length === 0,
  totalMs: suiteElapsed(),
  passed: results.length - failed.length,
  failed: failed.length,
  results,
};
NodeFS.writeFileSync(NodePath.join(outDir, "result.json"), JSON.stringify(summary, null, 2));
console.log(
  `${summary.ok ? "E2E PASS" : "E2E FAIL"}: ${summary.passed}/${results.length} journeys in ${summary.totalMs} ms`,
);
process.exit(summary.ok ? 0 : 1);
