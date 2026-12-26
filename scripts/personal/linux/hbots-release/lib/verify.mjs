// Post-activation verification. Smoke (stability window) runs as a child while checks A run here; checks B
// (log scans) run after smoke. No check reads the live database: migration evidence comes from the startup log.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { readJson, runAsync, sleep, round1, errMsg } from "./util.mjs";
import {
  cgroupOfPid,
  descendants,
  distinctListeners,
  listenerPids,
  liveState,
  niceOfPid,
  procSnapshot,
} from "./proc.mjs";
import { smokeCli } from "./guards.mjs";

export function serverPort(cfg) {
  const rt = readJson(NodePath.join(cfg.stateDir, "server-runtime.json"));
  const fromOrigin = /:(\d+)\/?$/.exec(String(rt?.origin ?? ""))?.[1];
  return Number(rt?.port ?? fromOrigin ?? cfg.port);
}

async function http(url, { method = "GET", timeoutMs = 15_000 } = {}) {
  try {
    const response = await fetch(url, {
      method,
      redirect: "manual",
      headers: method === "POST" ? { "content-type": "application/json" } : undefined,
      body: method === "POST" ? "{}" : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status, body: await response.text() };
  } catch (error) {
    return { status: null, body: "", error: errMsg(error) };
  }
}

/** `watch` (restarts.mjs) ends the wait at the first crash instead of after the whole timeout. */
export async function waitAlive(cfg, release, timeoutMs, watch = null) {
  const deadline = Date.now() + timeoutMs;
  let nextCheck = 0;
  do {
    if (watch && Date.now() >= nextCheck) {
      const crashed = watch.check();
      if (crashed) throw new Error(crashed);
      nextCheck = Date.now() + 1000;
    }
    const state = liveState(cfg);
    if (state && String(state.release) === release) {
      watch?.pin(state);
      return state;
    }
    await sleep(250);
  } while (Date.now() < deadline);
  return null;
}

export function readLogFrom(file, offset) {
  const stat = NodeFS.statSync(file);
  if (stat.size < offset)
    throw new Error("Server log shrank during activation; cannot verify startup errors.");
  const fd = NodeFS.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(stat.size - offset);
    NodeFS.readSync(fd, buffer, 0, buffer.length, offset);
    return buffer.toString("utf8").split("\n");
  } finally {
    NodeFS.closeSync(fd);
  }
}

