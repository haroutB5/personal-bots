#!/usr/bin/env node
// hbots daily upstream sync (phase 2 of dev-team/plans/hbots-upstream-strategy.md).
//
// Merges the newest upstream T3 Code NIGHTLY TAG (never raw upstream/main) onto
// a sync branch in its own worktree (_wt/hbots-sync), resolves what it safely
// can, runs the full release gates and a migration rehearsal on a snapshot
// copy, and stops at "ready to ship": the release branch (pushed with --push),
// a HANDOFF, a staged ship folder with the runner's params, green gates and
// rehearsal. It never restarts, deploys or arms hbots. Arming needs Harout.
//
// Steps:
//   0 preflight   lock, right worktree, clean tree, disk, fetch origin + upstream tags
//   1 pick        newest nightly newer than the last one in our history
//   2 analyse     commits, dry-merge conflicts by tier, phone-compat drift,
//                 migrations, runtime-external packages
//   3 triage      read-only Claude agent: plain summary, product decisions
//   4 decide      held (phone-compat hold, needs_judgment, new decision,
//                 migration needing a human) or conflicts (personal paths, or
//                 more agent-tier files than --max-agent-files) -> stop + report
//   5 merge       sync/upstream-<id>: resolve-migrations.ts, routeTree, lock,
//                 take-upstream tier, resolve agent for the rest; pnpm install;
//                 gen-route-tree; commit the merge
//   6 version     patch bump (app-version.txt, apps/hbots-mobile/package.json)
//   7 stage       dev-team/tools/build.sh (never activates)
//   8 gates       dev-team/tools/gate-evidence.mjs, full and untiered, with the
//                 background arm64 APK on the phone track; one repair round
//   9 rehearsal   rehearse.mjs under heavy-job (snapshot tool only)
//  10 phone       the previous phone APK (x86_64 QA) runs flows 1,9,12 against
//                 the candidate on the emulator (team verify script, android lane)
//  11 ship        HANDOFF commit, release worktree, ship folder (params, arm and
//                 finish scripts), runner --prepare/--guards-only/--dry-run
//  12 notify      upstream_sync notice -> chat (headline, held items, report path)
//
// Usage:
//   sync.mjs                 preflight + analysis only (no branch, no notice)
//   sync.mjs --run           the whole job (the systemd unit runs this)
//   sync.mjs --resume        continue the current sync branch at step 6 after a
//                            human or bot resolved and committed the merge
//   sync.mjs --candidate     steps 6-12 on the current branch with no upstream
//                            merge: a release candidate of our own work, made
//                            ready to ship the same way (never main itself)
//   options: --nightly TAG --base REF --no-agent --no-notify --push
//            --max-agent-files N --skip-emulator --force --config FILE
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { git, gitLines, gitText, isAncestor, readFilesAt, revParse, showFile } from "./lib/git.mjs";
import { nightlyId, parseNightly, pickNightly } from "./lib/nightly.mjs";
import {
  classify,
  diffLists,
  extractAll,
  isContractSource,
  summarize,
  KEYBINDING_GUARD_FILE,
  KEYBINDING_GUARD_MARKER,
} from "./lib/phoneCompat.mjs";
import {
  agentTierFiles,
  classifyConflicts,
  MECHANICAL,
  readMergeRules,
  resolveScripted,
  scriptTierFiles,
  tierCounts,
} from "./lib/conflicts.mjs";
import { readDecisionLog, sortDecisions } from "./lib/decisions.mjs";
import { carriedEvidence } from "./lib/notes.mjs";
import { markFinished, queueNotice } from "./lib/notice.mjs";
import { findPhoneApk, phoneCheckText, releaseVersion } from "./lib/phoneApk.mjs";
import { ensureWorktree } from "./lib/worktree.mjs";
import { emulatorVerdict, failedGates, failureExcerpt, hookErrors } from "./lib/gateFailures.mjs";

const HERE = NodePath.dirname(new URL(import.meta.url).pathname);
const HOME = NodeOS.homedir();
const AI = "/home/harout/Claude/AI";
const NODE24 = "/home/harout/.local/share/mise/installs/node/24.22.3/bin/node";

const DEFAULTS = {
  syncWorktree: `${AI}/_wt/hbots-sync`,
  liveCheckout: `${AI}/personal-bots`,
  devTeam: `${AI}/dev-team`,
  baseRef: "personal-bots/main",
  stateDir: `${HOME}/.personal-bots/upstream-sync-linux`,
  releasesDir: `${HOME}/.personal-bots/releases`,
  liveDb: `${HOME}/.personal-bots/dev/userdata/statev2.sqlite`,
  noticeBase: `${HOME}/.personal-bots/dev`,
  snapDir: `${HOME}/.personal-bots/qa/hbots-sync-snap`,
  runnerDir: `${HOME}/.personal-bots/run/hbots-release-linux`,
  node: NODE24,
  pnpmDir: `${HOME}/.local/share/mise/installs/pnpm/11.10.0`,
  claude: `${HOME}/.local/share/mise/command-wrappers/bin/claude`,
  notifyThread: "759552c5-0b8c-4680-8cc6-5c7487c8081e",
  maxAgentFiles: 15,
  maxCommits: 3000,
  minFreeGb: 25,
  gateCpuBudget: 5,
  agentTimeoutMin: 60,
  // null: the live version's emulator build from the QA folders (lib/phoneApk.mjs); a path overrides it.
  oldPhoneApk: null,
  phoneFlows: "1,9,12",
  // verify.sh uses a free trycloudflare quick tunnel; a setup failure (429
  // rate limit, lost link) usually clears within minutes.
  phoneSetupRetryWaitSec: 600,
};

const { values: opt } = NodeUtil.parseArgs({
  options: {
    run: { type: "boolean", default: false },
    resume: { type: "boolean", default: false },
    candidate: { type: "boolean", default: false },
    nightly: { type: "string" },
    base: { type: "string" },
    config: { type: "string" },
    "no-agent": { type: "boolean", default: false },
    "no-triage": { type: "boolean", default: false },
    "no-notify": { type: "boolean", default: false },
    push: { type: "boolean", default: false },
    force: { type: "boolean", default: false },
    "skip-emulator": { type: "boolean", default: false },
    "max-agent-files": { type: "string" },
    worktree: { type: "string" },
  },
});

const configFile = opt.config ?? NodePath.join(DEFAULTS.stateDir, "config.json");
const C = {
  ...DEFAULTS,
  ...(NodeFS.existsSync(configFile) ? JSON.parse(NodeFS.readFileSync(configFile, "utf8")) : {}),
};
if (opt.worktree) C.syncWorktree = NodePath.resolve(opt.worktree);
if (opt["max-agent-files"]) C.maxAgentFiles = Number(opt["max-agent-files"]);
const WT = C.syncWorktree;
// Runbooks and the verdict schema: the installed copy first (the worktree may be on a branch that predates them).
const runbook = (name) =>
  NodeFS.readFileSync(
    [NodePath.join(HERE, name), NodePath.join(WT, "scripts/personal/sync", name)].find((p) =>
      NodeFS.existsSync(p),
    ),
    "utf8",
  );
const HEAVY = NodePath.join(C.devTeam, "tools", "heavy-job.sh");
const MODE = opt.candidate ? "candidate" : opt.resume ? "resume" : opt.run ? "run" : "preflight";

// ---------------------------------------------------------------- run dir, log, timing

const STAMP = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "Z");
const RUN_DIR = NodePath.join(C.stateDir, "runs", STAMP);
NodeFS.mkdirSync(RUN_DIR, { recursive: true });
const LOG = NodePath.join(RUN_DIR, "sync.log");
const T0 = Date.now();
const timings = {};
let decisionLog = { held: [], accepted: [] };
const report = {
  stamp: STAMP,
  mode: MODE,
  runDir: RUN_DIR,
  outcome: null,
  reasons: [],
  timings,
};

function log(line) {
  const text = `[${new Date().toISOString().slice(11, 19)}] ${line}`;
  NodeFS.appendFileSync(LOG, text + "\n");
  process.stdout.write(text + "\n");
}

async function step(name, fn) {
  const t = Date.now();
  log(`== ${name}`);
  try {
    return await fn();
  } catch (error) {
    report.failedStep = name;
    throw error;
  } finally {
    timings[name] = Math.round((Date.now() - t) / 1000);
    log(`== ${name} done in ${timings[name]} s`);
  }
}

class Stop extends Error {
  constructor(outcome, reason) {
    super(reason);
    this.outcome = outcome;
  }
}

// ---------------------------------------------------------------- processes

function childEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("PB_SECRET_")) delete env[k];
  delete env.NODE_ENV;
  delete env.GATE_TIER;
  env.PATH = [
    NodePath.dirname(C.node),
    C.pnpmDir,
    NodePath.join(WT, "node_modules", ".bin"),
    env.PATH,
  ].join(":");
  return { ...env, ...extra };
}

/** Runs a command with output appended to `logFile`; returns { code, seconds }. */
function runLogged(cmd, args, { cwd = WT, env = {}, logFile, input, timeoutSec = 4 * 3600 } = {}) {
  const t = Date.now();
  const file = logFile ?? NodePath.join(RUN_DIR, "commands.log");
  NodeFS.appendFileSync(
    file,
    `\n$ ${cmd} ${args.map((x) => (x.length > 200 ? x.slice(0, 200) + "…" : x)).join(" ")}\n`,
  );
  const fd = NodeFS.openSync(file, "a");
  const r = NodeChildProcess.spawnSync(cmd, args, {
    cwd,
    env: childEnv(env),
    stdio: [input === undefined ? "ignore" : "pipe", fd, fd],
    input,
    timeout: timeoutSec * 1000,
    killSignal: "SIGTERM",
  });
  NodeFS.closeSync(fd);
  return {
    code: r.status ?? (r.signal ? 128 : 1),
    seconds: Math.round((Date.now() - t) / 1000),
    log: file,
  };
}

function heavy(
  label,
  args,
  { lane = "light", cwd = WT, env = {}, logFile, waitSeconds = 10800 } = {},
) {
  return runLogged(
    "bash",
    [
      HEAVY,
      "--label",
      `hbots-sync ${label}`,
      "--lane",
      lane,
      "--work-dir",
      cwd,
      "--wait-seconds",
      String(waitSeconds),
      "--",
      ...args,
    ],
    { cwd, env, logFile },
  );
}

const tail = (file, n = 15) => {
  try {
    return NodeFS.readFileSync(file, "utf8").trimEnd().split("\n").slice(-n).join("\n");
  } catch {
    return "";
  }
};

// ---------------------------------------------------------------- state and lock

const STATE_FILE = NodePath.join(C.stateDir, "state.json");
const readState = () =>
  NodeFS.existsSync(STATE_FILE) ? JSON.parse(NodeFS.readFileSync(STATE_FILE, "utf8")) : {};
function saveState(changes) {
  const next = { ...readState(), ...changes, updatedAt: new Date().toISOString() };
  NodeFS.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(next, null, 2));
  NodeFS.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
}

