// Idle gate. Reads only the process tree, the unit's cgroup, the per-thread event logs and the heavy-job lock.
// It never opens the database (26 Oct: another process opening the live state.sqlite crashed the server).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import {
  cgroupCpuSeconds,
  cgroupDirFromPid,
  cgroupDirOf,
  cgroupMembership,
  cgroupPids,
  cgroupPathFromProcText,
  descendants,
  fileLockedInProcLocks,
  liveState,
  onlyInCgroup,
  procSnapshot,
  procStartMs,
} from "./proc.mjs";
import { pace, readActivity } from "./activity.mjs";
import { run, sleep, round1 } from "./util.mjs";

export const isHelper = (cmd) =>
  /cloudflared/.test(cmd) ||
  /brave/.test(cmd) ||
  /opencode\.exe\s+serve\s+--stdio/.test(cmd) ||
  /codex-code-mode-host/.test(cmd) ||
  /perf-linux-helper/.test(cmd) ||
  /sqlite-snapshot\.cjs/.test(cmd) ||
  isDeviceOrStatsHelper(cmd);

// Long-lived helpers that sit idle between uses and hold nothing a restart can break.
// Anchored on the exact command lines the server and QA tools start. qemu-system and
// netsimd (a running emulator) are deliberately not here: they still hold the gate.
export const DEVICE_AND_STATS_HELPERS = [
  // The Bots page's server-stats stream (apps/server/src/personal/performance/serverStats.ts).
  /^(?:\S*\/)?ssh -T -o BatchMode=yes -o LogLevel=ERROR -o ConnectTimeout=5 -o ServerAliveInterval=5 -o ServerAliveCountMax=2 -o ControlMaster=no -o ControlPath=none [A-Za-z0-9._@-]+ exec timeout 170 sh -s$/,
  // The adb server adb forks for itself.
  /^(?:\S*\/)?adb -L tcp:\d+ fork-server server(?: --reply-fd \d+)?$/,
  // The agent-device daemon from the server's device toolchain.
  /^(?:\S*\/)?node \S*\/tools\/agent-device\/[^/\s]+\/node_modules\/agent-device\/dist\/src\/(?:internal\/)?daemon\.js(?: .*)?$/,
  // expo-device-hub from the same toolchain.
  /^(?:\S*\/)?node \S*\/tools\/expo-device-hub\/[^/\s]+\/node_modules\/expo-device-hub\/dist\/server\/cli\.mjs(?: .*)?$/,
];

export const isDeviceOrStatsHelper = (cmd) =>
  DEVICE_AND_STATS_HELPERS.some((pattern) => pattern.test(cmd.trim()));

export const isSessionRoot = (cmd) =>
  /\sacp$/.test(cmd) ||
  /codex app-server/.test(cmd) ||
  /claude --output-format stream-json/.test(cmd);

export function classifyOrphan(proc, parent, ageMs, nowMs, orphanSince) {
  const orphan =
    ageMs > 30 * 60_000 &&
    (proc.ppid === 1 || /^(?:\S*\/)?systemd\s+--user$/.test(parent?.cmdline ?? ""));
  const key = `${proc.pid}:${proc.startTicks}`;
  if (orphan && !orphanSince.has(key)) orphanSince.set(key, nowMs);
  if (!orphan) orphanSince.delete(key);
  return { orphan, ignored: orphan && nowMs - orphanSince.get(key) >= 10 * 60_000 };
}

export function hasSessionAncestor(proc, snapshot) {
  const seen = new Set();
  let pid = proc.ppid;
  while (pid > 1 && !seen.has(pid)) {
    seen.add(pid);
    const parent = snapshot.get(pid);
    if (!parent) break;
    if (isSessionRoot(parent.cmdline)) return true;
    pid = parent.ppid;
  }
  return false;
}

export function dueWaitingAlerts(elapsedMs, alerted, minutes = [20, 60]) {
  return minutes.filter((minute) => elapsedMs >= minute * 60_000 && !alerted.has(minute));
}

/**
 * The server's own "Agents are working" sleep inhibitor (apps/server/src/background/KeepAwake.ts):
 * systemd-inhibit, its shell and that shell's `sleep 5`. It runs while a bot works and for a minute
 * after, so it holds the gate like any tool, but naming it tells nobody who is working.
 */
