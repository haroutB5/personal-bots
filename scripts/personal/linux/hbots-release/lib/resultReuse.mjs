// Which results of an earlier gate run still hold for this commit, and the store that
// keeps them. The rule is the planner's own: a check that would be skipped for a change
// from commit A to commit B gives the same answer on both, so a PASS on A holds on B.
// Anything in doubt runs: an unknown path, a toolchain or runner change, another
// machine setup, another command, an old or damaged record.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { classifyPath, gitReader, PARITY_MATRIX, planChecks } from "./gateScope.mjs";
import { SERVER_ALWAYS, selectServerTests, serverGateTests } from "./serverTestSelect.mjs";

export { serverGateTests as allServerTests };

export const REUSE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Recorded commits compared per run; each one costs a diff and a walk of the import graph. */
const MAX_COMMITS = 6;

// Server tests whose inputs no import shows, so they always run: the guards, the tests
// that read whole source trees, and the ones that drive the installed browser.
const ALWAYS_RUN = [
  ...SERVER_ALWAYS,
  "src/personal/__tests__/contractsBarrel.test.ts",
  "src/personal/clientCompat/oldClientErrorReasons.test.ts",
  "src/personal/PersonalToolRegistrations.test.ts",
];
export const alwaysRuns = (file) =>
  ALWAYS_RUN.includes(file) || /(?:brave|sharedBrowser|integration)[^/]*\.test\.tsx?$/i.test(file);

// The code that decides what may be reused, or runs the gates. After a change to it
// nothing recorded before counts.
const JUDGES = [
  "scripts/personal/linux/hbots-release/lib/",
  "scripts/personal/linux/dev-team-tools/",
];
// Only a source module is fully described by the import graph. Any other server input
// (SQL, JSON, a raw asset, a config) can be read in ways no import shows.
const SERVER_SOURCE = /^(?:apps\/server|packages\/[^/]+)\/src\/.*(?<!\.raw)\.(?:ts|tsx)$/;

const sha256 = (text) => NodeCrypto.createHash("sha256").update(text).digest("hex");

/**
 * What a PASS from an earlier commit is worth after `changedPaths`.
 * Returns `{gate(id), serverTest(file)}`; each gives null when the PASS holds, or why not.
 */
export function resultsAfter({ reader, changedPaths }) {
  const refuse = (why) => ({ gate: () => why, serverTest: () => why });
  if (!Array.isArray(changedPaths)) return refuse("the change is unknown");
  const keep = (file) => (alwaysRuns(file) ? "always runs" : null);
  if (changedPaths.length === 0) return { gate: () => null, serverTest: keep };
  const judge = changedPaths.find((file) => JUDGES.some((dir) => file.startsWith(dir)));
  if (judge) return refuse(`the gate tools changed: ${judge}`);
  const scope = planChecks(changedPaths, { reader });
  if (scope.error) return refuse(`cannot classify ${scope.paths.join(", ")}`);
  const plans = new Map(scope.plans.map((plan) => [plan.id, plan]));
  const gate = (id) => {
    if (id === "parity" && changedPaths.includes(PARITY_MATRIX)) return `changed: ${PARITY_MATRIX}`;
    const plan = plans.get(id);
    if (!plan) return "not a known gate";
    return plan.mode === "skip" ? null : plan.reason;
  };
  const server = plans.get("server-tests");
  if (!server) return { gate, serverTest: () => "not a known gate" };
  if (server.mode === "whole") return { gate, serverTest: () => server.reason };
  const odd = changedPaths.find(
    (file) => classifyPath(file).checks.includes("server-tests") && !SERVER_SOURCE.test(file),
  );
  if (odd) return { gate, serverTest: () => `changed: ${odd}` };
  const reached = new Set(selectServerTests({ reader, changedPaths, strict: true }));
  return {
    gate,
    serverTest: (file) => keep(file) ?? (reached.has(file) ? "the change can reach it" : null),
  };
}

// ---- What the machine brings -----------------------------------------------------
// Set anew for every shell, bot turn or job, and read by no test.
const VOLATILE_ENV =
  /^(?:_|PWD|OLDPWD|SHLVL|TMPDIR|INVOCATION_ID|JOURNAL_STREAM|MANAGERPID|MANAGERPIDFDID|SYSTEMD_EXEC_PID|NOTIFY_SOCKET|MEMORY_PRESSURE_\w+|HEAVY_JOB_\w+|HBOTS_HEAVY_JOB_HELD|CLAUDE\w*|CODEX_\w+|AI_AGENT|COLUMNS|LINES|WINDOWID|SSH_\w+|XDG_SESSION_ID|XDG_ACTIVATION_TOKEN|DESKTOP_STARTUP_ID|OTEL_\w+|TRACEPARENT|HBOTS_FILE_RESULTS)$/;