const LOCK = NodePath.join(C.stateDir, "sync.lock");
function takeLock() {
  try {
    NodeFS.writeFileSync(LOCK, String(process.pid), { flag: "wx" });
  } catch {
    const pid = Number(NodeFS.readFileSync(LOCK, "utf8"));
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {}
    if (alive) throw new Stop("busy", `another sync run (pid ${pid}) holds ${LOCK}`);
    log(`stale lock from pid ${pid}; taking it over`);
    NodeFS.writeFileSync(LOCK, String(process.pid));
  }
}
function dropLock() {
  try {
    if (Number(NodeFS.readFileSync(LOCK, "utf8")) === process.pid) NodeFS.rmSync(LOCK);
  } catch {}
}

// ---------------------------------------------------------------- 0 preflight

function freeGb(dir) {
  const s = NodeFS.statfsSync(dir);
  return (s.bavail * s.bsize) / 1024 ** 3;
}

function preflight() {
  // A resumed or candidate run continues work that lives in the worktree, so only a fresh run may
  // make a new one.
  if (MODE === "run" || MODE === "preflight") {
    const made = ensureWorktree({
      worktree: WT,
      liveCheckout: C.liveCheckout,
      baseRef: opt.base ?? C.baseRef,
    });
    if (made) {
      report.worktreeRecreated = true;
      log(`the sync worktree ${WT} was missing; made it again`);
    }
  } else if (!NodeFS.existsSync(WT)) {
    throw new Stop("error", `the sync worktree ${WT} is missing, so there is nothing to ${MODE}`);
  }
  process.chdir(WT);
  const real = NodeFS.realpathSync(process.cwd());
  if (real !== NodeFS.realpathSync(WT))
    throw new Stop("error", `run from the sync worktree ${WT} (cwd is ${real})`);
  if (NodeFS.realpathSync(WT) === NodeFS.realpathSync(C.liveCheckout))
    throw new Stop("error", "the sync worktree is the live checkout");
  const gitDir = gitText(WT, ["rev-parse", "--git-dir"]);
  for (const f of ["MERGE_HEAD", "REVERT_HEAD", "CHERRY_PICK_HEAD", "REBASE_HEAD"]) {
    if (NodeFS.existsSync(NodePath.join(NodePath.resolve(WT, gitDir), f))) {
      throw new Stop(
        "error",
        `the sync worktree is in the middle of an operation (${f}); a human must finish or abort it`,
      );
    }
  }
  const dirty = gitLines(WT, ["status", "--porcelain", "--untracked-files=no"]);
  if (dirty.length)
    throw new Stop(
      "error",
      `the sync worktree has uncommitted changes (${dirty.length} file(s)): ${dirty.slice(0, 5).join(", ")}`,
    );
  const gb = freeGb(WT);
  if (gb < C.minFreeGb)
    throw new Stop("error", `only ${gb.toFixed(1)} GB free (need ${C.minFreeGb})`);
  log(`free disk ${gb.toFixed(0)} GB`);
  log("fetch origin and upstream tags");
  git(WT, ["fetch", "--quiet", "origin"]);
  git(WT, [
    "fetch",
    "--quiet",
    "--tags",
    "upstream",
    "+refs/heads/main:refs/remotes/upstream/main",
  ]);
  const baseRef = opt.base ?? C.baseRef;
  const baseSha = revParse(WT, baseRef);
  if (!baseSha) throw new Stop("error", `base ${baseRef} does not resolve`);
  const originMain = revParse(WT, "origin/personal-bots/main");
  const live = NodeFS.readFileSync(NodePath.join(C.releasesDir, "current.txt"), "utf8").trim();
  Object.assign(report, {
    baseRef,
    baseSha,
    originMain,
    liveRelease: live,
    branchAtStart: gitText(WT, ["branch", "--show-current"]),
  });
  log(
    `base ${baseRef} ${baseSha.slice(0, 12)} (origin ${originMain?.slice(0, 12) ?? "?"}), live release ${live}`,
  );
  if (originMain && baseSha !== originMain && !isAncestor(WT, baseSha, originMain)) {
    report.reasons.push(`base ${baseRef} has commits origin does not have`);
  }
}

// ---------------------------------------------------------------- 1 pick

function pick() {
  const all = gitLines(WT, ["tag", "-l", "v*-nightly.*"]);
  const merged = gitLines(WT, ["tag", "--merged", report.baseSha, "-l", "v*-nightly.*"]);
  const p = pickNightly(all, merged);
  let next = p.next;
  if (opt.nightly) {
    if (!parseNightly(opt.nightly)) throw new Stop("error", `${opt.nightly} is not a nightly tag`);
    if (!all.includes(opt.nightly)) throw new Stop("error", `no tag ${opt.nightly}`);
    next = opt.nightly;
  }
  report.lastMerged = p.last;
  if (!next) return null;
  const sha = revParse(WT, next);
  if (!isAncestor(WT, sha, "upstream/main"))
    throw new Stop("error", `${next} is not on upstream/main`);
  if (isAncestor(WT, sha, report.baseSha)) return null;
  report.nightly = { tag: next, sha, id: nightlyId(next), skipped: p.skipped };
  log(
    `nightly ${next} (${sha.slice(0, 11)}); last merged ${p.last}; ${p.skipped.length} older nightlies folded in`,
  );
  return next;
}

// ---------------------------------------------------------------- 2 analyse

const RUNTIME_EXTERNALS = ["node-pty", "msgpackr-extract", "playwright-core", "@ff-labs/fff-node"];

function packageVersion(ref, file, name) {
  const text = showFile(WT, ref, file);
  if (!text) return null;
  try {
    const pkg = JSON.parse(text);
    return (
      pkg.dependencies?.[name] ??
      pkg.optionalDependencies?.[name] ??
      pkg.devDependencies?.[name] ??
      null
    );
  } catch {
    return null;
  }
}