/** A: everything that does not need the whole stability window. */
export async function checksA(cfg, a, ctx, result, note) {
  const port = serverPort(cfg);
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + cfg.startTimeoutMs;
  let ready = false;
  do {
    if (ctx.crashed) throw new Error(ctx.crashed);
    const st = readJson(cfg.serverJson);
    if (String(st?.release) === a.release && (await http(`${base}/version.txt`)).status === 200) {
      ready = true;
      break;
    }
    await sleep(500);
  } while (Date.now() < deadline);
  if (!ready)
    throw new Error(
      `Server did not serve ${a.release} on ${port} within ${Math.round(cfg.startTimeoutMs / 1000)} s.`,
    );
  let cur = "";
  try {
    cur = NodeFS.readFileSync(cfg.currentTxt, "utf8").trim();
  } catch {}
  const after = readJson(cfg.serverJson);
  const ver = (await http(`${base}/version.txt`)).body;
  result.liveVersion = /^version=(.+)$/m.exec(ver)?.[1]?.trim() ?? null;
  if (
    cur !== a.release ||
    String(after?.release) !== a.release ||
    result.liveVersion !== ctx.expVersion ||
    /^release=(.+)$/m.exec(ver)?.[1]?.trim() !== a.release
  ) {
    throw new Error(
      `Current/server/version.txt disagree with the ${ctx.expVersion}/${a.release} target.`,
    );
  }
  const found = listenerPids(port);
  const snap = procSnapshot();
  const listeners = distinctListeners(found, snap);
  if (listeners.length !== 1) {
    const names = listeners.map((pid) => `${pid} ${snap.get(pid)?.cmdline.slice(0, 80) ?? "?"}`);
    throw new Error(
      `Expected one loopback listener on ${port}; found ${listeners.length}${names.length ? ` (${names.join("; ")})` : ""}.`,
    );
  }
  const serverPid = Number(after.pid);
  if (
    listeners[0] !== serverPid &&
    !descendants(snap, serverPid).has(listeners[0]) &&
    !descendants(snap, listeners[0]).has(serverPid)
  ) {
    throw new Error(`Listener pid ${listeners[0]} is not the tracked server ${serverPid}.`);
  }
  result.serverPid = serverPid;
  result.serverCgroup = cgroupOfPid(serverPid);
  result.serverNice = niceOfPid(serverPid);
  if (!cfg.test && !String(result.serverCgroup ?? "").includes(cfg.unit))
    throw new Error(
      `Server pid ${serverPid} is not inside ${cfg.unit}'s cgroup (${result.serverCgroup}).`,
    );
  note(
    `Server identity PASS: listener 127.0.0.1:${port} pid ${listeners[0]}, tracked ${serverPid}, cgroup ${result.serverCgroup}, nice ${result.serverNice}, release ${after.release}.`,
  );
  if (a["sw-revision"]) {
    const sw = (await http(`${base}/sw.js`)).body;
    if (!sw.includes(a["sw-revision"]))
      throw new Error(`Live service worker lacks the ${a["sw-revision"]} revision.`);
  }
  const sent = await http(`${base}/api/personal/push/sent`, { method: "POST" });
  result.sentUnauthenticatedStatus = sent.status;
  if (sent.status !== 401)
    throw new Error(
      `Unauthenticated POST /api/personal/push/sent returned ${sent.status}; expected 401.`,
    );
  note("Unauthenticated POST /api/personal/push/sent returned 401.");
  // key files: counts only (no content is read beyond the 6-byte magic)
  let sealed = 0;
  let unsealed = 0;
  const dir = NodePath.join(cfg.stateDir, "secrets");
  for (const name of NodeFS.existsSync(dir) ? NodeFS.readdirSync(dir) : []) {
    if (!/^personal-secret-.*\.bin$/.test(name)) continue;
    const fd = NodeFS.openSync(NodePath.join(dir, name), "r");
    try {
      const head = Buffer.alloc(6);
      const n = NodeFS.readSync(fd, head, 0, 6, 0);
      if (n === 6 && head.toString("latin1") === "T3SEC1") sealed++;
      else unsealed++;
    } finally {
      NodeFS.closeSync(fd);
    }
  }
  result.secretKeyFilesSealed = sealed;
  result.secretKeyFilesNotSealed = unsealed;
  note(`Saved key files: ${sealed} sealed, ${unsealed} not sealed (counts only).`);
}

// A start that runs no migration must show none of these when --migrations-already-applied is set: smoke's
// migration/SQL error pattern, a migration step that started, or a database ahead of or apart from this build.
const MIGRATION_TROUBLE =
  /MigrationError|Migrations? failed|SqlError|no such column|no such table|SQLITE_ERROR|SQLITE_CORRUPT|Defect in|FATAL|Upgrading database|migration history diverges/i;

/**
 * Line numbers of T3 Connect "NOT reachable" errors that the same log later reports as reachable again. The server
 * logs one such error for a single unanswered probe of its own public address, which happens right after a restart.
 * An error with no recovery after it still counts, and smoke checks the public address on its own.
 */