export function isSleepInhibitor(proc, parent, serverPid) {
  const shell = (cmd) =>
    /^(?:\S*\/)?sh -c (?:echo && )?while kill -0 "\$0" 2>\/dev\/null; do sleep 5; done (\d+)$/.exec(
      (cmd ?? "").trim(),
    )?.[1] === String(serverPid);
  return (
    /^(?:\S*\/)?systemd-inhibit --what=sleep --who=T3 Code --why=Agents are working /.test(
      proc.cmdline,
    ) ||
    shell(proc.cmdline) ||
    (/^(?:\S*\/)?sleep 5$/.test(proc.cmdline.trim()) && shell(parent?.cmdline))
  );
}
export const INHIBITOR_ONLY = "the server still keeps the machine awake: a bot worked a moment ago";

/** The short line for a notification and the full blocker list for the log and the chat notice. */
export function waitingSummary(blockers, busyReason = null) {
  const active = blockers.filter((p) => !p.ignored);
  const name = (p) =>
    p.cmd ? p.cmd.split(" ")[0].split("/").pop() || "unknown" : p.label || p.reason || "unknown";
  const detail = (p, label) =>
    `${label}${p.pid ? ` pid ${p.pid}` : ""}${p.ageSec != null ? `, ${p.ageSec}s` : ""}`;
  const full = (
    active.map((p) => detail(p, p.cmd || p.reason || "unknown")).join("; ") ||
    busyReason ||
    "unknown"
  ).slice(0, 1000);
  const first = active[0];
  const short =
    active.length === 0
      ? (busyReason ?? "unknown").slice(0, 160)
      : `${active.length} blocker${active.length === 1 ? "" : "s"}, e.g. ${detail(first, name(first))}`.slice(
          0,
          200,
        );
  return { short, full };
}

/**
 * Desktop alerts due now, once at each threshold. A critical toast stays on
 * screen until dismissed (a normal one expires in seconds, which is how the
 * 1.66.98 20-minute alert was missed), and its text names what is blocking
 * instead of dumping every pid. The full list still goes to the log and the
 * chat notice. `deliver` writes the durable chat side and returns its path.
 */
export function sendWaitingAlerts({
  elapsedMs,
  alerted,
  version,
  summary,
  minutes = [20, 60],
  send,
  deliver,
}) {
  return dueWaitingAlerts(elapsedMs, alerted, minutes).map((minute) => {
    alerted.add(minute);
    const text = `hbots release ${version} waiting on: ${summary}`;
    const desktop = `hbots ${version} release is waiting (${minute} min): ${summary}`;
    const sent = send(desktop);
    const exit = typeof sent === "number" ? sent : sent.exit;
    let error = typeof sent === "number" ? null : (sent.error ?? null);
    let noticeFile = null;
    try {
      noticeFile = deliver?.({ minutes: minute, text, desktop });
    } catch (cause) {
      noticeFile = null;
      error = `${error === null ? "" : `${error}; `}notice: ${cause instanceof Error ? cause.message : String(cause)}`;
    }
    return { minutes: minute, text, desktop, exit, error, noticeFile };
  });
}

/** True while a heavy-job.sh holder (a build, a gate run) owns the lock. flock -n takes and drops it at once. */
/**
 * A lock file's label only names a holder while the pid that wrote it lives.
 * The gate file keeps the last runner's text ("hbots-release 1.67.1") after it
 * exits, and a normal job holding the gate shared would otherwise report that
 * dead release as the blocker (the 1.67.2 waiter did exactly that).
 */
const labelPid = (line) => {
  const match = /(?:^|\s)pid=(\d+)(?:\s|$)/.exec(line);
  return match === null ? null : Number(match[1]);
};
const pidAlive = (pid) => pid !== null && pid > 0 && NodeFS.existsSync(`/proc/${pid}`);