function maxMigrationAt(ref) {
  const text = showFile(WT, ref, "apps/server/src/persistence/Migrations.ts") ?? "";
  // Static `[1, "Name", Migration0001],` or lazy `[1, "Name", () => import(...)],`, which the
  // formatter splits one value per line when it is over 100 columns (6347 on).
  const ids = [...text.matchAll(/^[ \t]*\[\s*(\d+),\s*"[^"]+",/gm)].map((m) => Number(m[1]));
  return ids.length ? Math.max(...ids) : null;
}

function analyse() {
  const { baseSha } = report;
  const tag = report.nightly.tag;
  const mergeBase = gitText(WT, ["merge-base", baseSha, tag]);
  report.mergeBase = mergeBase;
  const commits = Number(gitText(WT, ["rev-list", "--count", `${mergeBase}..${tag}`]));
  report.commits = commits;
  // Subjects by conventional type, for a report that needs no agent.
  const subjects = gitLines(WT, ["log", "--no-merges", "--format=%h %s", `${mergeBase}..${tag}`]);
  const types = {};
  for (const s of subjects) {
    const t = /^\w+ (\w+)(?:\([^)]*\))?!?:/.exec(s)?.[1] ?? "other";
    types[t] = (types[t] ?? 0) + 1;
  }
  report.commitTypes = types;
  NodeFS.writeFileSync(NodePath.join(RUN_DIR, "commits.txt"), subjects.join("\n") + "\n");
  log(`${commits} upstream commits since ${mergeBase.slice(0, 11)}: ${JSON.stringify(types)}`);

  // Dry merge (touches no ref, index or worktree).
  const mt = git(WT, ["merge-tree", "--write-tree", "--name-only", "--no-messages", baseSha, tag], {
    allowFail: true,
  });
  const lines = mt.stdout.split("\n").filter(Boolean);
  report.mergeTree = lines[0];
  const conflicted = mt.code === 0 ? [] : lines.slice(1);
  // Exact-path merge rules, read at our base like the rest of held-upstream.json:
  // a rule only applies once the change it depends on is on the base.
  const mergeRules = readMergeRules(
    showFile(WT, baseSha, "scripts/personal/sync/held-upstream.json"),
  );
  if (mergeRules.invalid.length)
    log(
      `ignored ${mergeRules.invalid.length} malformed merge rule(s): ${JSON.stringify(mergeRules.invalid).slice(0, 500)}`,
    );
  const classified = classifyConflicts(WT, {
    base: mergeBase,
    ours: baseSha,
    theirs: tag,
    paths: conflicted,
    rules: mergeRules.rules,
  });
  report.conflicts = { total: conflicted.length, tiers: tierCounts(classified), files: classified };
  NodeFS.writeFileSync(
    NodePath.join(RUN_DIR, "conflicts.json"),
    JSON.stringify(classified, null, 2),
  );
  log(
    `dry merge: ${conflicted.length} conflicted path(s) ${JSON.stringify(report.conflicts.tiers)}`,
  );

  // Phone-compat drift in the contracts the phone decodes.
  const policy = JSON.parse(
    NodeFS.readFileSync(NodePath.join(HERE, "phone-compat-policy.json"), "utf8"),
  );
  const lists = (ref) =>
    extractAll(readFilesAt(WT, ref, "packages/contracts/src", isContractSource));
  const keybindingsGuarded = (showFile(WT, baseSha, KEYBINDING_GUARD_FILE) ?? "").includes(
    KEYBINDING_GUARD_MARKER,
  );
  report.keybindingsGuarded = keybindingsGuarded;
  log(`keybinding allowlist guard at the base: ${keybindingsGuarded ? "yes" : "no"}`);
  const findings = classify(
    diffLists({ ours: lists(baseSha), mergeBase: lists(mergeBase), theirs: lists(tag) }),
    policy,
    { keybindingsGuarded },
  );
  report.phoneCompat = summarize(findings);
  NodeFS.writeFileSync(
    NodePath.join(RUN_DIR, "phone-compat.json"),
    JSON.stringify(findings, null, 2),
  );
  const pc = report.phoneCompat;
  log(`phone-compat: ${pc.hold.length} hold, ${pc.review.length} review, ${pc.safe.length} safe`);
  for (const f of pc.hold) log(`  HOLD ${f.key} + ${f.added.join(", ")}`);
  for (const f of pc.review) log(`  review ${f.key} + ${f.added.join(", ")}`);

  // Upstream migrations.
  const migChanges = gitLines(WT, [
    "diff",
    "--name-status",
    "--no-renames",
    mergeBase,
    tag,
    "--",
    "apps/server/src/persistence/Migrations/",
  ])
    .map((l) => l.split("\t"))
    .filter(([, p]) => /\/\d{3}_\w+\.ts$/.test(p) && !p.endsWith(".test.ts"));
  const added = migChanges.filter(([s]) => s === "A").map(([, p]) => p);
  const modified = migChanges.filter(([s]) => s !== "A").map(([, p]) => p);
  const nonAdditive = added.filter((p) =>
    /\b(DROP|RENAME|DELETE\s+FROM)\b/i.test(showFile(WT, tag, p) ?? ""),
  );
  const before = maxMigrationAt(baseSha);
  report.migrations = {
    before,
    added: added.length,
    expectedAfter: before + added.length,
    modified,
    nonAdditive,
  };
  log(
    `migrations: ${before} + ${added.length} upstream; modified ${modified.length}; non-additive ${nonAdditive.length}`,
  );

  // Runtime-external packages (copied into each release; a version move needs a staged check).
  const ext = [];
  for (const name of RUNTIME_EXTERNALS) {
    const a = packageVersion(mergeBase, "apps/server/package.json", name);
    const b = packageVersion(tag, "apps/server/package.json", name);
    if (a !== b)
      ext.push({
        name,
        from: a,
        to: b,
        ours: packageVersion(baseSha, "apps/server/package.json", name),
      });
  }
  report.runtimeExternals = ext;
  if (ext.length)
    log(
      `runtime externals moved upstream: ${ext.map((e) => `${e.name} ${e.from} -> ${e.to}`).join("; ")}`,
    );

  // Top-level folders upstream added (each needs a gateScope NO_CHECK/CHECKS row).
  const topBefore = new Set(gitLines(WT, ["ls-tree", "--name-only", baseSha]));
  const topDirs = new Set();
  for (const p of gitLines(WT, ["diff", "--name-only", "--diff-filter=A", mergeBase, tag])) {
    const parts = p.split("/");
    const key =
      parts.length > 2 && ["apps", "packages", "scripts"].includes(parts[0])
        ? `${parts[0]}/${parts[1]}`
        : parts[0];
    if (!topBefore.has(parts[0]) || !gitLines(WT, ["ls-tree", "--name-only", baseSha, key]).length)
      topDirs.add(key);
  }
  report.newFolders = [...topDirs].filter((d) => d.includes("/") || !topBefore.has(d)).sort();
  if (report.newFolders.length)
    log(`new upstream folders (need gateScope rows): ${report.newFolders.join(", ")}`);

  // Pending holds (on the base).
  const held = readDecisionLog(showFile(WT, baseSha, "scripts/personal/sync/held-upstream.json"));
  decisionLog = held;
  report.heldUpstream = {
    held: held.held.map((h) => h.id),
    accepted: held.accepted.map((h) => h.key),
  };
}

// ---------------------------------------------------------------- 3 triage (read-only agent)

function triageInput() {
  const { mergeBase, baseSha } = report;
  const tag = report.nightly.tag;
  const out = [];
  out.push(
    `# Upstream sync input`,
    `nightly ${tag} (${report.nightly.sha.slice(0, 12)}), merge-base ${mergeBase.slice(0, 12)}, fork base ${baseSha.slice(0, 12)}`,
    "",
  );
  out.push("## New upstream commits (oldest first) with the areas they touch");
  let current = null;
  const areas = new Map();
  for (const line of gitLines(WT, [
    "log",
    "--no-merges",
    "--reverse",
    "--format=@@%h %s",
    "--name-only",
    `${mergeBase}..${tag}`,
  ])) {
    if (line.startsWith("@@")) {
      current = line.slice(2);
      areas.set(current, new Set());
    } else if (current) areas.get(current).add(line.split("/").slice(0, 3).join("/"));
  }
  for (const [c, a] of areas) out.push(`- ${c}  [${[...a].sort().slice(0, 8).join(", ")}]`);
  out.push("", "## Dry-merge conflicts (tier, our lines at stake)");
  for (const c of report.conflicts.files)
    out.push(`- ${c.path} (${c.tier}${c.own != null ? `, ${c.own} own lines` : ""})`);
  out.push("", "## Upstream migration changes", JSON.stringify(report.migrations));
  out.push("", "## Runtime-external package moves", JSON.stringify(report.runtimeExternals));
  out.push("", "## Phone-compat findings (closed lists in packages/contracts that gained members)");
  for (const level of ["hold", "review"])
    for (const f of report.phoneCompat[level])
      out.push(`- ${level}: ${f.key} + ${f.added.join(", ")}`);
  out.push("", "## Decisions already pending with the owner (held-upstream.json at the base)");
  out.push(showFile(WT, baseSha, "scripts/personal/sync/held-upstream.json") ?? "{}");
  return out.join("\n");
}

function parseAgentJson(text) {
  try {
    const outer = JSON.parse(text.trim());
    if (outer.structured_output) return outer.structured_output;
    if (outer.status) return outer;
    if (typeof outer.result === "string")
      return JSON.parse(outer.result.replace(/^\s*```(json)?/, "").replace(/```\s*$/, ""));
  } catch {}
  return null;
}

const SCHEMA = () => JSON.stringify(JSON.parse(runbook("verdict.schema.json")));

function triage() {
  const input = triageInput();
  NodeFS.writeFileSync(NodePath.join(RUN_DIR, "triage-input.md"), input);
  const triageRunbook = runbook("runbook-triage.md");
  const outFile = NodePath.join(RUN_DIR, "triage-agent.json");
  const args = [
    "-p",
    "--model",
    "opus",
    "--effort",
    "medium",
    "--safe-mode",
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
    "none",
    "--tools",
    "Read,Grep,Glob,Bash",
    "--allowedTools",
    "Bash(git log *)",
    "Bash(git show *)",
    "Bash(git diff *)",
    "Bash(git merge-base *)",
    "Bash(head *)",
    "Bash(tail *)",
    "Bash(grep *)",
    "Bash(wc *)",
    "--disallowedTools",
    "Bash(git * --output*)",
    "--append-system-prompt",
    triageRunbook,
    "--output-format",
    "json",
    "--json-schema",
    SCHEMA(),
    "--no-session-persistence",
  ];
  const t = Date.now();
  const r = NodeChildProcess.spawnSync(C.claude, args, {
    cwd: WT,
    env: childEnv(),
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: C.agentTimeoutMin * 60 * 1000,
  });
  NodeFS.writeFileSync(outFile, r.stdout ?? "");
  NodeFS.writeFileSync(NodePath.join(RUN_DIR, "triage-agent.stderr"), r.stderr ?? "");
  const verdict = parseAgentJson(r.stdout ?? "");
  log(
    `triage agent exit ${r.status} in ${Math.round((Date.now() - t) / 1000)} s; verdict ${verdict ? verdict.status : "none"}`,
  );
  if (!verdict) {
    report.reasons.push(`the triage agent gave no verdict (exit ${r.status}); see ${outFile}`);
    return null;
  }
  NodeFS.writeFileSync(NodePath.join(RUN_DIR, "triage.json"), JSON.stringify(verdict, null, 2));
  report.triage = verdict;
  return verdict;
}

// ---------------------------------------------------------------- 4 decide

function decide() {
  const holds = [];
  for (const f of report.phoneCompat.hold) {
    holds.push({
      id: `phone-compat:${f.key.split("::")[1]}`,
      why: `${f.why} New: ${f.added.join(", ")}.`,
    });
  }
  const m = report.migrations;
  if (m.modified.length)
    holds.push({
      id: "migrations-modified",
      why: `upstream edited existing migrations: ${m.modified.join(", ")}`,
    });
  if (m.nonAdditive.length)
    holds.push({
      id: "migrations-non-additive",
      why: `non-additive upstream migrations (DROP/RENAME/DELETE FROM): ${m.nonAdditive.join(", ")}`,
    });
  // Decisions already in held-upstream.json (by id, alias or upstream sha)
  // never hold the run again: accepted ones ship, held ones stay pending.
  const sorted = sortDecisions(report.triage?.decisions ?? [], decisionLog);
  report.decisionsKnown = [
    ...sorted.settled.map((s) => ({ id: s.decision.id, key: s.key, by: s.by, status: "accepted" })),
    ...sorted.pending.map((s) => ({ id: s.decision.id, key: s.key, by: s.by, status: "held" })),
  ];
  for (const k of report.decisionsKnown)
    log(`decision ${k.id}: already ${k.status} as ${k.key} (matched by ${k.by})`);
  for (const d of sorted.fresh) {
    holds.push({
      id: `decision:${d.id}`,
      why: `${d.whatChanged} Recommended: ${d.recommendation}`,
    });
  }
  if (report.triage?.status === "needs_judgment") {
    holds.push({ id: "triage-needs-judgment", why: (report.triage.reasons ?? []).join("; ") });
  }
  report.holds = holds;

  const tiers = report.conflicts.tiers;
  const personal = report.conflicts.files.filter((c) => c.tier === "personal");
  const agentFiles = agentTierFiles(report.conflicts.files);
  const conflictStops = [];
  if (personal.length) conflictStops.push(`${personal.length} conflict(s) in personal code`);
  if (report.commits > C.maxCommits)
    conflictStops.push(`${report.commits} upstream commits (limit ${C.maxCommits})`);
  if (agentFiles.length > C.maxAgentFiles) {
    conflictStops.push(
      `${agentFiles.length} conflicted file(s) hold our own lines or a rename (limit ${C.maxAgentFiles} for the resolve agent)`,
    );
  } else if (agentFiles.length && opt["no-agent"]) {
    conflictStops.push(
      `${agentFiles.length} conflicted file(s) need the resolve agent, which is off (--no-agent)`,
    );
  }
  report.conflictStops = conflictStops;
  log(
    `decide: ${holds.length} hold(s), conflict stops: ${conflictStops.join("; ") || "none"} (${JSON.stringify(tiers)})`,
  );
  if (holds.length) throw new Stop("held", `${holds.length} item(s) held for Harout`);
  if (conflictStops.length) throw new Stop("conflicts", conflictStops.join("; "));
}

// ---------------------------------------------------------------- 5 merge

function resolveAgent(task, name) {
  const prompt = [
    runbook("runbook-resolve.md"),
    "",
    "## Task",
    task,
    "",
    "## Triage verdict",
    JSON.stringify(report.triage ?? {}, null, 2),
    "",
    "## Gate commands (run from the directory in parentheses, through heavy-job)",
    "- (apps/server) vp exec tsc --noEmit",
    "- (apps/web) vp exec tsc --noEmit",
    "- (apps/server) vp test run <the test files next to each file you changed>",
  ].join("\n");
  NodeFS.writeFileSync(NodePath.join(RUN_DIR, `${name}-prompt.md`), prompt);
  const headBefore = gitText(WT, ["rev-parse", "HEAD"]);
  const liveBefore = gitText(C.liveCheckout, ["status", "--porcelain", "--untracked-files=no"]);
  const args = [
    "-p",
    "--model",
    "opus",
    "--effort",
    "high",
    "--safe-mode",
    "--permission-mode",
    "acceptEdits",
    "--permission-prompts",
    "none",
    "--allowedTools",
    "Bash(vp *)",
    "Bash(git diff *)",
    "Bash(git status *)",
    "Bash(git show *)",
    "Bash(git log *)",
    "Bash(git add *)",
    "Bash(git grep *)",
    "Bash(git checkout --ours *)",
    "Bash(git checkout --theirs *)",
    "Bash(node *)",
    "Bash(bash /home/harout/Claude/AI/dev-team/tools/heavy-job.sh *)",
    "Bash(/home/harout/Claude/AI/dev-team/tools/heavy-job.sh *)",
    "Bash(git rev-parse *)",
    "Bash(head *)",
    "Bash(tail *)",
    "Bash(grep *)",
    "Bash(wc *)",
    "--disallowedTools",
    "Bash(git push *)",
    "Bash(git commit *)",
    "Bash(git reset *)",
    "Bash(git switch *)",
    "Bash(git stash *)",
    "Bash(git rebase *)",
    "Bash(git merge *)",
    "Bash(systemctl *)",
    "Bash(rm *)",
    "--output-format",
    "json",
    "--json-schema",
    SCHEMA(),
    "--no-session-persistence",
  ];
  const r = NodeChildProcess.spawnSync(C.claude, args, {
    cwd: WT,
    env: childEnv(),
    input: prompt,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: C.agentTimeoutMin * 60 * 1000,
  });
  NodeFS.writeFileSync(NodePath.join(RUN_DIR, `${name}-agent.json`), r.stdout ?? "");
  const verdict = parseAgentJson(r.stdout ?? "");
  if (gitText(WT, ["rev-parse", "HEAD"]) !== headBefore)
    throw new Stop("error", `the ${name} agent moved HEAD`);
  if (gitText(C.liveCheckout, ["status", "--porcelain", "--untracked-files=no"]) !== liveBefore) {
    throw new Stop("error", `the live checkout changed while the ${name} agent ran`);
  }
  log(`${name} agent exit ${r.status}; verdict ${verdict?.status ?? "none"}`);
  return verdict;
}

function abortMerge(branch, why) {
  const patch = NodePath.join(RUN_DIR, "partial-resolution.patch");
  NodeFS.writeFileSync(patch, git(WT, ["diff", "HEAD"], { allowFail: true }).stdout + "\n");
  git(WT, ["merge", "--abort"], { allowFail: true });
  git(
    WT,
    [
      "switch",
      "--quiet",
      report.branchAtStart || "--detach",
      ...(report.branchAtStart ? [] : [report.baseSha]),
    ],
    { allowFail: true },
  );
  git(WT, ["branch", "-D", branch], { allowFail: true });
  throw new Stop(
    "conflicts",
    `${why} (partial work saved to ${patch}; the merge was aborted and ${branch} removed)`,
  );
}

function merge() {
  const tag = report.nightly.tag;
  let branch = `sync/upstream-${report.nightly.id}`;
  if (revParse(WT, `refs/heads/${branch}`)) branch += `-${STAMP.slice(9, 13)}`;
  report.branch = branch;
  git(WT, ["switch", "--quiet", "-c", branch, report.baseSha]);
  const m = git(WT, ["merge", "--no-ff", "--no-commit", tag], { allowFail: true });
  log(`git merge ${tag}: exit ${m.code}`);
  const unmerged = () => gitLines(WT, ["diff", "--name-only", "--diff-filter=U"]);

  if (
    unmerged().includes("apps/server/src/persistence/Migrations.ts") ||
    report.migrations.added > 0
  ) {
    const r = NodeChildProcess.spawnSync(
      C.node,
      [
        "scripts/personal/sync/resolve-migrations.ts",
        "--base",
        report.mergeBase,
        "--upstream",
        tag,
      ],
      {
        cwd: WT,
        env: childEnv(),
        encoding: "utf8",
      },
    );
    log(
      `resolve-migrations: exit ${r.status} ${(r.stdout || "").trim()} ${(r.stderr || "").trim().slice(0, 500)}`,
    );
    if (r.status === 2) abortMerge(branch, `upstream migrations need a human: ${r.stdout.trim()}`);
    if (r.status !== 0) abortMerge(branch, "resolve-migrations.ts failed");
    report.migrations.resolved = JSON.parse(r.stdout.trim().split("\n").at(-1));
  }
  for (const p of ["apps/web/src/routeTree.gen.ts", "pnpm-lock.yaml"]) {
    if (unmerged().includes(p)) {
      git(WT, ["checkout", "--ours", "--", p]);
      git(WT, ["add", p]);
    }
  }
  // take-upstream and merge-rule tiers: upstream's file, or a delete.
  const scripted = scriptTierFiles(report.conflicts.files);
  for (const r of resolveScripted(WT, tag, scripted))
    log(`${r.tier} ${r.action}: ${r.path} (${r.reason})`);
  if (scripted.length)
    log(`resolved ${scripted.length} file(s) by script (take-upstream and merge rules)`);
  const rest = unmerged().filter((p) => !MECHANICAL.has(p));
  if (rest.length) {
    const verdict = resolveAgent(
      `Resolve these merge conflicts (merging upstream nightly ${tag} into ${report.baseRef}):\n${rest.map((p) => `- ${p}`).join("\n")}`,
      "resolve",
    );
    if (verdict?.status !== "resolved")
      abortMerge(
        branch,
        `the resolve agent could not resolve the conflicts: ${(verdict?.reasons ?? ["no verdict"]).join("; ")}`,
      );
    report.agentResolved = rest;
  }
  if (gitLines(WT, ["ls-files", "-u"]).length)
    abortMerge(branch, `unmerged paths remain: ${unmerged().join(", ")}`);
  const staged = gitLines(WT, ["diff", "--cached", "--name-only", "--diff-filter=AM"]).filter(
    (p) => !p.endsWith(".md"),
  );
  const markers = [];
  for (const p of staged) {
    const text = NodeFS.existsSync(NodePath.join(WT, p))
      ? NodeFS.readFileSync(NodePath.join(WT, p), "utf8")
      : "";
    if (/^(<<<<<<<|>>>>>>>)( |$)/m.test(text)) markers.push(p);
  }
  if (markers.length) abortMerge(branch, `conflict markers remain in ${markers.join(", ")}`);

  const install = heavy("install", ["pnpm", "install", "--no-frozen-lockfile"], {
    logFile: NodePath.join(RUN_DIR, "install.log"),
  });
  log(`pnpm install: exit ${install.code} in ${install.seconds} s`);
  if (install.code !== 0) abortMerge(branch, `pnpm install failed: ${tail(install.log, 5)}`);
  const gen = runLogged(C.node, ["scripts/personal/sync/gen-route-tree.mjs"], {
    logFile: NodePath.join(RUN_DIR, "gen-route-tree.log"),
  });
  if (gen.code !== 0) abortMerge(branch, "route tree regeneration failed");
  git(WT, ["add", "pnpm-lock.yaml", "apps/web/src/routeTree.gen.ts"]);
  // A rule's follow-up script (for example regenerating a measured budget file), after install.
  for (const c of scripted.filter((x) => x.followUp)) {
    const r = runLogged(C.node, [c.followUp], {
      logFile: NodePath.join(RUN_DIR, `then-${NodePath.basename(c.path)}.log`),
    });
    log(`merge rule follow-up ${c.followUp} for ${c.path}: exit ${r.code}`);
    if (r.code !== 0) abortMerge(branch, `merge rule follow-up ${c.followUp} failed for ${c.path}`);
    git(WT, ["add", c.path]);
  }
  const body = [
    `Daily upstream sync (scripts/personal/linux/hbots-upstream-sync, run ${STAMP}).`,
    `${report.commits} upstream commits; ${report.conflicts.total} conflicted paths: ${JSON.stringify(report.conflicts.tiers)}.`,
    report.agentResolved ? `Resolved by the agent: ${report.agentResolved.join(", ")}` : "",
    `Migrations: ${report.migrations.before} -> ${report.migrations.expectedAfter}.`,
    "",
    "Verified: not yet at this commit; the gates and the migration rehearsal run after it (see the HANDOFF).",
  ].filter((l, i, a) => l !== "" || a[i - 1] !== "");
  git(WT, [
    "commit",
    "--no-verify",
    "-q",
    "-m",
    `merge: upstream nightly ${report.nightly.id} (${report.nightly.sha.slice(0, 11)}) into ${report.baseRef}`,
    "-m",
    body.join("\n"),
  ]);
  report.mergeCommit = gitText(WT, ["rev-parse", "HEAD"]);
  log(`merge committed ${report.mergeCommit.slice(0, 12)} on ${branch}`);
}

// ---------------------------------------------------------------- 6 version

function versionAbove(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i];
  return false;
}

