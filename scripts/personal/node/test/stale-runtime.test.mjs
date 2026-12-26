// A hard reboot leaves server-runtime.json behind, naming a pid the next boot
// hands to some other process. The launcher must not mistake that for a server.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";
import { getPaths } from "../lib/paths.mjs";
import { serveForeground, startServer, stopServer } from "../lib/server.mjs";
import * as proc from "../lib/proc.mjs";

const fixtures = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "fixtures",
);

const tempHome = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hbots-stale-"));
const bootTime = () => Date.now() - NodeOS.uptime() * 1000;
const beforeThisBoot = () => new Date(bootTime() - 60 * 60_000).toISOString();

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

function makeRelease(paths) {
  const dir = NodePath.join(paths.releasesDir, "r1");
  NodeFS.mkdirSync(NodePath.join(dir, "dist"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(dir, "node_modules"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(fixtures, "fake-server.mjs"),
    NodePath.join(dir, "dist", "bin.mjs"),
  );
  NodeFS.writeFileSync(NodePath.join(dir, "VERSION"), "version=0.0.1\nrelease=r1\n");
  NodeFS.writeFileSync(paths.currentFile, "r1\n");
}

const runtimeFile = (baseDir) => NodePath.join(baseDir, "userdata", "server-runtime.json");

function writeRuntime(baseDir, state) {
  NodeFS.mkdirSync(NodePath.join(baseDir, "userdata"), { recursive: true });
  NodeFS.writeFileSync(
    runtimeFile(baseDir),
    JSON.stringify({ origin: "http://127.0.0.1:1", ...state }),
  );
}

/** A process that is alive and has nothing to do with any server. */
function unrelated(t) {
  const child = NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  t.after(() => child.kill("SIGKILL"));
  return child.pid;
}

function setup() {
  const home = tempHome();
  const paths = getPaths({ home });
  NodeFS.mkdirSync(paths.releasesDir, { recursive: true });
  makeRelease(paths);
  return { paths, repoRoot: tempHome() };
}

NodeTest.test(
  "start ignores a runtime file from before this boot whose pid was reused",
  async (t) => {
    const { paths, repoRoot } = setup();
    writeRuntime(paths.baseDir, { pid: unrelated(t), startedAt: beforeThisBoot() });
    const started = await startServer({ paths, repoRoot, port: await freePort(), waitMs: 20_000 });
    t.after(() => stopServer({ paths }));
    NodeAssert.equal(started.alreadyRunning, false);
    NodeAssert.equal(started.ready, true);
  },
);

NodeTest.test("a live pid recorded during this boot still owns the data root", (t) => {
  const { paths } = setup();
  const pid = unrelated(t);
  for (const startedAt of [new Date().toISOString(), undefined, "not a date"]) {
    writeRuntime(paths.baseDir, { pid, startedAt });
    NodeAssert.equal(proc.dataRootOwner(paths.baseDir)?.pid, pid, String(startedAt));
  }
});

NodeTest.test(
  "a running server is still refused, even if the clock jumped since it started",
  async () => {
    const { paths, repoRoot } = setup();
    const port = await freePort();
    const started = await startServer({ paths, repoRoot, port, waitMs: 20_000 });
    // Without the launcher's own state file only server-runtime.json stands in the way.
    const state = NodeFS.readFileSync(paths.stateFile, "utf8");
    NodeFS.rmSync(paths.stateFile);
    const runtime = proc.runtimeState(paths.baseDir);
    try {
      for (const startedAt of [runtime.startedAt, beforeThisBoot()]) {
        writeRuntime(paths.baseDir, { ...runtime, startedAt });
        const otherPort = await freePort();
        await NodeAssert.rejects(
          () => startServer({ paths, repoRoot, port: otherPort }),
          /already serves/,
          startedAt,
        );
        await NodeAssert.rejects(
          () => serveForeground({ paths, repoRoot, port: otherPort }),
          /already serves/,
          startedAt,
        );
      }
      NodeAssert.equal(proc.isAlive(started.state.pid), true);
    } finally {
      NodeFS.writeFileSync(paths.stateFile, state);
      await stopServer({ paths });
    }
  },
);