export function heavyLockHeld(lockPath) {
  if (!NodeFS.existsSync(lockPath)) return { held: false, holder: null };
  const r = run("flock", ["-n", "-E", "75", lockPath, "true"], { timeout: 10_000 });
  if (r.code === 0) return { held: false, holder: null };
  // The gate is held. Normal jobs hold it shared and put their metadata in one
  // of the slot files beside it; the runner holds it exclusively and writes
  // into the gate file itself. Name every held slot, not just the stale text.
  const base = lockPath.replace(/\.lock$/, "");
  const labels = [];
  for (const file of [lockPath, `${base}-1.lock`, `${base}-2.lock`]) {
    if (!fileLockedInProcLocks(file)) continue;
    try {
      const line = NodeFS.readFileSync(file, "utf8").trim().split("\n")[0];
      if (!line) continue;
      if (!pidAlive(labelPid(line))) continue;
      labels.push(line.slice(0, 160));
    } catch {}
  }
  return { held: r.code === 75 || r.code === 1, holder: labels.join(" | ") || null };
}

/**
 * Takes the heavy-job lock for the activation window so a build cannot start between the last idle look and
 * the restart (heavy-job.sh waits for it). The holder is a child this runner started; release() kills only it.
 * Returns null when the lock is already held.
 */
export async function takeHeavyLock(lockPath, label) {
  NodeFS.mkdirSync(NodePath.dirname(lockPath), { recursive: true });
  const script = `printf 'pid=%s started=%s label=%s cwd=%s\\n' "$$" "$(date -Is)" "$1" "$PWD" > "$2"; exec sleep 7200`;
  const child = NodeChildProcess.spawn(
    "flock",
    ["-n", "-E", "75", "-F", lockPath, "sh", "-c", script, "sh", label, lockPath],
    { stdio: "ignore", detached: false },
  );
  const outcome = await Promise.race([
    new Promise((resolve) => child.once("exit", (code) => resolve({ exited: code }))),
    sleep(400).then(() => ({ exited: null })),
  ]);
  if (outcome.exited !== null) return null;
  return {
    pid: child.pid,
    release() {
      try {
        child.kill("SIGTERM");
      } catch {}
    },
  };
}

export function newestEventLog(dir, ignoreName = null) {
  let newest = 0;
  let name = null;
  try {
    for (const entry of NodeFS.readdirSync(dir)) {
      if (!/^events\..*\.log$/.test(entry)) continue; // rotations (.log.1) are history
      if (entry === ignoreName) continue; // the runner posts its own notices into that thread
      const mtime = NodeFS.statSync(NodePath.join(dir, entry)).mtimeMs;
      if (mtime > newest) {
        newest = mtime;
        name = entry;
      }
    }
  } catch {}
  return { newest, name };
}

/** One look. prev is the previous look's snapshot (for CPU deltas). */
export function takeLook(cfg, prev, { ignoreLock = false, orphanSince = new Map() } = {}) {
  const state = liveState(cfg);
  if (!state) return { serverRunning: false };
  const now = procSnapshot();
  const serverPid = Number(state.pid);
  // The server's own cgroup, read from /proc so it never depends on parsing
  // systemctl output. Fall back to the recorded dir, then to systemctl.
  const serverCgPath = (() => {
    try {
      return cgroupPathFromProcText(NodeFS.readFileSync(`/proc/${serverPid}/cgroup`, "utf8"));
    } catch {
      return null;
    }
  })();
  const cgDir = cfg.scope || cgroupDirFromPid(serverPid) || prev?.cgDir || cgroupDirOf(cfg.unit);
  const inCgroup = cgDir ? cgroupPids(cgDir) : null;
  let pids;
  if (inCgroup?.length) {
    pids = new Set(inCgroup);
  } else {
    const tree = descendants(now, serverPid);
    pids = onlyInCgroup(tree, cgroupMembership(tree), serverCgPath);
  }
  const toolProcs = [];
  let cpu = 0;
  for (const pid of pids) {
    const proc = now.get(pid);
    if (!proc || pid === Number(state.pid)) continue;
    if (
      isHelper(proc.cmdline) ||
      isSessionRoot(proc.cmdline) ||
      /hbots\.mjs\s+serve/.test(proc.cmdline) ||
      /\bbin\.mjs\b.*\bserve\b/.test(proc.cmdline)
    )
      continue;
    const before = prev?.snapshot?.get(pid);
    const delta = before ? proc.cpu - before.cpu : 0;
    const ageMs = Date.now() - procStartMs(proc.startTicks);
    const { orphan, ignored } = classifyOrphan(
      proc,
      now.get(proc.ppid),
      ageMs,
      Date.now(),
      orphanSince,
    );
    if (!ignored) cpu += Math.max(0, delta);
    if (!orphan && !hasSessionAncestor(proc, now) && delta <= 0.02 && ageMs > cfg.staleLeftoverMs)
      continue;
    toolProcs.push({
      pid,
      ageSec: Math.round(ageMs / 1000),
      delta: round1(delta),
      cmd: proc.cmdline.slice(0, 80),
      orphan,
      ignored,
      ...(isSleepInhibitor(proc, now.get(proc.ppid), serverPid) ? { inhibitor: true } : {}),
    });
  }
  const events = newestEventLog(
    cfg.providerLogs,
    cfg.notifyThread ? `events.${cfg.notifyThread}.log` : null,
  );
  const eventsAgeMs = events.newest ? Date.now() - events.newest : Number.MAX_SAFE_INTEGER;
  const lock = ignoreLock ? { held: false, holder: null } : heavyLockHeld(cfg.heavyLock);
  const cgCpu = cgDir ? cgroupCpuSeconds(cgDir) : null;
  return {
    serverRunning: true,
    snapshot: now,
    cgDir,
    toolProcs,
    cpu: Number(cpu.toFixed(2)),
    cgroupCpuS: cgCpu,
    cgroupCpuDelta:
      cgCpu !== null && prev?.cgroupCpuS != null
        ? Number((cgCpu - prev.cgroupCpuS).toFixed(2))
        : null,
    eventsAgeMs,
    eventsName: events.name,
    activity: readActivity(cfg, serverPid, eventsAgeMs),
    heavy: lock,
    at: new Date().toISOString(),
  };
}