function bumpVersion() {
  const vf = NodePath.join(WT, "scripts/personal/app-version.txt");
  const old = NodeFS.readFileSync(vf, "utf8").trim();
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(old);
  if (!m) throw new Stop("error", `app-version.txt holds '${old}'`);
  // A branch that already carries an unshipped bump (a re-run of the same
  // candidate) keeps it: main holds the last shipped version.
  const shipped = (showFile(WT, report.baseSha, "scripts/personal/app-version.txt") ?? "").trim();
  if (shipped && versionAbove(old, shipped)) {
    report.version = old;
    report.previousVersion = shipped;
    log(`version ${old} already set on the branch (main has ${shipped}); no new bump`);
    return;
  }
  const version = `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
  NodeFS.writeFileSync(vf, version + "\n");
  const pj = NodePath.join(WT, "apps/hbots-mobile/package.json");
  const text = NodeFS.readFileSync(pj, "utf8");
  NodeFS.writeFileSync(pj, text.replace(/("version":\s*")[^"]+(")/, `$1${version}$2`));
  git(WT, ["add", "scripts/personal/app-version.txt", "apps/hbots-mobile/package.json"]);
  git(WT, [
    "commit",
    "-q",
    "-m",
    report.candidateOnly
      ? `chore(release): hbots ${version}`
      : `chore(release): hbots ${version} (daily upstream sync ${report.nightly?.id ?? ""})`.trim(),
    "-m",
    "Verified: version files only; the gates run on this commit.",
  ]);
  report.version = version;
  report.previousVersion = old;
  log(`version ${old} -> ${version}`);
}

// ---------------------------------------------------------------- 7 stage, 8 gates

function stage() {
  const rel = gitText(WT, ["rev-parse", "--short=12", "HEAD"]);
  const r = runLogged("bash", [NodePath.join(C.devTeam, "tools", "build.sh"), WT], {
    logFile: NodePath.join(RUN_DIR, `stage-${rel}.log`),
  });
  log(`stage ${rel}: exit ${r.code} in ${r.seconds} s`);
  if (r.code !== 0) throw new Stop("red", `staging ${rel} failed: ${tail(r.log, 8)}`);
  report.release = rel;
  return rel;
}

function qaDir() {
  const dir = NodePath.join(C.devTeam, "qa", `hbots-sync-${report.version}`);
  NodeFS.mkdirSync(NodePath.join(dir, "ship"), { recursive: true });
  return dir;
}

function writeApkScript(Q) {
  const file = NodePath.join(Q, "arm64-bare.sh");
  NodeFS.writeFileSync(
    file,
    `#!/usr/bin/env bash
# Background arm64 release APK build for hbots ${report.version} (GATE_ANDROID_BUILD), written by the daily sync.
set -uo pipefail
Q=${Q}
WT=${WT}
unset NODE_ENV ANDROID_HOME ANDROID_SDK_ROOT JAVA_HOME T3_ACP_MCP_AUTHORIZATION T3_ACP_MCP_ENDPOINT T3_ACP_MCP_NODE T3_ACP_MCP_ENTRYPOINT T3_ACP_MCP_TOOL_EXPOSURE T3_ACP_MCP_ECO T3CODE_THREAD_ID
P=""
IFS=: read -r -a parts <<< "$PATH"
for d in "\${parts[@]}"; do
  case $d in */java/*|*/mise/shims) continue;; esac
  [[ -x $d/java ]] && continue
  P=\${P:+$P:}$d