const fileId = (file) => {
  try {
    const real = NodeFS.realpathSync(file);
    const stat = NodeFS.statSync(real);
    return `${real} ${stat.size} ${stat.mtimeMs}`;
  } catch {
    return null;
  }
};
const contentId = (file) => {
  try {
    return sha256(NodeFS.readFileSync(file));
  } catch {
    return null;
  }
};

/**
 * One digest of everything besides the commit that can change a result: the programs,
 * the installed packages, the untracked env files, the gate environment and the runner.
 * `env` is the environment the gates get; `runnerFiles` the collector's own sources.
 */
export function machineFingerprint({ repo, env, runnerFiles = [] }) {
  const onPath = (name) => {
    for (const dir of (env.PATH ?? "").split(":")) {
      const id = dir && fileId(NodePath.join(dir, name));
      if (id) return id;
    }
    return null;
  };
  const envFiles = ["", "apps/server", "apps/web", "apps/hbots-mobile"].flatMap((dir) =>
    [".env", ".env.local", ".env.test", ".env.test.local"].map((name) => NodePath.join(dir, name)),
  );
  const parts = {
    os: [NodeOS.platform(), NodeOS.arch(), NodeOS.release()],
    programs: ["node", "git", "bash", "java", "sqlite3", "bwrap", "brave"].map(onPath),
    brave: fileId("/opt/brave-bin/brave"),
    // pnpm writes the lockfile it installed from here, so a stale node_modules differs.
    installed: contentId(NodePath.join(repo, "node_modules/.pnpm/lock.yaml")),
    envFiles: envFiles.map((file) => contentId(NodePath.join(repo, file))),
    env: Object.entries(env)
      .filter(([name]) => !VOLATILE_ENV.test(name))
      .sort(([a], [b]) => (a < b ? -1 : 1)),
    runner: runnerFiles.map(contentId),
  };
  return sha256(JSON.stringify(parts));
}

/** The command a result belongs to. The runner's own additions are not part of it. */
export const commandKey = ({ gate, cwd, commands }) =>
  sha256(JSON.stringify([gate, cwd, commands]));

// ---- The store -------------------------------------------------------------------
// One file per gate run, written by the collector only. The checksum finds a damaged or
// edited file; everything here runs as one user, so it cannot stop a forger.
const seal = (body) => sha256(JSON.stringify(body));

export function writeRun(dir, body) {
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = NodePath.join(dir, `${body.run}.json`);
  const temp = `${file}.${process.pid}.tmp`;
  NodeFS.writeFileSync(temp, JSON.stringify({ sum: seal(body), body }));
  NodeFS.renameSync(temp, file);
  return file;
}

export function readRun(dir, run) {
  try {
    if (!/^[\w.-]+$/.test(run)) return null;
    const { sum, body } = JSON.parse(
      NodeFS.readFileSync(NodePath.join(dir, `${run}.json`), "utf8"),
    );
    if (body?.schema !== 1 || body.run !== run || sum !== seal(body)) return null;
    if (!/^[a-f0-9]{40}$/.test(body.sha ?? "")) return null;
    return body;
  } catch {
    return null;
  }
}

const DISABLED = "DISABLED";
export function disabledReason(dir) {
  try {
    return NodeFS.readFileSync(NodePath.join(dir, DISABLED), "utf8").trim() || "disabled";
  } catch {
    return null;
  }
}
export function disableReuse(dir, why) {
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  NodeFS.appendFileSync(NodePath.join(dir, DISABLED), `${new Date().toISOString()} ${why}\n`);
}

/**
 * `on` skips what a record covers, `shadow` runs everything and only compares, `off`
 * neither reads nor writes. GATE_REUSE wins over the store's `mode` file; a store that
 * was wrong once can never be `on` until its DISABLED file is taken away by hand.
 */
export function reuseMode(dir, env = process.env) {
  let mode = env.GATE_REUSE;
  if (mode === undefined || mode === "") {
    try {
      mode = NodeFS.readFileSync(NodePath.join(dir, "mode"), "utf8").trim();
    } catch {
      mode = "shadow";
    }
  }
  if (!["on", "shadow", "off"].includes(mode))
    throw new Error("GATE_REUSE must be on, shadow or off");
  const disabled = disabledReason(dir);
  return mode === "on" && disabled ? { mode: "shadow", disabled } : { mode, disabled };
}

/** Drops records past their use. Only files this module wrote and named. */
export function pruneRuns(dir, now = Date.now()) {
  for (const name of listRuns(dir)) {
    const body = readRun(dir, name);
    if (body && now - Date.parse(body.at) > 4 * REUSE_TTL_MS)
      NodeFS.rmSync(NodePath.join(dir, `${name}.json`), { force: true });
  }
}

const listRuns = (dir) => {
  try {
    return NodeFS.readdirSync(dir)
      .filter((name) => /^run-[\w.-]+\.json$/.test(name))
      .map((name) => name.slice(0, -".json".length));
  } catch {
    return [];
  }
};