/** Pure: why this look is busy (empty list = quiet). */
export function busyReasons(look, cfg) {
  const reasons = [];
  if (look.heavy?.held) reasons.push(`heavy-lock(${look.heavy.holder ?? "held"})`);
  const blocking = look.toolProcs.filter((p) => !p.ignored);
  const tools = blocking.filter((p) => !p.inhibitor);
  if (tools.length)
    reasons.push(
      `tools=${tools.length}(${tools.map((p) => `pid=${p.pid} cmd=${JSON.stringify(p.cmd)} age=${p.ageSec}s reason=${p.orphan ? "orphan-tool" : "tool-process"}`).join(", ")})`,
    );
  if (look.cpu > cfg.cpuBudgetS) reasons.push(`cpu=${look.cpu}s`);
  const report = look.activity?.state;
  if (report === "busy") {
    const names = (look.activity.names ?? []).map((entry) => entry.text).join("; ");
    reasons.push(`server=busy(${names || "its own report"})`);
  }
  // The server knows when its last turn ended, so its idle time replaces the guess from the logs.
  if (report === "idle") {
    if (look.activity.idleMs < cfg.reportQuietMs)
      reasons.push(`server=idle for only ${Math.round(look.activity.idleMs / 1000)}s`);
  } else if (look.eventsAgeMs < cfg.eventsQuietMs)
    reasons.push(`events=${Math.round(look.eventsAgeMs / 1000)}s(${look.eventsName ?? "?"})`);
  // Left out above because it names nobody, but alone it still holds the gate.
  if (reasons.length === 0 && blocking.length > 0) reasons.push(`awake(${INHIBITOR_ONLY})`);
  return reasons;
}

/** Pure: the same look as entries for the notice, the result file and the desk panel. */
export function lookBlockers(look, reasons) {
  const has = (prefix) => reasons.some((reason) => reason.startsWith(prefix));
  const told = (reason, extra = {}) => ({
    pid: null,
    cmd: null,
    ageSec: null,
    reason,
    ignored: false,
    ...extra,
  });
  const blockers = [];
  if (has("server=")) {
    const names = look.activity.names ?? [];
    if (look.activity.state !== "busy") blockers.push(told("the server went idle a moment ago"));
    else if (names.length === 0) blockers.push(told("the server says a bot is working"));
    else for (const { label, text } of names) blockers.push(told(text, { label }));
  }
  for (const p of look.toolProcs) {
    if (p.inhibitor && !p.ignored) continue;
    blockers.push({ ...p, reason: p.orphan ? "orphan tool process" : "tool process" });
  }
  if (has("events="))
    blockers.push(
      told("events log", { cmd: look.eventsName, ageSec: Math.round(look.eventsAgeMs / 1000) }),
    );
  if (has("cpu=")) blockers.push(told(`CPU ${look.cpu}s`));
  if (look.heavy.held) blockers.push(told("heavy lock", { cmd: look.heavy.holder }));
  if (has("awake(")) blockers.push(told(INHIBITOR_ONLY));
  return blockers;
}

