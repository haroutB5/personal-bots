#!/usr/bin/env node
// hbots release runner for Linux (Omarchy). One tested, parameterised tool that replaces the per-version waiters.
// Port of run/hbots-release.ps1 (Windows). Modes (mutually exclusive):
//   --prepare      once per release after the builder's gate evidence and the pushed notes: tools copy (git archive
//                  of scripts/personal at --main-sha), seal of the staged artifact, then every guard.
//   --guards-only  every guard, exit 0/1. Nothing waits, nothing restarts.
//   --dry-run      guards + one idle look + the plan with timings; --verify-live also runs the post-restart
//                  verification read-only against the live server when the release is already live.
//   (default)      the waiter: guards -> idle gate -> heavy-job lock -> seal re-verify -> (backup, + compact with
//                  --compact-db) -> restart -> smoke with extended checks -> app sheet -> notice. A failed smoke
//                  rolls the binary back. With --compact-db, a failed VACUUM restores the verified backup first.
// Start it with hbots-release-launch.mjs: the runner must live OUTSIDE hbots.service's cgroup, because the restart
// it performs would otherwise kill it. The live database is never opened by this tool.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { artifactNames, loadConfig, modeOf } from "./lib/config.mjs";
import { OPTIONS, assertParams } from "./lib/options.mjs";
import { errMsg, makeRun, readJson, round1, run, runAsync, systemctl } from "./lib/util.mjs";
import { checkPins, writePins } from "./lib/pins.mjs";
import { treeInfo, verifySeal, writeLegacySeal, writeSeal } from "./lib/seal.mjs";
import { liveMigrationBefore, runGuards, smokeCli, testActiveRelease } from "./lib/guards.mjs";
import {
  heavyLockHeld,
  quickIdleCheck,
  sendWaitingAlerts,
  takeHeavyLock,
  waitingSummary,
  waitForIdle,
} from "./lib/idle.mjs";
import { selfStats } from "./lib/proc.mjs";
import {
  DATABASES,
  copyStopped,
  listBackups,
  pruneBackups,
  stamp,
  verifyBackup,
  verifyDatabaseCopy,
  writeManifest,
} from "./lib/backup.mjs";
import { compactDatabase, compactDiskPlan, liveDatabaseName } from "./lib/compact.mjs";
import { watchStart } from "./lib/restarts.mjs";
import { postActivation, waitAlive } from "./lib/verify.mjs";
import { liveLine, sendReleaseNotice, updateAppSheet } from "./lib/sheet.mjs";

function setCurrent(cfg, release) {
  NodeFS.writeFileSync(cfg.currentTxt, `${release}\n`);
  return NodeFS.readFileSync(cfg.currentTxt, "utf8").trim();
}

const gb = (bytes) => `${(Number(bytes) / 1024 ** 3).toFixed(2)} GB`;

// Without this marker the old server treats the restart as the host going offline and deletes its Cloudflare
// tunnel; the relay then provisions a new UUID and the public hostname takes 1-2 minutes to route to it.
function markUpdateRestart(cfg, note) {
  NodeFS.mkdirSync(cfg.runtimeDir, { recursive: true });
  const marker = NodePath.join(cfg.runtimeDir, "desktop-update-restart");
  NodeFS.writeFileSync(marker, `${new Date().toISOString()}\n`);
  note("update-restart marker written (tunnel kept across the restart)");
}

/**
 * Writes a waiting notice into the app's release-notice inbox. The wait can run
 * for hours, the server that will post it may be the old release (or restarting),
 * and the wait ends seconds after the last alert, so the runner delivers the file
 * itself: it waits in the inbox and the first server that sweeps posts it once.
 * `noticeFile` in the result tells the server's own scan not to queue a duplicate.
 */
function queueWaitingNotice(cfg, a, names, alert) {
  const threadId = String(a["notify-thread"] ?? "").trim();
  if (!threadId) return null;
  const dir = NodePath.join(cfg.baseDir, "personal", "release-notices");
  NodeFS.mkdirSync(dir, { recursive: true });
  const file = NodePath.join(
    dir,
    `${Date.now()}-${a.version}-waiting-${process.pid}-${alert.minutes}.json`,
  );
  NodeFS.writeFileSync(
    file,
    `${JSON.stringify({
      threadId,
      version: a.version,
      release: a.release,
      outcome: "waiting",
      detail: alert.summary.slice(0, 2000),
      logPath: names.log,
      writtenAt: new Date().toISOString(),
    })}\n`,
    { flag: "wx" },
  );
  return file;
}