done
export PATH=$P
t0=$(date +%s)
HEAVY_JOB_MEMORY_MAX=7G HEAVY_JOB_SWAP_MAX=8G bash ${HEAVY} --lane android --wait-seconds 3600 --label "hbots-sync ${report.version} apk arm64" --work-dir "$WT" -- bash "$WT/apps/hbots-mobile/scripts/build-android.sh"
rc=$?
echo "arm64-apk rc=$rc $(( $(date +%s)-t0 ))s" >> "$Q/timing.log"
[[ $rc == 0 ]] || exit "$rc"
cp "$WT/apps/hbots-mobile/android/app/build/outputs/apk/release/app-release.apk" "$Q/hbots-${report.version}-arm64-release.apk" || exit 1
sha256sum "$Q/hbots-${report.version}-arm64-release.apk" | cut -d' ' -f1 > "$Q/apk.sha256"
`,
  );
  NodeFS.chmodSync(file, 0o755);
  return file;
}

function gates(label) {
  const Q = qaDir();
  const rel = report.release;
  const ge = NodePath.join(C.devTeam, "tools", "gate-evidence.mjs");
  const args = [
    ge,
    "--version",
    report.version,
    "--release",
    rel,
    "--repo-root",
    WT,
    "--gates-json",
    "scripts/personal/node/gates-linux.scoped.json",
  ];
  const plan = NodeChildProcess.spawnSync(C.node, [...args, "--dry-run"], {
    cwd: WT,
    env: childEnv(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const track = /release track: (\S+)/.exec(plan.stdout ?? "")?.[1] ?? "full";
  report.track = track;
  const env = { GATE_CPU_BUDGET: String(C.gateCpuBudget) };
  if (track !== "server-only") {
    env.GATE_ANDROID_BUILD = `bash ${writeApkScript(Q)}`;
    env.GATE_ANDROID_BUILD_AFTER = "preflight,hbots-mobile";
  }
  const logFile = NodePath.join(Q, `gates-${rel}.log`);
  NodeFS.rmSync(logFile, { force: true });
  const r = runLogged(C.node, args, { env, logFile });
  NodeFS.appendFileSync(
    NodePath.join(Q, "timing.log"),
    `gates(${label}) rc=${r.code} ${r.seconds}s ${rel} track=${track}\n`,
  );
  const summary = NodeFS.readFileSync(logFile, "utf8")
    .split("\n")
    .filter((l) =>
      /^(tier|release track|gate scope|preflight|arm64 build|[a-z0-9-]+: (PASS|FAIL|SKIP|DEFR|DEFERRED)|PASS|FAIL)/.test(
        l,
      ),
    )
    .slice(-40);
  log(
    `gates ${label} on ${rel}: exit ${r.code} in ${r.seconds} s (track ${track})\n${summary.join("\n")}`,
  );
  report.gates = { release: rel, code: r.code, seconds: r.seconds, track, log: logFile, summary };
  return r.code === 0;
}

function gatesWithRepair() {
  if (gates("first")) return;
  if (opt["no-agent"])
    throw new Stop("red", `gates red on ${report.release} (agent off); log ${report.gates.log}`);
  const firstRed = report.gates.summary.filter((l) => /FAIL/.test(l));
  // gate-evidence.mjs writes its (FAIL) notes block into the HANDOFF in the
  // worktree; that is not a repair, and the next gate run replaces it.
  const notesPath = `docs/releases/HANDOFF-${report.version.replace(/\./g, "")}.md`;
  const changed = () =>
    gitLines(WT, ["status", "--porcelain"]).filter((l) => l.slice(3) !== notesPath);
  const before = changed();
  if (before.length)
    throw new Stop("error", `the worktree changed during the gates: ${before.join(", ")}`);
  // A tracked notes file left modified would make the next gate run's tree
  // dirty (evidence FAIL). Put back the committed copy; only the generated
  // FAIL block is lost, and the next run writes a new one.
  if (gitLines(WT, ["ls-files", "--", notesPath]).length)
    git(WT, ["restore", "--staged", "--worktree", "--", notesPath]);

  const logDir = NodePath.join(C.releasesDir, report.release, "gate-evidence-logs");
  const excerpts = failedGates(report.gates.summary).map((id) => {
    const files = NodeFS.existsSync(logDir)
      ? NodeFS.readdirSync(logDir).filter((f) => f === `${id}.log` || f.startsWith(`${id}.`))
      : [];
    const parts = files
      .filter((f) => f.endsWith(".log"))
      .map((f) => {
        const text = failureExcerpt(NodeFS.readFileSync(NodePath.join(logDir, f), "utf8"));
        return text ? `### ${f}\n\n\`\`\`\n${text}\n\`\`\`` : "";
      })
      .filter(Boolean);
    return parts.length
      ? `## ${id}\n\n${parts.join("\n\n")}`
      : `## ${id}\n\n(no failing lines found)`;
  });
  const verdict = resolveAgent(
    [
      `These release gates are red on ${report.release} (full log ${report.gates.log}; per-gate logs in ${logDir}). Fix the cause; never skip, weaken or delete a test.`,
      "If the failure is a timing race in a test (it passes alone and the code it covers did not change in this branch), fix the race in the test without weakening what it checks, or change nothing and say so in reasons.",
      "Your edits must pass the repo's commit hook lint. In tests: no hand-written polling loops and no real-time sleeps; use vi.useFakeTimers with vi.advanceTimersByTimeAsync (plain async tests) or TestClock / TestClock.withLive (Effect tests). A lint suppression is written `oxlint-disable[-next-line] <plugin>/<rule> -- reason`, and a file you touch must meet that even on lines you did not write.",
      ...firstRed.map((l) => `- ${l}`),
      "",
      "# Failing lines",
      "",
      ...excerpts,
    ].join("\n"),
    "repair",
  );
  const edits = changed();
  if (!edits.length) {
    // Nothing to fix (or nothing the agent could fix): re-run once on the same
    // release. Green means a flaky test, reported as a risk; red stops.
    log(
      `repair agent changed nothing (verdict ${verdict?.status ?? "none"}); re-running the gates once on ${report.release} to rule out a flaky test`,
    );
    report.flakyRerun = { release: report.release, firstRed, reasons: verdict?.reasons ?? [] };
    if (!gates("rerun"))
      throw new Stop(
        "red",
        `gates red twice on ${report.release} with no change (${firstRed.join("; ")}); log ${report.gates.log}`,
      );
    report.flakyRerun.green = true;
    return;
  }
  if (verdict?.status !== "resolved")
    throw new Stop(
      "red",
      `the repair agent edited ${edits.length} file(s) but did not call the gates fixed (${verdict?.status ?? "no verdict"}: ${(verdict?.reasons ?? []).join("; ")}); its edits are left uncommitted in ${WT} for review`,
    );
  git(WT, ["add", "-A", "--", ".", `:!${notesPath}`]);
  const commit = git(
    WT,
    [
      "commit",
      "-q",
      "-m",
      `fix(sync): repair gates ${report.nightly ? `after merging upstream nightly ${report.nightly.id}` : `on ${report.branch}`}`,
      "-m",
      `Agent verdict: ${verdict.status}. ${(verdict.reasons ?? []).join("; ")}\n\nVerified: the job re-runs the full gates on this commit.`,
    ],
    { allowFail: true },
  );
  // The pre-commit hook (format + lint) can refuse the agent's edits: that is
  // a red stop with the hook's words, edits left staged for review.
  if (commit.code !== 0)
    throw new Stop(
      "red",
      `the commit hook refused the repair agent's edits (${edits.length} file(s), left staged in ${WT} for review): ${hookErrors(`${commit.stdout}\n${commit.stderr}`)}`,
    );
  stage();
  if (!gates("after-repair"))
    throw new Stop(
      "red",
      `gates still red after one repair round on ${report.release}; branch ${report.branch} kept. Log ${report.gates.log}`,
    );
}

// ---------------------------------------------------------------- 9 rehearsal

function rehearsal() {
  const expect = maxMigrationAt("HEAD");
  report.migrations.after = expect;
  const logFile = NodePath.join(RUN_DIR, "rehearsal.log");
  const r = heavy(
    "rehearsal",
    [
      C.node,
      "--disable-warning=ExperimentalWarning",
      NodePath.join(HERE, "rehearse.mjs"),
      "--worktree",
      WT,
      "--new-release",
      report.release,
      "--old-release",
      report.liveRelease,
      "--live-db",
      C.liveDb,
      "--snap-dir",
      C.snapDir,
      "--releases-dir",
      C.releasesDir,
      "--expect",
      String(expect),
    ],
    { logFile },
  );
  const line = NodeFS.readFileSync(logFile, "utf8")
    .split("\n")
    .reverse()
    .find((l) => l.startsWith("REHEARSAL "));
  const result = line
    ? JSON.parse(line.slice("REHEARSAL ".length))
    : { ok: false, error: "no result line" };
  report.rehearsal = { ...result, seconds: r.seconds, log: logFile };
  log(
    `rehearsal: ${result.ok ? "PASS" : "FAIL"} migrate ${result.steps?.migrate?.seconds ?? "?"} s, ${result.before?.maxMigration} -> ${result.after?.maxMigration}, rollback exit ${result.steps?.rollback?.code}`,
  );
  if (!result.ok)
    throw new Stop(
      "red",
      `migration rehearsal failed: ${result.error ?? (result.problems ?? []).join("; ")}`,
    );
}

// ---------------------------------------------------------------- 10 phone compat on the emulator