/**
 * Waits for N quiet looks in a row, all judged the same way: fewer and closer ones while the server itself says it
 * is idle. One sleep per look (no busy polling); the first look waits one interval so CPU deltas have a window. Returns { idle, looks, waitedS } and calls onLook after each look.
 */
export async function waitForIdle(
  cfg,
  { onLook, looksLimit = Infinity, intervalMs, orphanSince = new Map() } = {},
) {
  const started = Date.now();
  const deadline = started + cfg.marathonMs;
  const looks = [];
  let prev = takeLook(cfg, null, { orphanSince });
  let quiet = 0;
  let last = pace(cfg, prev.activity);
  while (Date.now() < deadline) {
    const waitedMs = intervalMs ?? last.lookMs;
    await sleep(waitedMs);
    const look = takeLook(cfg, prev, { orphanSince });
    if (!look.serverRunning)
      throw new Error("the live server stopped during the idle wait; not restarting anything");
    const now = pace(cfg, look.activity);
    const sameWay = now.mode === last.mode;
    if (!sameWay) quiet = 0;
    last = now;
    const reasons = busyReasons(look, { ...cfg, cpuBudgetS: cpuBudget(cfg, waitedMs) });
    // The first outside look after a report look had only a short window, so it does not count.
    const counts = sameWay || now.mode === "report";
    quiet = reasons.length ? 0 : counts ? quiet + 1 : quiet;
    const blockers = lookBlockers(look, reasons);
    const entry = {
      at: look.at,
      quiet,
      needed: now.looks,
      serverReport: look.activity.why
        ? `${look.activity.state}: ${look.activity.why}`
        : look.activity.state,
      cpu: look.cpu,
      cgroupCpuDelta: look.cgroupCpuDelta,
      eventsAgeSec:
        look.eventsAgeMs === Number.MAX_SAFE_INTEGER ? null : Math.round(look.eventsAgeMs / 1000),
      toolProcs: look.toolProcs.length,
      blockers,
      heavyLock: look.heavy.held,
      busyReason: reasons.length ? reasons.join(" ") : null,
    };
    looks.push(entry);
    onLook?.(entry, quiet);
    prev = look;
    if (quiet >= now.looks)
      return { idle: true, looks, waitedS: round1((Date.now() - started) / 1000) };
    if (looks.length >= looksLimit)
      return { idle: false, looks, waitedS: round1((Date.now() - started) / 1000) };
  }
  return { idle: false, looks, waitedS: round1((Date.now() - started) / 1000), timedOut: true };
}

/** The CPU budget is set for one full look; a shorter window gets its share, with a floor for noise. */
const cpuBudget = (cfg, windowMs) =>
  windowMs >= cfg.lookMs
    ? cfg.cpuBudgetS
    : Math.min(cfg.cpuBudgetS, Math.max(0.15, cfg.cpuBudgetS * (windowMs / cfg.lookMs)));

/** A short window check right before the restart: lock, tools, events, and CPU over windowMs. ignoreLock: the runner holds the lock itself. */
export async function quickIdleCheck(
  cfg,
  windowMs = 3000,
  { ignoreLock = false, orphanSince = new Map() } = {},
) {
  const first = takeLook(cfg, null, { ignoreLock, orphanSince });
  if (!first.serverRunning) return { idle: false, reasons: ["server-not-running"] };
  await sleep(windowMs);
  const second = takeLook(cfg, first, { ignoreLock, orphanSince });
  if (!second.serverRunning) return { idle: false, reasons: ["server-not-running"] };
  const reasons = busyReasons(second, { ...cfg, cpuBudgetS: cpuBudget(cfg, windowMs) });
  return { idle: reasons.length === 0, reasons, look: second };
}