/** pids that hold the database files open, read from /proc/<pid>/fd links (a readlink, never an open of the DB). */
function dbHolders(cfg) {
  const holders = [];
  const prefixes = DATABASES.map((name) => NodePath.join(cfg.stateDir, name));
  for (const name of NodeFS.readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    let fds;
    try {
      fds = NodeFS.readdirSync(`/proc/${name}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const link = NodeFS.readlinkSync(`/proc/${name}/fd/${fd}`);
        if (prefixes.some((prefix) => link.startsWith(prefix))) {
          holders.push(Number(name));
          break;
        }
      } catch {}
    }
  }
  return holders;
}

function lastStartOffset(file, release) {
  try {
    const text = NodeFS.readFileSync(file, "latin1");
    const re = new RegExp(`^=== \\S+ serve release ${release} `, "gm");
    let at = -1;
    for (let m = re.exec(text); m; m = re.exec(text)) at = m.index;
    return at;
  } catch {
    return -1;
  }
}

function planTable(cfg, a, skipBackup, guardSeconds) {
  const stable = Number(a["stable-seconds"] ?? cfg.stableSeconds);
  const looks = cfg.quietLooks * (cfg.lookMs / 1000);
  const reported = cfg.reportLooks * (cfg.reportLookMs / 1000);
  const rows = [
    [
      `idle gate: ${cfg.reportLooks} quiet looks ${cfg.reportLookMs / 1000} s apart when the server reports idle, else ${cfg.quietLooks} looks ${cfg.lookMs / 1000} s apart (longer while busy or a build holds the lock)`,
      Math.min(reported, looks),
      looks,
    ],
    ["heavy-job lock taken, seal re-verify, quick idle check", 4, 10],
    ...(skipBackup
      ? []
      : [
          [
            "backup: server stopped, reflink copy, started again (btrfs; the integrity check runs after, in the background)",
            8,
            25,
          ],
        ]),
    ...(a["compact-db"]
      ? [
          [
            `compact db: verify the stopped copy (full integrity_check), checkpoint, auto_vacuum=INCREMENTAL, VACUUM, rebuild search index, quick_check (hard limit ${Math.round(cfg.compactTimeoutMs / 1000)} s)`,
            240,
            Math.max(300, Math.round(cfg.compactTimeoutMs / 1000) + 60),
          ],
        ]
      : []),
    ["restart to server up (systemctl restart + server.json)", 6, 20],
    [`smoke stability window (${stable} s; checks A run inside it)`, stable + 3, stable + 8],
    ["checks B (log scans) + sheet + notice", 1, 3],
  ];
  let low = guardSeconds;
  let high = guardSeconds;
  for (const [, l, h] of rows) {
    low += l;
    high += h;
  }
  return { rows, low, high };
}

async function main() {
  const { values: a } = NodeUtil.parseArgs({ options: OPTIONS, strict: true });
  const cfg = loadConfig();
  cfg.notifyThread = String(a["notify-thread"] ?? "").trim();
  cfg.ignoreServerReport = a["ignore-server-report"] === true;
  if (a.help) {
    console.log(
      NodeFS.readFileSync(new URL(import.meta.url), "utf8")
        .split("\n")
        .slice(1, 12)
        .map((l) => l.replace(/^\/\/ ?/, ""))
        .join("\n"),
    );
    return 0;
  }
  if (a["write-pins"]) {
    const pins = writePins(cfg);
    console.log(`PINS.json written (${Object.keys(pins.files).length} files).`);
    return 0;
  }
  const mode = modeOf(a);
  const names = artifactNames(cfg, a);
  if ((a.prepare ? 1 : 0) + (a["guards-only"] ? 1 : 0) + (a["dry-run"] ? 1 : 0) > 1)
    throw new Error("Pick one of --prepare, --guards-only and --dry-run.");
  assertParams(a, mode);
  if (a["max-wait-hours"]) cfg.marathonMs = Number(a["max-wait-hours"]) * 3_600_000;
  else if (!cfg.test) cfg.marathonMs = 48 * 3_600_000;
  const armedAt = new Date().toISOString();
  const ctx = makeRun({
    mode,
    logFile: names.log,
    resultFile: names.result,
    initial: {
      runner: "hbots-release.mjs (linux)",
      mode,
      concurrency: 5,
      attempt: 1,
      version: a.version,
      release: a.release,
      rollback: a.rollback,
      mainSha: a["main-sha"],
      notifyThread: a["notify-thread"],
      armedAt,
      idleAt: null,
      activatedAt: null,
      verifiedAt: null,
      backupExit: null,
      backupPath: null,
      restartExit: null,
      smokeExit: null,
      logErrors: null,
      logWarnings: null,
      liveVersion: null,
      rollbackExit: null,
      rollbackSmokeExit: null,
      error: null,
      host: "omarchy",
      node: process.version,
      runnerPid: process.pid,
      ...(cfg.test ? { testOverrides: true } : {}),
    },
  });
  const { result, timings, note, save, step } = ctx;
  const total0 = Date.now();
  const flags = {};
  let heavy = null;
  let activationStarted = false;

  const rollback = async (reason) => {
    save("rolling_back", { error: String(reason).slice(0, 800) });
    note(`ROLLBACK: ${reason}`);
    try {
      setCurrent(cfg, a.rollback);
      markUpdateRestart(cfg, note);
      // A crash loop can have used up the unit's start limit, which would refuse this restart too.
      systemctl(["reset-failed", cfg.unit]);
      const restarted = systemctl(["restart", cfg.unit]);
      result.rollbackExit = restarted.code;
      note(
        `rollback: systemctl restart ${cfg.unit} exit=${restarted.code} ${restarted.out.slice(0, 160)}`,
      );
      if (restarted.code !== 0)
        throw new Error(`systemctl restart failed: ${restarted.out.slice(0, 200)}`);
      // One crash is allowed here: there is nothing left to roll back to, and smoke still wants a stable server.
      const watch = watchStart(cfg, { allowed: 1 });
      const state = await waitAlive(cfg, a.rollback, cfg.startTimeoutMs, watch);
      if (!state) throw new Error("server did not come back on the rollback release in time");
      const smoke = await runAsync(
        cfg.node,
        [
          smokeCli(cfg, names),
          "smoke",
          "--root",
          "dev",
          "--expect-release",
          a.rollback,
          "--stable-seconds",
          String(Math.min(60, Number(a["stable-seconds"] ?? cfg.stableSeconds))),
          "--start-timeout",
          String(Math.round(cfg.startTimeoutMs / 1000)),
        ],
        { env: { ...process.env, HOME: cfg.test ? NodePath.dirname(cfg.home) : process.env.HOME } },
      );
      result.rollbackSmokeExit = smoke.code;
      for (const line of smoke.out.split("\n")) note(`rollback smoke ${line}`);
      if (smoke.code !== 0) throw new Error(`rollback smoke failed (exit ${smoke.code})`);
      save("rolled_back");
      note(`rolled back cleanly to ${a.rollback}`);
    } catch (error) {
      save("rollback_failed", {
        error: `${String(reason).slice(0, 500)} / rollback: ${errMsg(error)}`.slice(0, 900),
      });
      note(`ROLLBACK FAILED: ${errMsg(error)}`);
    }
  };

  try {
    save("starting");
    note(
      `Runner ${mode} for ${a.version} (${a.release}), rollback ${a.rollback}, notes commit ${a["main-sha"]}${cfg.test ? " [TEST OVERRIDES]" : ""}. node ${process.version}, pid ${process.pid}.`,
    );

    if (mode === "prepare") {
      assertParams(a, mode);
      await step("prepare.pinned-helpers", async () => {
        note(`Pinned helpers match (${checkPins(cfg)} files).`);
      });
      await step("prepare.tools-copy", async () => {
        const tmp = NodeFS.mkdtempSync(NodePath.join(cfg.run, `.hbots-tools-${a.version}-`));
        try {
          const tar = NodePath.join(tmp, "a.tar");
          const x = NodePath.join(tmp, "x");
          NodeFS.mkdirSync(x);
          const arch = run(
            "git",
            [
              "-C",
              a["repo-root"],
              "archive",
              "--format=tar",
              "-o",
              tar,
              a["main-sha"],
              "scripts/personal",
            ],
            { timeout: 120_000 },
          );
          if (arch.code !== 0)
            throw new Error(
              `git archive of scripts/personal at ${a["main-sha"]} failed (is the commit fetched?): ${arch.err.slice(0, 200)}`,
            );
          if (run("tar", ["-xf", tar, "-C", x]).code !== 0) throw new Error("tar extract failed.");
          const fresh = await treeInfo(cfg, NodePath.join(x, "scripts"));
          if (NodeFS.existsSync(names.tools)) {
            const have = await treeInfo(cfg, NodePath.join(names.tools, "scripts"));
            if (have.sha256 !== fresh.sha256)
              throw new Error(
                `Existing ${names.tools} differs from git archive of ${a["main-sha"]} (${have.files} vs ${fresh.files} files). Remove that folder (a plain copy, no symlinks) and run --prepare again.`,
              );
            note(
              `Tools copy ${names.tools} already matches git archive of ${a["main-sha"]} (${fresh.files} files).`,
            );
          } else {
            NodeFS.mkdirSync(names.tools, { recursive: true });
            NodeFS.cpSync(NodePath.join(x, "scripts"), NodePath.join(names.tools, "scripts"), {
              recursive: true,
            });
            note(
              `Tools copy written: ${names.tools} (${fresh.files} files, whole scripts/personal tree of ${a["main-sha"]}).`,
            );
          }
        } finally {
          if (NodePath.basename(tmp).startsWith(".hbots-tools-"))
            NodeFS.rmSync(tmp, { recursive: true, force: true });
        }
      });
      await step("prepare.seal", async () => {
        if (a["legacy-no-evidence"]) flags.seal = await writeLegacySeal(cfg, a, names, note);
        else flags.seal = await writeSeal(cfg, a, names, note);
      });
      const g = await runGuards(cfg, a, names, ctx, flags);
      result.sealSha256 = (await import("./lib/util.mjs")).sha256File(names.seal);
      save("prepared");
      note(
        `PREPARED ${a.version} (${a.release}) in ${round1((Date.now() - total0) / 1000)} s. Next: --dry-run, then the launcher when the CTO steers SHIP. Backup: ${g.skipBackup ? "skipped (no migration)" : "planned"}.`,
      );
      return 0;
    }

    save("guards");
    const g = await runGuards(cfg, a, names, ctx, flags);
    result.sealSha256 = (await import("./lib/util.mjs")).sha256File(names.seal);
    const guardSeconds = Object.entries(timings)
      .filter(([k]) => k.startsWith("guards."))
      .reduce((s, [, v]) => s + v, 0);

    if (mode === "guards") {
      save("guards_ok");
      note(`All guards passed in ${round1((Date.now() - total0) / 1000)} s.`);
      return 0;
    }

    if (mode === "dryrun") {
      const idle = await step("idle.one-look", () => quickIdleCheck(cfg, cfg.quickCheckMs));
      result.idleLook = idle.idle ? "idle" : `busy: ${idle.reasons.join(" ")}`;
      const lock = heavyLockHeld(cfg.heavyLock);
      result.heavyLockHeld = lock.held;
      note(
        `Idle look now: ${result.idleLook}; heavy-job lock ${lock.held ? `HELD (${lock.holder})` : "free"} (server report: ${idle.look?.activity.why ?? idle.look?.activity.state ?? "none"}; a real run waits while the lock is held).`,
      );
      const active = testActiveRelease(cfg, a, { allowTarget: true });
      result.activeRelease = active;
      if (a["verify-live"]) {
        if (active === a.release) {
          const stable = Number(a["stable-seconds"] || 20);
          const server = readJson(cfg.serverJson);
          const logFile = String(server.logFile);
          const start = lastStartOffset(logFile, a.release);
          const size = NodeFS.statSync(logFile).size;
          const vctx = {
            expVersion: a.version,
            serverLog: logFile,
            logByte: start >= 0 ? start : Math.max(0, size - 65536),
            restartExit: 0,
            skipStartupMarker: start < 0,
          };
          result.verifyLiveLogFrom = vctx.logByte;
          save("verify_live");
          const pa = await step("verifylive.post-activation (smoke+checks)", () =>
            postActivation(cfg, a, names, vctx, stable, result, timings, note),
          );
          result.smokeExit = pa.smokeExit;
          if (pa.smokeExit !== 0) {
            result.error = pa.error ?? `smoke exit ${pa.smokeExit}`;
            throw new Error(`VerifyLive failed: ${result.error}`);
          }
        } else note(`VerifyLive skipped: active release is ${active}, not ${a.release}.`);
      }
      const plan = planTable(cfg, a, g.skipBackup, guardSeconds);
      result.plan = plan;
      const backups = listBackups(cfg);
      result.backupKeep = Number(a["backup-keep"]);
      result.backupsWouldPrune = g.skipBackup
        ? []
        : backups.slice(Math.max(0, Number(a["backup-keep"]) - 1));
      note(
        g.skipBackup
          ? `No backup planned (no migration); ${backups.length} timestamp backups stay as they are.`
          : `Backup retention: ${backups.length} now; the fresh one makes ${backups.length + 1}; --backup-keep ${a["backup-keep"]} would prune ${result.backupsWouldPrune.length}${result.backupsWouldPrune.length ? `: ${result.backupsWouldPrune.join(", ")}` : ""}.`,
      );
      if (a["compact-db"]) {
        const name = liveDatabaseName(cfg);
        if (name) {
          const plan = compactDiskPlan(cfg, name, cfg.compactFreeBytes);
          result.compactPlan = {
            database: name,
            bytes: plan.bytes,
            freeBytes: plan.free,
            neededBytes: plan.needed,
            ok: plan.ok,
            timeoutMs: cfg.compactTimeoutMs,
          };
          note(
            `Database compact planned: ${name} ${(plan.bytes / 1024 ** 3).toFixed(2)} GB, ${(plan.free / 1024 ** 3).toFixed(1)} GB free, ${(plan.needed / 1024 ** 3).toFixed(1)} GB needed (database plus 2 GB), hard limit ${Math.round(cfg.compactTimeoutMs / 1000)} s.`,
          );
        } else note("Database compact planned, but the state folder holds no database.");
      }
      Object.assign(result, { selfStats: selfStats(null) });
      save("dryrun_ok");
      note("");
      note(
        `DRY RUN OK for ${a.version} (${a.release}): every guard passed; backup, restart and notice were NOT run.`,
      );
      for (const [k, v] of Object.entries(timings))
        note(`  ${k.padEnd(48)} ${String(v).padStart(7)} s`);
      note("Planned (not run in a dry run; estimates):");
      for (const [label, l, h] of plan.rows)
        note(`  ${label.padEnd(100)} ${l === h ? l : `${l}-${h}`} s`);
      note(
        `  EXPECTED arm -> verified, idle from the start: ${Math.round(plan.low)}-${Math.round(plan.high)} s (${round1(plan.low / 60)}-${round1(plan.high / 60)} min; 1.66.95 took 6 min)`,
      );
      return 0;
    }

    // ---- real run ----
    save("waiting_for_idle");
    if (g.skipBackup) result.backupSkipped = true;
    const waitStart = Date.now();
    result.idleLooks = [];
    const orphanSince = new Map();
    const alerted = new Set();
    const loggedIgnored = new Set();
    let confirmed = false;
    while (!confirmed) {
      if (Date.now() - waitStart > cfg.marathonMs)
        throw new Error(
          `No quiet window within ${round1(cfg.marathonMs / 3_600_000)} hours; nothing was activated.`,
        );
      const waited = await waitForIdle(cfg, {
        orphanSince,
        onLook: (entry, quiet) => {
          result.idleLooks.push(entry);
          if (result.idleLooks.length > 60) result.idleLooks.shift();
          result.blockers = entry.blockers;
          for (const p of entry.blockers.filter((p) => p.ignored)) {
            if (!loggedIgnored.has(p.pid)) {
              loggedIgnored.add(p.pid);
              note(
                `orphan ignored after 10 minutes: pid=${p.pid} cmd=${JSON.stringify(p.cmd)} age=${p.ageSec}s`,
              );
            }
          }
          const summary = waitingSummary(entry.blockers, entry.busyReason);
          for (const alert of sendWaitingAlerts({
            elapsedMs: Date.now() - waitStart,
            alerted,
            version: a.version,
            summary: summary.short,
            minutes: cfg.waitingAlertMinutes,
            send: (text) => {
              const r = run(
                cfg.notifySend,
                [
                  "--app-name=omarchy-action",
                  "--urgency=critical",
                  "--expire-time=20000",
                  "--icon=dialog-warning",
                  text,
                ],
                { timeout: 5000 },
              );
              return { exit: r.code, error: r.code === 0 ? null : r.err.slice(0, 200) };
            },
            deliver: (alert) =>
              queueWaitingNotice(cfg, a, names, { ...alert, summary: summary.full }),
          })) {
            result.waitingAlert = { ...alert, at: new Date().toISOString() };
            result.waitingAlerts = [...(result.waitingAlerts ?? []), result.waitingAlert].slice(-4);
            note(
              `waiting alert ${alert.minutes}m notification exit=${alert.exit}${alert.error ? ` error=${alert.error}` : ""} notice=${alert.noticeFile ?? "none"}: ${alert.desktop}`,
            );
          }
          save("waiting_for_idle");
          note(
            entry.busyReason
              ? `busy ${entry.busyReason}`
              : `quiet ${quiet}/${entry.needed} cpu=${entry.cpu}s (server report: ${entry.serverReport})`,
          );
        },
      });
      if (!waited.idle)
        throw new Error(`Still busy after ${round1(waited.waitedS / 3600)} hours; not restarted.`);
      // From here a build cannot start (heavy-job.sh waits on the lock) until the release is verified.
      heavy = await takeHeavyLock(cfg.heavyLock, `hbots-release ${a.version}`);
      if (!heavy) {
        note("heavy-job lock is held (a build started): back to waiting");
        continue;
      }
      note(`heavy-job lock taken (holder pid ${heavy.pid}) until the release is verified`);
      testActiveRelease(cfg, a);
      await step("seal.reverify-before-restart", () => verifySeal(cfg, a, names));
      const quick = await quickIdleCheck(cfg, cfg.quickCheckMs, { ignoreLock: true, orphanSince });
      if (!quick.idle) {
        note(`work resumed before the restart (${quick.reasons.join(" ")}): back to waiting`);
        heavy.release();
        heavy = null;
        continue;
      }
      confirmed = true;
    }
    result.idleAt = new Date().toISOString();
    timings["idle.wait"] = round1((Date.now() - waitStart) / 1000);
    note(
      `Idle confirmed; ${g.skipBackup ? "no backup (no migration)" : a["compact-db"] ? "backup and compact with the server stopped" : "backup with the server stopped"}, then activation -> ${a.release}`,
    );

    const before = readJson(cfg.serverJson);
    let serverLog = String(before.logFile);
    let logByte = NodeFS.statSync(serverLog).size;
    save("activating");
    activationStarted = true;
    const restart0 = Date.now();
    setCurrent(cfg, a.release);
    markUpdateRestart(cfg, note);
    let backupDir = null;
    if (!g.skipBackup) {
      save("backing_up");
      backupDir = NodePath.join(cfg.backups, stamp());
      result.backupPath = backupDir;
      const startedAt = Date.now();
      const stop = systemctl(["stop", cfg.unit]);
      const oldPid = Number(before.pid);
      const inactive = systemctl(["is-active", cfg.unit]).out.trim();
      const holders = dbHolders(cfg);
      let copyError = null;
      try {
        if (stop.code !== 0 || inactive !== "inactive")
          throw new Error(
            `could not stop ${cfg.unit}: ${stop.out.slice(0, 160)} (state ${inactive})`,
          );
        if (NodeFS.existsSync(`/proc/${oldPid}`))
          throw new Error(`old server pid ${oldPid} is still alive after the stop`);
        if (holders.length)
          throw new Error(`pid(s) ${holders.join(",")} still hold the database open; not copying`);
        const copied = copyStopped(cfg, backupDir, { allowSlow: a["allow-slow-backup"] });
        writeManifest(backupDir, {
          schema: 1,
          method: "stopped-reflink-copy",
          root: "dev",
          createdAt: new Date().toISOString(),
          release: a.rollback,
          files: copied,
          validation: null,
        });
        result.backupExit = 0;
        note(
          `backup copy written with the server stopped: ${backupDir} (${round1((Date.now() - startedAt) / 1000)} s stopped)`,
        );
        if (a["compact-db"]) {
          const name = liveDatabaseName(cfg);
          result.compact = {
            flag: true,
            database: name,
            backupPath: backupDir,
            timeoutMs: cfg.compactTimeoutMs,
          };
          if (!name) throw new Error("the state folder holds no database to compact");
          const verified = await step("backup.verify-before-compact", () =>
            verifyDatabaseCopy(cfg, backupDir, name, liveMigrationBefore(a)),
          );
          Object.assign(result.compact, {
            backupVerified: true,
            backupBytes: verified.bytes,
            backupSha256: verified.sha256,
          });
          note(
            `compact: backup of ${name} verified before VACUUM (${gb(verified.bytes)}, migration ${verified.mig}, integrity ok, sha256 ${verified.sha256.slice(0, 12)}).`,
          );
        }
      } catch (error) {
        copyError = error;
      }
      if (copyError) {
        result.backupExit = 1;
        if (result.compact)
          Object.assign(result.compact, {
            ok: false,
            exit: 1,
            phase: result.compact.backupVerified ? "copy" : "backup-verify",
            error: errMsg(copyError),
          });
        setCurrent(cfg, a.rollback);
        systemctl(["start", cfg.unit]);
        throw Object.assign(
          new Error(`Backup failed, server restarted on ${a.rollback}: ${errMsg(copyError)}`),
          { noRollback: true },
        );
      }
      if (a["compact-db"] && result.compact?.backupVerified) {
        const c = await step("compact.database", () =>
          compactDatabase(cfg, result.compact.database, {
            timeoutMs: cfg.compactTimeoutMs,
            freeBytes: cfg.compactFreeBytes,
            backupDir,
            backupSha256: result.compact.backupSha256,
            note,
          }),
        );
        Object.assign(result.compact, c);
        save();
        if (c.skipped) note(`compact skipped: ${c.reason}`);
        else if (c.ok)
          note(
            `compact done: ${result.compact.database} ${gb(c.beforeBytes)} -> ${gb(c.afterBytes)} in ${c.seconds} s (auto_vacuum ${c.autoVacuum}, free pages ${c.freelistAfter}, ${c.check} ${c.checkResult}).`,
          );
        else
          note(
            `compact FAILED: ${c.error}; restored the database from the verified backup (sha256 match ${c.restoreVerified}). The release continues.`,
          );
      }
      timings["backup.stopped-window"] = round1((Date.now() - startedAt) / 1000);
      const started = systemctl(["start", cfg.unit]);
      result.restartExit = started.code;
      if (started.code !== 0)
        throw new Error(`systemctl start failed: ${started.out.slice(0, 300)}`);
    } else {
      const restarted = systemctl(["restart", cfg.unit]);
      result.restartExit = restarted.code;
      note(`systemctl restart ${cfg.unit} exit=${restarted.code} ${restarted.out.slice(0, 160)}`);
      if (restarted.code !== 0)
        throw new Error(`systemctl restart failed: ${restarted.out.slice(0, 300)}`);
    }
    const watch = watchStart(cfg);
    const state = await waitAlive(cfg, a.release, cfg.startTimeoutMs, watch);
    timings.restart = round1((Date.now() - restart0) / 1000);
    if (!state)
      throw new Error(
        `server did not come back on ${a.release} within ${Math.round(cfg.startTimeoutMs / 1000)} s`,
      );
    result.activatedAt = state.startedAt ?? new Date().toISOString();
    if (String(state.logFile) !== serverLog) {
      serverLog = String(state.logFile);
      logByte = 0;
    }
    result.serverLog = serverLog;
    result.logFromByte = logByte;
    note(
      `server back: pid ${state.pid} release ${state.release} (${timings.restart} s from the restart call)`,
    );

    // The backup copy is checked at background priority while the new release is already up.
    const backupCheck = backupDir
      ? verifyBackup(cfg, backupDir, liveMigrationBefore(a)).then(
          (r) => ({ ok: true, r }),
          (e) => ({ ok: false, e }),
        )
      : null;

    save("smoking");
    const vctx = {
      expVersion: a.version,
      serverLog,
      logByte,
      restartExit: result.restartExit,
      skipStartupMarker: false,
      watch,
    };
    const stable = Number(a["stable-seconds"] ?? cfg.stableSeconds);
    const pa = await step("post.activation (smoke + checks)", () =>
      postActivation(cfg, a, names, vctx, stable, result, timings, note),
    );
    result.smokeExit = pa.smokeExit;
    result.serverCrashed = vctx.crashed ?? null;
    if (pa.error) result.error = pa.error;
    if (pa.smokeExit !== 0) {
      save();
      throw new Error(pa.error || `Release smoke failed, exit ${pa.smokeExit}.`);
    }
    result.verifiedAt = new Date().toISOString();
    result.liveVersion = a.version;
    heavy?.release();
    heavy = null;
    timings.armToVerified = round1((Date.now() - total0) / 1000);
    timings.restartToVerified = round1((Date.now() - restart0) / 1000);
    save("live_verified");
    if (backupCheck) {
      const bc = await backupCheck;
      if (bc.ok) {
        result.backupVerified = true;
        result.backupMaxMigration = bc.r.mig;
        result.backupChatRows = bc.r.rows;
        result.backupMemoryRows = bc.r.mem;
        timings["backup.verify-background"] = bc.r.seconds;
        const pruned = pruneBackups(cfg, Number(a["backup-keep"]));
        result.backupKeep = Number(a["backup-keep"]);
        result.backupsPruned = pruned;
        note(
          `Verified fresh backup ${backupDir} (migration ${bc.r.mig}, integrity ok, chat rows ${bc.r.rows}, memory rows ${bc.r.mem}); pruned ${pruned.length}${pruned.length ? `: ${pruned.join(", ")}` : ""}.`,
        );
      } else {
        result.backupVerified = false;
        result.backupError = errMsg(bc.e);
        result.error = `release is live but the fresh backup failed its check: ${result.backupError}`;
        note(`WARNING: ${result.error}`);
      }
      save();
    }
    try {
      const t = Date.now();
      updateAppSheet(a, liveLine(a, result), note);
      timings["sheet-update"] = round1((Date.now() - t) / 1000);
    } catch (error) {
      result.error = errMsg(error);
      save("live_verified_doc_update_failed");
      note(`App sheet update failed: ${result.error}`);
    }
    result.selfStats = selfStats(process.env.HBOTS_RELEASE_UNIT);
    save();
    note(
      `Done: ${result.status} in ${timings.armToVerified} s from start (restart to verified ${timings.restartToVerified} s). Runner cpu ${result.selfStats.cpuSeconds ?? "?"} s, peak RSS ${result.selfStats.peakRssMb ?? "?"} MB.`,
    );
    return 0;
  } catch (error) {
    result.error = errMsg(error);
    heavy?.release?.();
    if (result.status === "live_verified") save("live_verified_doc_update_failed");
    else if (
      activationStarted &&
      !error.noRollback &&
      ["activating", "backing_up", "smoking"].includes(result.status)
    ) {
      if (result.smokeExit == null) result.smokeExit = 1;
      await rollback(result.error);
    } else if (result.status === "rolling_back") save("rollback_failed");
    else save("failed");
    result.selfStats = selfStats(process.env.HBOTS_RELEASE_UNIT);
    note(`FAILED: ${result.error}`);
    save();
    return 1;
  } finally {
    try {
      heavy?.release?.();
    } catch {}
    if (mode === "run") await sendReleaseNotice(cfg, a, result, names.log, note, save);
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(errMsg(error));
    process.exitCode = 2;
  },
);