function phoneCheck() {
  if (opt["skip-emulator"]) {
    report.phoneCheck = { skipped: "--skip-emulator" };
    return;
  }
  const liveVersion = releaseVersion(
    NodeFS.readFileSync(NodePath.join(C.releasesDir, report.liveRelease, "VERSION"), "utf8"),
  );
  const qaRoot = NodePath.join(C.devTeam, "qa");
  const phone = C.oldPhoneApk
    ? NodeFS.existsSync(C.oldPhoneApk) && { path: C.oldPhoneApk, version: null, exact: true }
    : findPhoneApk(qaRoot, liveVersion);
  if (!phone) {
    const why = C.oldPhoneApk
      ? `no phone APK at ${C.oldPhoneApk}`
      : `no emulator build of phone app ${liveVersion} or older under ${qaRoot}`;
    report.phoneCheck = { skipped: why };
    throw new Stop("error", `the old-phone check could not run: ${why}`);
  }
  if (!phone.exact)
    report.reasons.push(
      `the old-phone check used phone app ${phone.version}: there is no emulator build of the live ${liveVersion}`,
    );
  log(`old-phone check with ${phone.path}`);
  const Q = qaDir();
  const verify = NodePath.join(
    WT,
    "apps/hbots-mobile/.claude/skills/verify-hbots-android/scripts/verify.sh",
  );
  const logFile = NodePath.join(Q, "emulator-old-phone.out");
  const runOnce = () =>
    heavy(
      "old-phone emulator",
      [
        "bash",
        verify,
        phone.path,
        `hbots-sync-${report.version}-oldphone`,
        "--only",
        C.phoneFlows,
      ],
      {
        lane: "android",
        env: {
          VERIFY_RELEASE: report.release,
          HBOTS_VERIFY_EVIDENCE: NodePath.join(Q, "emulator"),
          ADB_MDNS_AUTO_CONNECT: "0",
        },
        logFile,
        waitSeconds: 3600,
      },
    );
  // verify.sh exit 2 / "RESULT SETUP-FAIL" is not an app verdict (rig, link
  // or tunnel; 13:42Z lost the tunnel, 14:25Z got a 429): wait, run once more.
  let r = runOnce();
  let verdict = emulatorVerdict(NodeFS.readFileSync(logFile, "utf8"), r.code);
  let setupRetries = 0;
  if (verdict.kind === "setup") {
    log(
      `old-phone check did not reach an app verdict (${verdict.line || `exit ${r.code}`}); running it once more`,
    );
    setupRetries = 1;
    log(`waiting ${C.phoneSetupRetryWaitSec} s before the second try`);
    NodeChildProcess.spawnSync("sleep", [String(C.phoneSetupRetryWaitSec)]);
    r = runOnce();
    verdict = emulatorVerdict(NodeFS.readFileSync(logFile, "utf8"), r.code);
  }
  const free = NodeChildProcess.spawnSync(
    "bash",
    [NodePath.join(C.devTeam, "tools", "emulator-free.sh")],
    { encoding: "utf8" },
  );
  report.phoneCheck = {
    code: r.code,
    seconds: r.seconds,
    flows: C.phoneFlows,
    apk: phone.path,
    version: phone.version,
    log: logFile,
    emulatorFree: free.status === 0,
    verdict: verdict.kind,
    result: verdict.line,
    setupRetries,
  };
  log(
    `old-phone emulator flows ${C.phoneFlows}: exit ${r.code} in ${r.seconds} s; emulator-free exit ${free.status}`,
  );
  if (verdict.kind === "setup")
    throw new Stop(
      "error",
      `the old-phone check could not be set up twice (not an app verdict): ${verdict.line || `exit ${r.code}`}; log ${logFile}`,
    );
  if (verdict.kind !== "pass")
    throw new Stop(
      "red",
      `the previous phone build failed flows ${C.phoneFlows} against ${report.release}; log ${logFile}`,
    );
}

// ---------------------------------------------------------------- 11 ship folder (never arms)