/** Seconds each server test took, newest record first, to balance the lanes. */
export function recordedSeconds(dir) {
  const out = {};
  const runs = listRuns(dir)
    .map((name) => readRun(dir, name))
    .filter(Boolean)
    .sort((a, b) => (a.at < b.at ? 1 : -1))
    .slice(0, 10);
  for (const run of runs)
    for (const [file, entry] of Object.entries(run.server?.files ?? {}))
      if (entry.ms > 0) out[file] ??= entry.ms / 1000;
  return out;
}

const diffBetween = (repo, from, to) => {
  const known = NodeChildProcess.spawnSync("git", [
    "-C",
    repo,
    "cat-file",
    "-e",
    `${from}^{commit}`,
  ]);
  if (known.status !== 0) return null;
  const diff = NodeChildProcess.spawnSync(
    "git",
    ["-C", repo, "diff", "--no-renames", "--name-only", "-z", from, to],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return diff.status === 0 ? diff.stdout.split("\0").filter(Boolean) : null;
};

/** `resultsAfter` for recorded commits against one release commit, computed once each. */
export function holdsAt({ repo, sha, reader = gitReader(repo, sha) }) {
  const known = new Map();
  return (from) => {
    if (!known.has(from))
      known.set(from, resultsAfter({ reader, changedPaths: diffBetween(repo, from, sha) }));
    return known.get(from);
  };
}

/**
 * The recorded results that hold for `sha`.
 * `serverTests` are the planned files with their `serverCommand`; `jobs` are
 * `{key, gate}` of every other planned job.
 */
export function findReusable(options) {
  const { dir, repo, sha, fingerprint, serverTests = [], serverCommand, jobs = [] } = options;
  const now = options.now ?? Date.now();
  const holds = holdsAt({ repo, sha, reader: options.reader });
  const server = new Map();
  const found = new Map();
  const commits = new Set();
  const runs = listRuns(dir)
    .map((name) => readRun(dir, name))
    .filter((run) => {
      const age = run ? now - Date.parse(run.at) : Number.NaN;
      return run && run.fingerprint === fingerprint && age >= 0 && age <= REUSE_TTL_MS;
    })
    .sort((a, b) => (a.at < b.at ? 1 : -1));
  for (const run of runs) {
    const wanted = serverTests.filter((file) => !server.has(file) && run.server?.files?.[file]);
    const open = jobs.filter((job) => !found.has(job.key) && run.jobs?.[job.key]);
    if (wanted.length === 0 && open.length === 0) continue;
    if (!commits.has(run.sha) && commits.size >= MAX_COMMITS) continue;
    commits.add(run.sha);
    const after = holds(run.sha);
    if (run.server?.command === serverCommand)
      for (const file of wanted)
        if (after.serverTest(file) === null)
          server.set(file, { run: run.run, sha: run.sha, ...run.server.files[file] });
    for (const job of open)
      if (run.jobs[job.key].gate === job.gate && after.gate(job.gate) === null)
        found.set(job.key, { run: run.run, sha: run.sha, ...run.jobs[job.key] });
  }
  return { server, jobs: found };
}

/** What is wrong with the reused results an evidence file claims; empty when all hold. */
export function reuseProblems({ evidence, repo, sha, dir, reader }) {
  const problems = [];
  const claims = (evidence.gates ?? []).flatMap((gate) =>
    (gate.reused ?? []).map((claim) => ({ gate, claim })),
  );
  if (claims.length === 0) return problems;
  if (evidence.reuse?.mode !== "on") return ["the evidence reuses results but reuse was not on"];
  const disabled = disabledReason(dir);
  if (disabled) return [`the evidence reuses results but reuse is disabled: ${disabled}`];
  const holds = holdsAt({ repo, sha, reader });
  const runs = new Map();
  for (const { gate, claim } of claims) {
    const what = `${gate.id} ${claim.file ?? claim.key?.slice(0, 12)} reused from ${claim.sha?.slice(0, 12)}`;
    if (!runs.has(claim.run)) runs.set(claim.run, readRun(dir, String(claim.run)));
    const run = runs.get(claim.run);
    const entry = claim.file ? run?.server?.files?.[claim.file] : run?.jobs?.[claim.key];
    if (!run || run.sha !== claim.sha || !entry || (claim.key && entry.gate !== gate.id))
      problems.push(`${what}: no record of that pass`);
    else if (run.fingerprint !== evidence.reuse.fingerprint)
      problems.push(`${what}: it ran on another setup`);
    else {
      const why = claim.file ? holds(run.sha).serverTest(claim.file) : holds(run.sha).gate(gate.id);
      if (why !== null) problems.push(`${what}: ${why}`);
    }
  }
  return problems;
}