export function recoveredTunnelErrors(lines) {
  const lastReachable = lines.findLastIndex((l) =>
    /^\[[\d:.]+\] INFO \(#\d+\): T3 Connect is reachable from other devices\./.test(l),
  );
  const found = new Set();
  for (let i = 0; i < lastReachable; i++) {
    if (
      /^\[[\d:.]+\] ERROR \(#\d+\):\s*$/.test(lines[i]) &&
      lines[i + 1]?.startsWith("✕ T3 Connect is NOT reachable from other devices")
    )
      found.add(i);
  }
  return found;
}

/** B: needs the finished window: the startup log since the restart. */
export function checksB(cfg, a, ctx, result, note, { skipStartupMarker = false } = {}) {
  const lines = readLogFrom(ctx.serverLog, ctx.logByte);
  const text = lines.join("\n");
  const tok = lines.filter((l) => /Token:|Pairing URL/.test(l));
  result.tokenOrPairingLines = tok.length;
  if (tok.length)
    throw new Error(`Server log since restart has ${tok.length} Token:/Pairing URL lines.`);
  const sched = lines.filter((l) => /Personal schedulers are OFF/.test(l));
  result.schedulersOffLines = sched.length;
  if (sched.length)
    throw new Error(
      "Server started with T3CODE_PERSONAL_SCHEDULERS=off (Personal schedulers are OFF WARN after restart); the live server must never run with it.",
    );
  if (!skipStartupMarker) {
    // 'detect' is the live setting since 22 Dec 2026 (T3CODE_STALL_PROFILER); 'off' still fails.
    if (!/stall recorder on[\s\S]{0,200}profiler:\s*'(?:continuous|detect)'/.test(text))
      throw new Error("Stall recorder profiler startup marker absent (continuous or detect).");
    result.stallRecorderOn = true;
    if (!text.includes("claude sdk warning filter installed"))
      throw new Error("Claude SDK warning filter startup marker absent.");
    result.claudeSdkWarningFilterInstalled = true;
  }
  if (
    /stall watchdog error|profiler.{0,60}(?:error|failed)|(?:error|failed).{0,60}profiler/i.test(
      text,
    )
  )
    throw new Error("Watchdog/profiler error in startup log.");
  result.sqliteBusyLines = lines.filter((l) => /SQLITE_BUSY|database is locked/.test(l)).length;
  result.shadowedLines = lines.filter((l) => /CLAUDE_SDK_CAN_USE_TOOL_SHADOWED/.test(l)).length;
  result.relayLines = lines.filter((l) => /relay|tunnel/i.test(l)).length;
  const recovered = recoveredTunnelErrors(lines);
  result.recoveredTunnelErrors = recovered.size;
  if (recovered.size)
    note(
      `T3 Connect was briefly unreachable ${recovered.size} time(s) after the start and recovered.`,
    );
  const errors = lines
    .filter((_, i) => !recovered.has(i))
    .filter((l) => !/^\s*'sql \d+ ms /.test(l))
    .filter((l) => /\bERROR\b|\bFATAL\b|MigrationError|SqlError|SQLITE_ERROR|Defect in/.test(l));
  result.logErrors = errors.length;
  result.logWarnings = lines.filter((l) => /\bWARN\b|Warning:/.test(l)).length;
  if (errors.length)
    throw new Error(
      `Startup log has ${errors.length} error lines (first: ${errors[0].trim().slice(0, 160)}); review ${ctx.serverLog} from byte ${ctx.logByte}.`,
    );
  if (result.shadowedLines) throw new Error("CLAUDE_SDK_CAN_USE_TOOL_SHADOWED after restart.");
  // migration evidence from the log, since the database itself is never opened by this runner
  const changed = Number(a["migration-after"]) !== Number(a["migration-before"]);
  const ran = /Migrations ran successfully/.test(text);
  const ids = [...text.matchAll(/migrations:\s*\[([^\]]*)\]/g)].flatMap((m) =>
    [...m[1].matchAll(/'(\d+)_/g)].map((x) => Number(x[1])),
  );
  result.migrationsRanInLog = ids;
  if (changed) {
    const noRun = !ran && !ids.length;
    if (noRun && a["migrations-already-applied"]) {
      // An earlier activation of this release already migrated the live database, so this start runs none.
      // Accept that only when the log shows no migration step at all and no migration or SQL trouble.
      const trouble = lines
        .filter((l) => !/^\s*'sql \d+ ms /.test(l))
        .filter((l) => MIGRATION_TROUBLE.test(l));
      result.migrationTroubleLines = trouble.length;
      if (trouble.length)
        throw new Error(
          `--migrations-already-applied: the startup log ran no migration but has ${trouble.length} migration/SQL line(s) (first: ${trouble[0].trim().slice(0, 160)}).`,
        );
      result.migrationEvidence = "already-applied";
      note(
        `Migration evidence: --migrations-already-applied, the startup log ran no migration and shows no migration or SQL errors; the live database was migrated to ${a["migration-after"]} by an earlier activation.`,
      );
    } else {
      if (!ran || !ids.length || Math.max(...ids) !== Number(a["migration-after"]))
        throw new Error(
          `Startup log does not show migrations reaching ${a["migration-after"]} (ran=${ran}, ids=${ids.join(",") || "none"}).`,
        );
      result.migrationEvidence = "ran";
      note(`Migration evidence: log shows migrations up to ${Math.max(...ids)}.`);
      if (a["migrations-already-applied"])
        note(
          "Note: --migrations-already-applied was set, but this start ran the migrations itself.",
        );
    }
  } else if (ids.length) {
    note(`Note: startup log ran migration(s) ${ids.join(",")} although the level was unchanged.`);
  }
  note(
    `Log checks pass: no Token/Pairing lines, schedulers on, ${errors.length} errors, ${result.logWarnings} warnings.`,
  );
}

/** Smoke as a child (stability window) with A inside it, then B. Returns { smokeExit, error }. */
export async function postActivation(cfg, a, names, ctx, stableSec, result, timings, note) {
  const smoke = {
    args: [
      smokeCli(cfg, names),
      "smoke",
      "--root",
      "dev",
      "--expect-release",
      a.release,
      "--log-from-byte",
      String(ctx.logByte),
      "--log-file",
      ctx.serverLog,
      "--start-timeout",
      String(Math.round(cfg.startTimeoutMs / 1000)),
      "--stable-seconds",
      String(stableSec),
    ],
  };
  let smokeChild = null;
  const lookForCrash = () => {
    if (!ctx.watch || ctx.crashed) return;
    ctx.crashed = ctx.watch.check();
    if (!ctx.crashed) return;
    note(`CRASH seen: ${ctx.crashed}`);
    smokeChild?.kill("SIGTERM");
  };
  const crashTimer = setInterval(lookForCrash, 1000);
  const smokeRun = runAsync(cfg.node, smoke.args, {
    timeoutMs: 20 * 60_000,
    onSpawn: (child) => {
      smokeChild = child;
    },
    env: { ...process.env, HOME: cfg.test ? NodePath.dirname(cfg.home) : process.env.HOME },
  });
  let aError = null;
  const t0 = Date.now();
  if (ctx.restartExit === 0) {
    try {
      await checksA(cfg, a, ctx, result, note);
    } catch (error) {
      aError = errMsg(error);
    }
  } else aError = `Restart exit ${ctx.restartExit}`;
  timings["post.checks-A-during-smoke"] = round1((Date.now() - t0) / 1000);
  const t1 = Date.now();
  const smokeResult = await smokeRun;
  clearInterval(crashTimer);
  timings["post.smoke-remaining-wait"] = round1((Date.now() - t1) / 1000);
  for (const line of `${smokeResult.out}\n${smokeResult.err}`.trim().split("\n"))
    note(`smoke ${line}`);
  const out = { smokeExit: smokeResult.code, error: null, smokeText: smokeResult.out };
  if (smokeResult.code === 0) {
    if (aError) {
      out.smokeExit = 1;
      out.error = aError;
    } else {
      try {
        const t2 = Date.now();
        checksB(cfg, a, ctx, result, note, { skipStartupMarker: ctx.skipStartupMarker });
        timings["post.checks-B"] = round1((Date.now() - t2) / 1000);
      } catch (error) {
        out.smokeExit = 1;
        out.error = errMsg(error);
      }
    }
    if (out.smokeExit !== 0) note(`Extended smoke FAIL: ${out.error}`);
  } else {
    out.error =
      smokeResult.out
        .split("\n")
        .filter((l) => /^\s*FAIL\s|Smoke FAILED/.test(l))
        .slice(0, 2)
        .join(" | ")
        .trim() || `smoke exit ${smokeResult.code}`;
  }
  // Last look after every other check, so a crash in the final second is not missed either.
  lookForCrash();
  if (ctx.crashed) {
    out.smokeExit = out.smokeExit || 1;
    out.error = ctx.crashed;
  }
  return out;
}