/** The runner takes plain text: at most 400 characters, no quotes, backticks or $. */
function runnerSummary(notes) {
  return notes.replace(/["`$]/g, "").replace(/\s+/g, " ").trim().slice(0, 300);
}

// --prepare copies the release tools to run/release-tools-<version> from the
// notes commit and refuses an existing copy made from another commit. A re-run
// of an unshipped candidate has a new notes commit, so the earlier copy is
// renamed aside (never deleted). The live version's copy is never touched.
function setAsideStaleTools() {
  const dir = NodePath.join(
    NodeOS.homedir(),
    ".personal-bots",
    "run",
    `release-tools-${report.version}`,
  );
  if (!NodeFS.existsSync(dir)) return;
  const liveVersion = /^version=(.+)$/m.exec(
    NodeFS.readFileSync(NodePath.join(C.releasesDir, report.liveRelease, "VERSION"), "utf8"),
  )?.[1];
  if (!liveVersion || liveVersion === report.version)
    throw new Stop("error", `${dir} belongs to the live version ${liveVersion ?? "(unknown)"}`);
  const aside = `${dir}.stale-${STAMP}`;
  NodeFS.renameSync(dir, aside);
  log(`set aside an earlier candidate's tools copy: ${aside}`);
}

function handoffText() {
  const r = report;
  const t = r.triage;
  const lines = [
    r.candidateOnly
      ? `# ${r.version}: candidate of ${r.branch} (no new upstream)`
      : `# ${r.version}: daily upstream sync to nightly ${r.nightly?.id ?? "(resume)"}`,
    "",
    `Branch \`${r.branch}\` from \`${r.baseSha.slice(0, 11)}\` (${r.baseRef}). Built by the daily upstream sync (\`scripts/personal/linux/hbots-upstream-sync/sync.mjs\`, run ${STAMP}), which never restarts or arms hbots.`,
    "",
    `- Release \`${r.release}\`, rollback \`${r.liveRelease}\` (live).`,
    r.nightly && r.mergeBase
      ? `- Upstream pin: \`${r.nightly.tag}\` = \`${r.nightly.sha.slice(0, 11)}\`, ${r.commits} upstream commits since \`${r.mergeBase.slice(0, 11)}\`.`
      : "",
    `- Schema migration ${r.migrations?.before} -> ${r.migrations?.after}${r.rehearsal?.steps?.migrate ? `: rehearsed on the ${(r.rehearsal.steps.snapshot.bytes / 1e9).toFixed(2)} GB snapshot in ${r.rehearsal.steps.migrate.seconds} s (WAL peak ${Math.round(r.rehearsal.steps.migrate.walPeakBytes / 1e6)} MB), integrity ok, row counts unchanged; the live release opens the migrated copy (exit ${r.rehearsal.steps.rollback.code})` : ""}.`,
    `- Track: ${r.track}${r.track !== "server-only" ? " (new APK)" : ""}.`,
    "",
    "## What changes for Harout",
    "",
    t?.summary ?? "(no triage summary)",
    "",
    ...(t?.userChanges?.length
      ? ["Visible changes:", "", ...t.userChanges.map((c) => `- ${c}`), ""]
      : []),
    "## Held and risks",
    "",
    ...(r.phoneCompat?.review?.length
      ? [
          `- Phone-compat review (closed lists with new members; the previous phone build ran flows ${C.phoneFlows}: ${r.phoneCheck?.code === 0 ? "PASS" : JSON.stringify(r.phoneCheck)}):`,
          ...r.phoneCompat.review.map((f) => `  - \`${f.key}\` + ${f.added.join(", ")}`),
        ]
      : ["- No phone-compat drift."]),
    ...(r.heldUpstream?.held?.length
      ? [`- Still held from earlier syncs: ${r.heldUpstream.held.join(", ")}.`]
      : []),
    ...(r.flakyRerun?.green ? [`- ${flakyLine(r)}`] : []),
    ...(r.runtimeExternals?.length
      ? [
          `- Runtime externals moved upstream: ${r.runtimeExternals.map((e) => `${e.name} ${e.from} -> ${e.to} (ours ${e.ours})`).join("; ")}.`,
        ]
      : []),
    ...(r.newFolders?.length
      ? [
          `- New upstream folders: ${r.newFolders.join(", ")} (gateScope rows needed if a gate reads them).`,
        ]
      : []),
    ...(r.agentResolved?.length
      ? [
          `- Resolved by the agent (review these): ${r.agentResolved.map((p) => `\`${p}\``).join(", ")}.`,
        ]
      : []),
    "",
    "## Verification",
    "",
    `- Gates on \`${r.release}\`: ${r.gates?.code === 0 ? "PASS" : "FAIL"} (${r.gates?.seconds} s, budget ${C.gateCpuBudget} cores; \`${r.gates?.log}\`).`,
    `- Migration rehearsal: \`${r.rehearsal?.log}\`.`,
    `- Sync run: \`${RUN_DIR}\`.`,
    "",
    "## Ship (needs Harout's OK)",
    "",
    `Ship folder \`${r.shipDir}\`: \`prep-runner.sh\` has run (prepare, guards, dry run); \`arm.sh\` arms the release waiter and \`finish-launch.sh\` starts the finisher. Nothing is armed.`,
  ];
  return (
    lines
      .filter((l) => l !== null && l !== undefined)
      .join("\n")
      .replace(/\n{3,}/g, "\n\n") + "\n"
  );
}

function ship() {
  const Q = qaDir();
  const S = NodePath.join(Q, "ship");
  report.shipDir = S;
  const short = report.version.replace(/\./g, "");
  const handoff = `docs/releases/HANDOFF-${short}.md`;
  // gate-evidence.mjs wrote its evidence block (marker with the release, sha
  // and json hash) into this file; the runner's evidence check needs it in
  // the committed notes, so carry it over instead of overwriting it.
  const handoffPath = NodePath.join(WT, handoff);
  const prior = NodeFS.existsSync(handoffPath) ? NodeFS.readFileSync(handoffPath, "utf8") : "";
  const evidence = carriedEvidence(prior, report.release);
  if (!evidence)
    throw new Stop(
      "red",
      `gate-evidence left no PASS notes block for ${report.release} in ${handoff}; the runner would refuse it`,
    );
  NodeFS.writeFileSync(
    handoffPath,
    `${handoffText().trimEnd()}\n\n## Gate evidence\n\n${evidence}\n`,
  );
  git(WT, ["add", handoff]);
  git(WT, [
    "commit",
    "-q",
    "-m",
    `docs(release): HANDOFF-${short} for ${report.version} (${report.candidateOnly ? `candidate of ${report.branch}` : "daily upstream sync"})`,
    "-m",
    `Verified: gates ${report.gates?.code === 0 ? "PASS" : "FAIL"} on ${report.release} (${report.gates?.seconds} s); rehearsal ${report.rehearsal?.ok ? "PASS" : "not run"} (${report.migrations.before} -> ${report.migrations.after}); old-phone flows ${report.phoneCheck?.code === 0 ? "PASS" : JSON.stringify(report.phoneCheck)}.`,
  ]);
  const mainSha = gitText(WT, ["rev-parse", "HEAD"]);
  report.mainSha = mainSha;

  // The finisher removes --worktree after a pass, so the release gets its own worktree.
  const relWt = NodePath.join(NodePath.dirname(WT), `hbots-sync-rel-${short}`);
  if (!NodeFS.existsSync(relWt)) {
    git(WT, ["worktree", "add", "--quiet", "--detach", relWt, mainSha]);
  } else if (gitText(relWt, ["rev-parse", "HEAD"]) !== mainSha) {
    // A re-run of the same version: move the release worktree to the new
    // HANDOFF commit (detached, so no branch moves; refuse local edits).
    if (gitLines(relWt, ["status", "--porcelain"]).length)
      throw new Stop("error", `the release worktree ${relWt} has local changes`);
    git(relWt, ["checkout", "--quiet", "--detach", mainSha]);
  }
  report.releaseWorktree = relWt;

  NodeFS.writeFileSync(NodePath.join(S, "RELEASE"), report.release + "\n");
  NodeFS.writeFileSync(NodePath.join(S, "MAIN_SHA"), mainSha + "\n");
  NodeFS.writeFileSync(NodePath.join(S, "ROLLBACK"), report.liveRelease + "\n");
  const own = report.candidateOnly
    ? gitLines(WT, ["log", "--no-merges", "--format=%s", `${report.baseSha}..HEAD`])
        .filter((l) => !/^(chore\(release\)|docs\(release\)|docs\(git\))/.test(l))
        .slice(0, 6)
    : [];
  const notes = (
    report.triage?.pushText ||
    (report.candidateOnly
      ? `hbots ${report.version}: ${own.join("; ")}`
      : `Upstream sync to nightly ${report.nightly?.id}`)
  )
    .replace(/\s+/g, " ")
    .trim();
  NodeFS.writeFileSync(NodePath.join(S, "NOTES.txt"), notes + "\n");
  const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  NodeFS.writeFileSync(
    NodePath.join(S, "params.sh"),
    `# sourced: P = release runner params for hbots ${report.version} (${report.candidateOnly ? `candidate of ${report.branch}` : `daily upstream sync to nightly ${report.nightly?.id}`}).
# Written by the daily sync (run ${STAMP}). NOTIFY_THREAD (the chat that gets the release
# notice) defaults to the orchestrating lead's chat the sync reports to; the runner
# requires it in every mode. Override: NOTIFY_THREAD=<chat id>. Arming still needs Harout's OK.
S=${S}
REL=$(tr -d '[:space:]' < "$S/RELEASE"); MAIN_SHA=$(tr -d '[:space:]' < "$S/MAIN_SHA"); ROLLBACK=$(tr -d '[:space:]' < "$S/ROLLBACK")
NOTIFY_THREAD=\${NOTIFY_THREAD:-${C.notifyThread}}
P=(--repo-root ${relWt} --release "$REL" --rollback "$ROLLBACK" --main-sha "$MAIN_SHA" --version ${report.version}
  --migration-before ${report.migrations.before} --migration-after ${report.migrations.after}
  --summary ${q(runnerSummary(notes))}
  --notify-thread "$NOTIFY_THREAD")
`,
  );
  const runnerHead = `set -uo pipefail
S=${S}
N=${C.node}
D=${C.runnerDir}
source "$S/params.sh"
unset NODE_ENV`;
  NodeFS.writeFileSync(
    NodePath.join(S, "prep-runner.sh"),
    `#!/usr/bin/env bash
# runner --prepare, --guards-only, --dry-run for ${report.version} (never arms).
${runnerHead}
run() { local name=$1; shift; local t0=$(date +%s)
  "$N" "$@" "\${P[@]}" < /dev/null > "$S/$name.log" 2>&1; local rc=$?
  echo "rc=$rc" >> "$S/$name.log"; echo "== $name rc=$rc $(( $(date +%s)-t0 ))s"; tail -n 6 "$S/$name.log"; return $rc; }
run prepare "$D/hbots-release.mjs" --prepare || exit 1
run guards "$D/hbots-release-launch.mjs" --guards-only || exit 1
run dryrun "$D/hbots-release-launch.mjs" --dry-run || exit 1
`,
  );
  NodeFS.writeFileSync(
    NodePath.join(S, "arm.sh"),
    `#!/usr/bin/env bash
# ARMS the ${report.version} release waiter. Only with Harout's explicit ship OK in chat:
#   bash ${S}/arm.sh   (release notice to the chat in params.sh; NOTIFY_THREAD=<id> overrides)
${runnerHead}
echo "release notice goes to chat $NOTIFY_THREAD"
date -Is > "$S/armed.at"
"$N" "$D/hbots-release-launch.mjs" "\${P[@]}" < /dev/null > "$S/arm.log" 2>&1
rc=$?; echo "rc=$rc" >> "$S/arm.log"; cat "$S/arm.log"; exit $rc
`,
  );
  const apk = NodePath.join(Q, `hbots-${report.version}-arm64-release.apk`);
  NodeFS.writeFileSync(
    NodePath.join(S, "finish-args.sh"),
    `# sourced: FARGS for tools/hbots-release-finish.sh (${report.version}, ${report.track} track).
S=${S}
REL=$(tr -d '[:space:]' < "$S/RELEASE")
MAIN_SHA=$(tr -d '[:space:]' < "$S/MAIN_SHA")
FARGS=(--version ${report.version} --release "$REL" --main-sha "$MAIN_SHA"
${report.track !== "server-only" ? `  --apk ${apk}\n  --apk-sha256 "$(tr -d '[:space:]' < ${NodePath.join(Q, "apk.sha256")})"\n` : ""}  --notes "$(cat "$S/NOTES.txt")"
  --worktree ${relWt}
  --qa-dir "$S"${report.track !== "server-only" ? `\n  --android-text ${q(notes.slice(0, 300))}` : ""})
`,
  );
  NodeFS.writeFileSync(
    NodePath.join(S, "finish-launch.sh"),
    `#!/usr/bin/env bash
# Starts the detached post-release finisher (waits for live_verified). Run right after arm.sh prints ARMED.
set -uo pipefail
S=${S}
source "$S/finish-args.sh"
systemd-run --user --wait --pipe --collect bash ${NodePath.join(C.devTeam, "tools", "hbots-release-finish.sh")} --launch "\${FARGS[@]}" < /dev/null > "$S/finish-launch.log" 2>&1
rc=$?; echo "rc=$rc" >> "$S/finish-launch.log"; cat "$S/finish-launch.log"; exit $rc
`,
  );
  for (const f of ["prep-runner.sh", "arm.sh", "finish-launch.sh"])
    NodeFS.chmodSync(NodePath.join(S, f), 0o755);
  setAsideStaleTools();
  const prep = runLogged("bash", [NodePath.join(S, "prep-runner.sh")], {
    logFile: NodePath.join(S, "prep-runner.out"),
  });
  report.runnerPrep = { code: prep.code, seconds: prep.seconds, log: prep.log };
  log(
    `runner prepare/guards/dry-run: exit ${prep.code} in ${prep.seconds} s\n${tail(prep.log, 12)}`,
  );
  if (prep.code !== 0)
    throw new Stop("red", `the release runner's prepare/guards/dry-run failed; see ${prep.log}`);
  if (opt.push) {
    const p = git(WT, ["push", "origin", `${report.branch}:refs/heads/${report.branch}`], {
      allowFail: true,
    });
    report.pushed = p.code === 0;
    log(`push ${report.branch}: exit ${p.code} ${p.stderr.slice(0, 300)}`);
    if (p.code !== 0)
      report.reasons.push(
        `the push of ${report.branch} failed (never forced): ${p.stderr.slice(0, 200)}`,
      );
  } else {
    report.pushed = false;
    report.reasons.push(`${report.branch} is not pushed (run without --push)`);
  }
}

// ---------------------------------------------------------------- report and notify

function plainSummary() {
  const r = report;
  const n = r.nightly ? `nightly ${r.nightly.id}` : "the sync branch";
  const out = [];
  out.push(
    `UPSTREAM SYNC REPORT (daily job; nothing was armed, restarted or shipped). Run ${STAMP}, ${Math.round((Date.now() - T0) / 60000)} min.`,
  );
  if (r.outcome === "ready") {
    out.push(
      `hbots ${r.version} is READY TO SHIP from upstream ${n} (${r.commits ?? "?"} upstream commits): gates PASS, migration ${r.migrations.before}->${r.migrations.after} rehearsed in ${r.rehearsal?.steps?.migrate?.seconds} s, ${phoneCheckText(r.phoneCheck)}. It needs Harout's ship OK; ship folder ${r.shipDir}.`,
    );
  } else if (r.outcome === "held") {
    out.push(
      `Upstream ${n} (${r.commits} commits) is HELD for Harout, no release candidate: ${r.holds.map((h) => `${h.id}: ${h.why}`).join(" | ")}`,
    );
  } else if (r.outcome === "conflicts") {
    out.push(
      `Upstream ${n} (${r.commits} commits) STOPPED on merge conflicts it cannot resolve safely: ${r.stopReason}. Conflicted files ${r.conflicts?.total} (${JSON.stringify(r.conflicts?.tiers)}); list in ${NodePath.join(RUN_DIR, "report.md")}.`,
    );
  } else if (r.outcome === "red") {
    out.push(
      `Upstream ${n} STOPPED: ${r.stopReason}. Branch ${r.branch ?? "-"} kept, nothing shipped.`,
    );
  } else {
    out.push(`Sync stopped (${r.outcome}): ${r.stopReason ?? ""}`);
  }
  if (r.outcome !== "held" && r.holds?.length)
    out.push(`Also held: ${r.holds.map((h) => h.id).join(", ")}.`);
  if (r.outcome === "held" && r.conflictStops?.length)
    out.push(`Conflicts as well: ${r.conflictStops.join("; ")}.`);
  if (r.triage?.pushText) out.push(`What changed: ${r.triage.pushText}`);
  if (r.phoneCompat?.review?.length)
    out.push(
      `Phone-compat to review: ${r.phoneCompat.review.map((f) => `${f.key.split("::")[1]} (+${f.added.length})`).join(", ")}.`,
    );
  if (r.flakyRerun?.green) out.push(`Risk: ${flakyLine(r)}.`);
  if (r.reasons.length) out.push(`Notes: ${r.reasons.join("; ")}.`);
  return out.join("\n").slice(0, 1950);
}

function reportMarkdown() {
  const r = report;
  const lines = [`# Upstream sync ${STAMP}: ${r.outcome}`, "", plainSummary(), ""];
  if (r.holds?.length)
    lines.push("## Held", "", ...r.holds.map((h) => `- **${h.id}**: ${h.why}`), "");
  if (r.conflicts?.files?.length) {
    lines.push(
      "## Conflicted files",
      "",
      "| tier | our lines | path | why |",
      "| --- | --- | --- | --- |",
    );
    for (const c of r.conflicts.files)
      lines.push(`| ${c.tier} | ${c.own ?? ""} | \`${c.path}\` | ${c.reason} |`);
    lines.push("");
  }
  if (r.phoneCompat) {
    lines.push("## Phone-compat drift", "");
    for (const level of ["hold", "review", "safe"])
      for (const f of r.phoneCompat[level])
        lines.push(
          `- ${level}: \`${f.key}\` +${f.added.join(", ")}${f.removed.length ? ` -${f.removed.join(", ")}` : ""}`,
        );
    lines.push("");
  }
  if (r.triage)
    lines.push(
      "## Triage",
      "",
      r.triage.summary ?? "",
      "",
      ...(r.triage.decisions ?? []).map((d) => {
        const k = (r.decisionsKnown ?? []).find((x) => x.id === d.id);
        const note = k ? ` [already ${k.status} as \`${k.key}\`]` : "";
        return `- decision \`${d.id}\`${note}: ${d.whatChanged} (recommended: ${d.recommendation})`;
      }),
      "",
    );
  lines.push(
    "## Timings (s)",
    "",
    ...Object.entries(r.timings).map(([k, v]) => `- ${k}: ${v}`),
    `- total: ${Math.round((Date.now() - T0) / 1000)}`,
    "",
  );
  lines.push("## How to continue", "");
  if (r.outcome === "conflicts" && r.nightly) {
    lines.push(
      `Resolve by hand (or with a bot) in ${WT}: \`git switch -c sync/upstream-${r.nightly.id} ${r.baseSha.slice(0, 12)} && git merge --no-ff --no-commit ${r.nightly.tag}\`, run \`node scripts/personal/sync/resolve-migrations.ts --base ${r.mergeBase.slice(0, 12)} --upstream ${r.nightly.tag}\`, resolve, \`pnpm install --no-frozen-lockfile\`, \`node scripts/personal/sync/gen-route-tree.mjs\`, commit the merge, then \`node ~/.personal-bots/run/hbots-upstream-sync/sync.mjs --resume\` runs version, stage, gates, rehearsal, phone check and the ship folder.`,
    );
  } else if (r.outcome === "held") {
    lines.push(
      "Each hold needs Harout's call, or an engineering fix for a phone-compat hold, before this nightly can go in. Later nightlies hold for the same reason until it is settled. Decisions Harout makes go into scripts/personal/sync/held-upstream.json (held or accepted) on main.",
    );
  }
  return lines.join("\n") + "\n";
}

/** The live server posts an upstream_sync notice only from 1.68.2 on; an older one rejects it. */
function liveSupportsSyncNotice() {
  const dist = NodePath.join(C.releasesDir, report.liveRelease ?? "", "dist");
  try {
    for (const f of NodeFS.readdirSync(dist)) {
      if (
        f.endsWith(".mjs") &&
        /["'`]upstream_sync["'`]/.test(NodeFS.readFileSync(NodePath.join(dist, f), "utf8"))
      )
        return true;
    }
  } catch {}
  return false;
}

/** One line for the chat row: what happened, counts, whether there is a candidate. */
function noticeHeadline() {
  const r = report;
  const n = r.nightly ? `nightly ${r.nightly.id}` : "the sync branch";
  const count = (prefix) => (r.holds ?? []).filter((h) => h.id.startsWith(prefix)).length;
  if (r.outcome === "ready" && r.candidateOnly) {
    return `Upstream sync: candidate hbots ${r.version} from ${r.branch} staged, no new upstream (gates green, migration rehearsed in ${r.rehearsal?.steps?.migrate?.seconds ?? "?"} s).`;
  }
  if (r.outcome === "ready") {
    return `Upstream sync: ${n} ready, candidate hbots ${r.version} staged (gates green, migration rehearsed in ${r.rehearsal?.steps?.migrate?.seconds ?? "?"} s).`;
  }
  if (r.outcome === "held") {
    const parts = [
      [count("phone-compat:"), "phone-compat"],
      [count("decision:"), count("decision:") === 1 ? "decision" : "decisions"],
      [count("migrations-"), "migration"],
    ]
      .filter(([k]) => k > 0)
      .map(([k, w]) => `${k} ${w}`);
    if (r.conflictStops?.length) parts.push(`${r.conflicts?.total ?? "?"} conflicts`);
    return `Upstream sync: ${n} held (${parts.join(", ") || `${r.holds.length} items`}), no candidate.`;
  }
  if (r.outcome === "conflicts")
    return `Upstream sync: ${n} stopped on ${r.conflicts?.total ?? "?"} merge conflicts, no candidate.`;
  if (r.outcome === "red")
    return `Upstream sync: ${n} failed ${r.failedStep ?? "a check"} on the sync branch, no candidate.`;
  return `Upstream sync: stopped on an error, no candidate.`;
}

/** One short line per held item or stop reason; the report has the rest. */
function flakyLine(r) {
  return `flaky gate: red on the first run (${r.flakyRerun.firstRed.join("; ")}), green on an unchanged re-run of ${r.flakyRerun.release}; the test needs a fix`;
}

function noticeItems() {
  const r = report;
  const clip = (t, max = 200) => (t.length > max ? `${t.slice(0, max - 1)}…` : t);
  const items = [];
  for (const h of r.holds ?? []) {
    if (h.id === "triage-needs-judgment") continue; // the decisions themselves are listed
    if (h.id.startsWith("phone-compat:")) {
      const f = r.phoneCompat.hold.find((x) => h.id.endsWith(x.key.split("::")[1]));
      items.push(
        clip(`phone-compat: new ${f ? f.added.join(", ") : h.id} (${h.id.split(":")[1]})`),
      );
    } else items.push(clip(`${h.id.replace(/^decision:/, "decision: ")}: ${h.why}`));
  }
  if (r.outcome !== "conflicts")
    for (const s of r.conflictStops ?? []) items.push(clip(`conflicts: ${s}`));
  if (r.outcome === "conflicts") items.push(clip(`conflicts: ${r.stopReason}`));
  if (["red", "error"].includes(r.outcome)) items.push(clip(`${r.outcome}: ${r.stopReason ?? ""}`));
  if (r.flakyRerun?.green) items.push(clip(flakyLine(r)));
  if (r.phoneCompat?.review?.length)
    items.push(
      clip(
        `phone-compat to review: ${r.phoneCompat.review.map((f) => f.key.split("::")[1]).join(", ")}`,
      ),
    );
  return items;
}

function notify() {
  if (opt["no-notify"] || MODE === "preflight" || ["no-new", "busy"].includes(report.outcome))
    return;
  const r = report;
  const st = readState();
  // An error can come before a nightly is picked, so its reason is part of what "the same" means.
  const why = r.outcome === "error" ? (r.stopReason ?? "").slice(0, 200) : "";
  const key = `${r.nightly?.tag}|${r.baseSha}|${r.outcome}|${(r.holds ?? []).map((h) => h.id).join(",")}${why ? `|${why}` : ""}`;
  // Same nightly, same base, same stop: say it once.
  if (r.outcome !== "ready" && st.lastNotified?.key === key) {
    log("same stop as the last notice; not notified again");
    return;
  }
  const notice = {
    kind: "upstream_sync",
    threadId: C.notifyThread,
    nightly: r.nightly?.id ?? "none",
    outcome: ["ready", "held", "conflicts", "red"].includes(r.outcome) ? r.outcome : "error",
    headline: noticeHeadline(),
    items: noticeItems(),
    ...(r.outcome === "ready" ? { candidateVersion: r.version } : {}),
    reportPath: NodePath.join(RUN_DIR, "report.md"),
    writtenAt: new Date().toISOString(),
  };
  NodeFS.writeFileSync(NodePath.join(RUN_DIR, "notice.json"), JSON.stringify(notice, null, 2));
  if (!liveSupportsSyncNotice()) {
    // Never fall back to a release-waiter notice: it would name a release that
    // does not exist and tell the reader to re-arm.
    log(
      `notice: the live release ${r.liveRelease} predates upstream_sync notices; nothing posted (notice.json kept in the run folder)`,
    );
    r.reasons.push(
      `no chat notice: the live server (${r.liveRelease}) predates upstream_sync notices (from 1.68.2)`,
    );
    r.notified = false;
    return;
  }
  log(`notice: queued ${queueNotice(C.noticeBase, notice)}`);
  r.notified = true;
  saveState({ lastNotified: { key, at: new Date().toISOString() } });
}

// ---------------------------------------------------------------- main

async function main() {
  NodeFS.mkdirSync(C.stateDir, { recursive: true });
  try {
    takeLock();
  } catch (error) {
    report.outcome = "busy";
    report.stopReason = error.message;
    log(`STOP busy: ${error.message}`);
    return;
  }
  try {
    await step("preflight", preflight);
    if (MODE === "candidate") {
      const branch = gitText(WT, ["branch", "--show-current"]);
      const head = revParse(WT, "HEAD");
      if (!branch || branch === "main" || branch.endsWith("/main") || head === report.baseSha)
        throw new Stop(
          "error",
          `--candidate needs a branch with commits on top of ${report.baseRef} (on ${branch || "detached HEAD"})`,
        );
      if (!isAncestor(WT, report.baseSha, head))
        throw new Stop(
          "error",
          `${branch} does not contain ${report.baseRef}; rebase or merge it first`,
        );
      report.branch = branch;
      report.candidateOnly = true;
      report.nightly = null;
      report.migrations = { before: maxMigrationAt(report.baseSha) };
      report.commits = null;
      report.ownCommits = Number(gitText(WT, ["rev-list", "--count", `${report.baseSha}..HEAD`]));
      log(`candidate of ${branch}: ${report.ownCommits} commit(s) on top of ${report.baseRef}`);
    } else if (MODE === "resume") {
      const branch = gitText(WT, ["branch", "--show-current"]);
      if (!branch.startsWith("sync/upstream-"))
        throw new Stop(
          "error",
          `--resume needs a sync/upstream-* branch (on ${branch || "detached HEAD"})`,
        );
      report.branch = branch;
      report.baseSha = gitText(WT, ["merge-base", "HEAD", report.baseSha]);
      const tag = gitLines(WT, ["tag", "--merged", "HEAD", "-l", "v*-nightly.*"]);
      const pickTag = pickNightly(tag, []).next;
      report.nightly = pickTag
        ? { tag: pickTag, sha: revParse(WT, pickTag), id: nightlyId(pickTag), skipped: [] }
        : null;
      report.migrations = { before: maxMigrationAt(report.baseSha) };
      report.commits = report.nightly
        ? Number(gitText(WT, ["rev-list", "--count", `${report.baseSha}..HEAD`]))
        : null;
    } else {
      const next = await step("pick", pick);
      if (!next) {
        report.outcome = "no-new";
        log("no nightly newer than the last merged one; nothing to do");
        return;
      }
      await step("analyse", analyse);
      if (MODE === "preflight") {
        report.outcome = "preflight";
        return;
      }
      if (!opt["no-triage"] && !opt["no-agent"]) await step("triage", triage);
      await step("decide", decide);
      await step("merge", merge);
    }
    await step("version", bumpVersion);
    await step("stage", stage);
    await step("gates", gatesWithRepair);
    await step("rehearsal", rehearsal);
    await step("phone-check", phoneCheck);
    await step("ship", ship);
    report.outcome = "ready";
  } catch (error) {
    if (error instanceof Stop) {
      report.outcome = error.outcome;
      report.stopReason = error.message;
      log(`STOP ${error.outcome}: ${error.message}`);
    } else {
      report.outcome = "error";
      report.stopReason = String(error?.stack ?? error);
      log(`ERROR ${report.stopReason}`);
    }
  } finally {
    report.totalSeconds = Math.round((Date.now() - T0) / 1000);
    try {
      notify();
    } catch (e) {
      log(`notify failed: ${e.message}`);
    }
    NodeFS.writeFileSync(NodePath.join(RUN_DIR, "report.json"), JSON.stringify(report, null, 2));
    NodeFS.writeFileSync(NodePath.join(RUN_DIR, "report.md"), reportMarkdown());
    if (MODE !== "preflight") {
      saveState({
        lastRun: STAMP,
        lastOutcome: report.outcome,
        lastNightly: report.nightly?.tag ?? null,
        lastBase: report.baseSha ?? null,
        lastRunDir: RUN_DIR,
        ...(report.outcome === "ready"
          ? {
              lastReady: {
                version: report.version,
                release: report.release,
                branch: report.branch,
                shipDir: report.shipDir,
              },
            }
          : {}),
      });
    }
    NodeFS.writeFileSync(NodePath.join(RUN_DIR, "report.json"), JSON.stringify(report, null, 2));
    log(
      `outcome ${report.outcome} in ${report.totalSeconds} s; report ${NodePath.join(RUN_DIR, "report.md")}`,
    );
    dropLock();
  }
}

await main();
markFinished(C.stateDir, process.env.INVOCATION_ID, report.outcome);
process.exitCode = report.outcome === "error" || report.outcome === "busy" ? 1 : 0;
