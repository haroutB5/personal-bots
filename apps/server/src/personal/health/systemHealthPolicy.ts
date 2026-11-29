/**
 * The laptop health check's rules, kept pure: raw probe readings in, a report
 * in plain words out, plus which failures are new and earn one notification.
 *
 * Five checks (Harout, after 23 Nov, when a crashing `systemctl` showed only
 * as "provider error"):
 * - `service_manager`: `systemctl --user` answers;
 * - `disk_writable`: `/` and the drive with the server's data are not read-only;
 * - `disk_space`: free space on that drive;
 * - `crashes`: programs that crashed in the last hour (kernel segfault lines
 *   and coredump records; only SEGV, BUS, ILL and FPE count, since an abort
 *   is usually a program choosing to stop);
 * - `failed_units`: user services systemd marks failed.
 *
 * A server started outside a login session (no user session bus, as a
 * throwaway test server is) cannot reach the user manager at all, which says
 * nothing about the laptop: its two systemctl checks are "unknown", never a
 * failure.
 *
 * Probes live in systemHealthProbes.ts and the timer in PersonalSystemHealth.ts.
 */
import { explainSystemFailure } from "@t3tools/shared/systemFailure";

export type SystemHealthCheckId =
  | "service_manager"
  | "disk_writable"
  | "disk_space"
  | "crashes"
  | "failed_units";

/** `unknown`: the check could not run (no systemd, no journal access, another check's cause). */
export type SystemHealthCheckStatus = "ok" | "warn" | "fail" | "unknown";

export interface SystemHealthCheck {
  readonly id: SystemHealthCheckId;
  readonly status: SystemHealthCheckStatus;
  /** "Service manager", "Disk space": what was checked. */
  readonly label: string;
  /** What was found in plain words; for a failure, also the next step. */
  readonly summary: string;
  /**
   * What makes this failure this failure (the unit names, the programs), so a
   * failure that changes shape notifies again while one that only lingers
   * does not. Empty unless the check fails.
   */
  readonly fingerprint: string;
}

export interface SystemHealthReport {
  /** ISO time the check finished. */
  readonly checkedAt: string;
  /** The worst check status, unknown counting as ok. */
  readonly status: "ok" | "warn" | "fail";
  readonly checks: ReadonlyArray<SystemHealthCheck>;
  readonly durationMs: number;
}

/** One fixed command's outcome. */
export interface CommandReading {
  /** Null when it never exited normally (a signal, a timeout, never started). */
  readonly exitCode: number | null;
  /** "SIGSEGV" when a signal ended it. */
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** The program is not installed. */
  readonly missing: boolean;
}

export interface CrashRecord {
  /** The program's short name, as the kernel or systemd-coredump names it. */
  readonly program: string;
  /** "SIGSEGV", or null when the line does not say (kernel segfault lines are SEGV). */
  readonly signal: string | null;
  /** The crashed process, when known: one crash can show both as a kernel line and a coredump. */
  readonly pid: number | null;
}

export interface SystemHealthReadings {
  /** False off Linux: only the disk checks run there. */
  readonly linux: boolean;
  /**
   * The server can reach the user's session bus (XDG_RUNTIME_DIR or
   * DBUS_SESSION_BUS_ADDRESS is set). Without it `systemctl --user` always
   * fails to connect, so the systemctl probes are not run.
   */
  readonly userBus: boolean;
  /** `systemctl --user is-system-running`. */
  readonly systemctl: CommandReading | null;
  /** `/proc/self/mounts`, or null when unreadable. */
  readonly mounts: string | null;
  /** The directory holding the server's data. */
  readonly stateDir: string;
  /** `access(stateDir, W_OK)` failed with EROFS. */
  readonly stateDirReadOnly: boolean;
  readonly disk: { readonly freeBytes: number; readonly totalBytes: number } | null;
  /** Crashes in the window, or null when neither the kernel log nor coredumps could be read. */
  readonly crashes: ReadonlyArray<CrashRecord> | null;
  /** `systemctl --user --failed --plain --no-legend --no-pager`. */
  readonly failedUnits: CommandReading | null;
}

export const SYSTEM_HEALTH_INTERVAL_MS = 5 * 60_000;
/** On-demand checks closer together than this reuse the last report. */
export const SYSTEM_HEALTH_MIN_ON_DEMAND_MS = 15_000;
/** Each probe command gets this long before it counts as not answering. */
export const SYSTEM_HEALTH_COMMAND_TIMEOUT_MS = 5_000;
/** A whole round gets this long; past it the round is dropped (see stuckRoundReport). */
export const SYSTEM_HEALTH_ROUND_DEADLINE_MS = 20_000;
/** Rounds in a row that must miss the deadline before the disk counts as stuck. */
export const SYSTEM_HEALTH_STUCK_ROUNDS = 2;
/** How far back a crash still counts as new; recurring crashes keep one spell. */
export const SYSTEM_HEALTH_CRASH_WINDOW_MINUTES = 60;

const GIB = 1024 ** 3;
export const DISK_FAIL_BYTES = 2 * GIB;
export const DISK_WARN_BYTES = 10 * GIB;

/** Only crashes of these count as a failure; any other program's crash is a warning. */
const SYSTEM_PROGRAMS =
  /^(?:systemctl|systemd(?:-[a-z0-9-]+)?|\(sd-[a-z-]+\)|dbus-daemon|dbus-broker(?:-launch)?|journalctl|loginctl|busctl|udevadm)$/;
/** Signals that mean a real crash. SIGABRT and SIGTRAP are usually a program stopping itself. */
const CRASH_SIGNALS = new Set(["SIGSEGV", "SIGBUS", "SIGILL", "SIGFPE"]);
/** Exit statuses a shell reports for those signals (128 + 11, 7, 4, 8). */
const CRASH_EXIT_CODES = new Set([139, 135, 132, 136]);
/** Words `is-system-running` answers with: any of them means the manager responded. */
const MANAGER_STATES =
  /^(?:initializing|starting|running|degraded|maintenance|stopping|offline|unknown)$/;

const LABELS: Record<SystemHealthCheckId, string> = {
  service_manager: "Service manager",
  disk_writable: "Disk writable",
  disk_space: "Disk space",
  crashes: "Crashes",
  failed_units: "User services",
};

const check = (
  id: SystemHealthCheckId,
  status: SystemHealthCheckStatus,
  summary: string,
  fingerprint = "",
): SystemHealthCheck => ({
  id,
  status,
  label: LABELS[id],
  summary,
  fingerprint: status === "fail" ? fingerprint || id : "",
});

const firstLine = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? "";

const crashedOnSignal = (reading: CommandReading) =>
  (reading.signal !== null && CRASH_SIGNALS.has(reading.signal)) ||
  (reading.exitCode !== null && CRASH_EXIT_CODES.has(reading.exitCode));

const MANAGER_CRASHING =
  "The laptop's system service manager is crashing (systemctl). Restart the laptop.";
const MANAGER_SILENT =
  "The laptop's user service manager isn't answering (systemd --user). Log out of the laptop and back in, or restart it.";
const NO_USER_BUS = "Not checked: this server runs outside a login session.";

function serviceManagerCheck(reading: CommandReading | null, userBus: boolean): SystemHealthCheck {
  if (!userBus) return check("service_manager", "unknown", NO_USER_BUS);
  if (reading === null || reading.missing) {
    return check("service_manager", "unknown", "systemctl is not installed.");
  }
  if (crashedOnSignal(reading)) {
    return check("service_manager", "fail", MANAGER_CRASHING, "crash");
  }
  if (reading.timedOut) {
    return check("service_manager", "fail", MANAGER_SILENT, "timeout");
  }
  const state = firstLine(reading.stdout).toLowerCase();
  if (MANAGER_STATES.test(state)) {
    return check("service_manager", "ok", `Responding (${state}).`);
  }
  const explained = explainSystemFailure(`systemctl ${reading.stderr}`);
  if (
    explained?.kind === "service_manager_unreachable" ||
    explained?.kind === "service_manager_crash"
  ) {
    return check(
      "service_manager",
      "fail",
      explained.kind === "service_manager_crash" ? MANAGER_CRASHING : MANAGER_SILENT,
      explained.kind === "service_manager_crash" ? "crash" : "unreachable",
    );
  }
  const said = firstLine(reading.stderr).slice(0, 120);
  return check(
    "service_manager",
    "warn",
    said.length === 0 ? "systemctl gave no answer." : `systemctl answered: ${said}`,
  );
}

/** Mount points and options from `/proc/self/mounts`, octal escapes undone. */
export function parseMounts(text: string): ReadonlyArray<{
  readonly mountPoint: string;
  readonly options: ReadonlyArray<string>;
}> {
  const unescape = (value: string) =>
    value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  const out: Array<{ mountPoint: string; options: ReadonlyArray<string> }> = [];
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 4) continue;
    out.push({ mountPoint: unescape(fields[1]!), options: fields[3]!.split(",") });
  }
  return out;
}

/** The mount a path lives on: the longest mount point that contains it (the last one wins a tie). */
function mountOf(
  mounts: ReturnType<typeof parseMounts>,
  path: string,
): ReturnType<typeof parseMounts>[number] | undefined {
  let best: ReturnType<typeof parseMounts>[number] | undefined;
  for (const mount of mounts) {
    const point = mount.mountPoint;
    const contains =
      point === "/" || path === point || path.startsWith(point.endsWith("/") ? point : `${point}/`);
    if (contains && (best === undefined || point.length >= best.mountPoint.length)) best = mount;
  }
  return best;
}

const READ_ONLY =
  "The laptop's disk has switched to read-only, which usually follows a disk error. Restart the laptop.";

function diskWritableCheck(readings: SystemHealthReadings): SystemHealthCheck {
  if (readings.stateDirReadOnly) return check("disk_writable", "fail", READ_ONLY, "state");
  if (readings.mounts === null) {
    return readings.linux
      ? check("disk_writable", "unknown", "The mount table could not be read.")
      : check("disk_writable", "ok", "Writable.");
  }
  const mounts = parseMounts(readings.mounts);
  const readOnly = [mountOf(mounts, "/"), mountOf(mounts, readings.stateDir)]
    .filter((mount) => mount?.options.includes("ro") === true)
    .map((mount) => mount!.mountPoint);
  if (readOnly.length > 0) {
    return check("disk_writable", "fail", READ_ONLY, [...new Set(readOnly)].toSorted().join(","));
  }
  return check("disk_writable", "ok", "Writable.");
}

/** "1.2 GB", "37 GB": one decimal under 10. */
export function formatGigabytes(bytes: number): string {
  const gb = bytes / GIB;
  return gb < 10 ? `${(Math.floor(gb * 10) / 10).toFixed(1)} GB` : `${Math.floor(gb)} GB`;
}

function diskSpaceCheck(disk: SystemHealthReadings["disk"]): SystemHealthCheck {
  if (disk === null || !Number.isFinite(disk.freeBytes) || disk.totalBytes <= 0) {
    return check("disk_space", "unknown", "Free space could not be read.");
  }
  const free = formatGigabytes(Math.max(0, disk.freeBytes));
  if (disk.freeBytes < DISK_FAIL_BYTES) {
    return check(
      "disk_space",
      "fail",
      `The laptop's disk is almost full (${free} free). Free up some space, or bots will start failing.`,
      "low",
    );
  }
  if (disk.freeBytes < DISK_WARN_BYTES) {
    return check("disk_space", "warn", `Disk space is getting low (${free} free).`);
  }
  return check("disk_space", "ok", `${free} free.`);
}

const counted = (records: ReadonlyArray<CrashRecord>) => {
  const counts = new Map<string, number>();
  for (const record of records) counts.set(record.program, (counts.get(record.program) ?? 0) + 1);
  return [...counts.entries()].toSorted(
    (left, right) => right[1] - left[1] || left[0].localeCompare(right[0]),
  );
};

const times = (count: number) => (count === 1 ? "once" : count === 2 ? "twice" : `${count} times`);

function crashesCheck(crashes: ReadonlyArray<CrashRecord> | null): SystemHealthCheck {
  if (crashes === null) return check("crashes", "unknown", "The system log could not be read.");
  const seen = new Set<string>();
  const real = crashes.filter((record) => {
    if (record.signal !== null && !CRASH_SIGNALS.has(record.signal)) return false;
    if (record.pid === null) return true;
    const key = `${record.program}:${record.pid}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (real.length === 0) return check("crashes", "ok", "No crashes in the last hour.");
  const system = counted(real.filter((record) => SYSTEM_PROGRAMS.test(record.program)));
  if (system.length > 0) {
    const [program, count] = system[0]!;
    const rest = system.length - 1;
    const others = rest === 0 ? "" : ` (and ${rest} more system tool${rest === 1 ? "" : "s"})`;
    return check(
      "crashes",
      "fail",
      `${program} crashed ${times(count)} in the last hour${others}. Restart the laptop.`,
      system.map(([name]) => name).join(","),
    );
  }
  const all = counted(real);
  const named = all
    .slice(0, 3)
    .map(([program, count]) => (count === 1 ? program : `${program} ×${count}`))
    .join(", ");
  return check(
    "crashes",
    "warn",
    `Crashed in the last hour: ${named}${all.length > 3 ? ` and ${all.length - 3} more` : ""}.`,
  );
}

/** Unit names from `systemctl --failed --plain --no-legend` output. */
export function parseFailedUnits(stdout: string): ReadonlyArray<string> {
  const units = new Set<string>();
  for (const line of stdout.split("\n")) {
    const name =
      line
        .trim()
        .replace(/^[●*×]\s*/, "")
        .split(/\s+/)[0] ?? "";
    if (/^[A-Za-z0-9@._:\\-]+\.[a-z]+$/.test(name)) units.add(name);
  }
  return [...units].toSorted();
}

function failedUnitsCheck(
  reading: CommandReading | null,
  managerFailing: boolean,
  userBus: boolean,
): SystemHealthCheck {
  if (!userBus) return check("failed_units", "unknown", NO_USER_BUS);
  if (managerFailing) {
    return check("failed_units", "unknown", "Not checked while the service manager is failing.");
  }
  if (reading === null || reading.missing || reading.timedOut || reading.exitCode === null) {
    return check("failed_units", "unknown", "Failed services could not be listed.");
  }
  const units = parseFailedUnits(reading.stdout);
  if (units.length === 0) return check("failed_units", "ok", "None failed.");
  const shown = units.slice(0, 3).join(", ");
  const more = units.length > 3 ? ` and ${units.length - 3} more` : "";
  return check(
    "failed_units",
    "fail",
    `${units.length === 1 ? "A user service has" : `${units.length} user services have`} failed: ${shown}${more}. Check ${units.length === 1 ? "it" : "them"} with systemctl --user status, or restart the laptop.`,
    units.join(","),
  );
}

const RANK: Record<SystemHealthCheckStatus, number> = { ok: 0, unknown: 0, warn: 1, fail: 2 };

const DISK_STUCK =
  "The laptop's disk seems stuck: two health checks in a row could not finish in 20 s. Restart the laptop.";

/**
 * The report when rounds keep missing their deadline. Every probe command is
 * killed at 5 s, so only the filesystem reads (statfs, access, the mounts
 * file) can hold a round past 20 s: the disk is not answering. One slow round
 * can be load, so the service reports this only after SYSTEM_HEALTH_STUCK_ROUNDS.
 */
export function stuckRoundReport(timing: {
  readonly checkedAt: string;
  readonly durationMs: number;
}): SystemHealthReport {
  return {
    checkedAt: timing.checkedAt,
    status: "fail",
    checks: [
      check("disk_writable", "fail", DISK_STUCK, "stuck"),
      check("disk_space", "unknown", "Not checked: the disk did not answer."),
    ],
    durationMs: timing.durationMs,
  };
}

/** The report for one round of readings. Off Linux only the disk checks are reported. */
export function evaluateSystemHealth(
  readings: SystemHealthReadings,
  timing: { readonly checkedAt: string; readonly durationMs: number },
): SystemHealthReport {
  const checks: Array<SystemHealthCheck> = [];
  if (readings.linux) {
    const manager = serviceManagerCheck(readings.systemctl, readings.userBus);
    checks.push(manager);
    checks.push(diskWritableCheck(readings));
    checks.push(diskSpaceCheck(readings.disk));
    checks.push(crashesCheck(readings.crashes));
    checks.push(
      failedUnitsCheck(readings.failedUnits, manager.status === "fail", readings.userBus),
    );
  } else {
    checks.push(diskWritableCheck(readings));
    checks.push(diskSpaceCheck(readings.disk));
  }
  const worst = checks.reduce((max, entry) => Math.max(max, RANK[entry.status]), 0);
  return {
    checkedAt: timing.checkedAt,
    status: worst === 2 ? "fail" : worst === 1 ? "warn" : "ok",
    checks,
    durationMs: timing.durationMs,
  };
}

/**
 * The failures worth one notification: failing now, and not already
 * announced with the same fingerprint. `announced` maps a check id to the
 * fingerprint last notified; the next map keeps only what still fails, so a
 * check that recovers and fails again is new.
 */
export function newlyFailing(
  report: SystemHealthReport,
  announced: ReadonlyMap<string, string>,
): {
  readonly fresh: ReadonlyArray<SystemHealthCheck>;
  readonly next: ReadonlyMap<string, string>;
} {
  const next = new Map<string, string>();
  const fresh: Array<SystemHealthCheck> = [];
  for (const entry of report.checks) {
    if (entry.status === "fail") {
      next.set(entry.id, entry.fingerprint);
      if (announced.get(entry.id) !== entry.fingerprint) fresh.push(entry);
    } else if (entry.status === "unknown" && announced.has(entry.id)) {
      // A check that could not run says nothing about recovery: keep its spell.
      next.set(entry.id, announced.get(entry.id)!);
    }
  }
  return { fresh, next };
}

/** `announced` as stored in personal_meta: `{"service_manager":"crash"}`. */
export function parseAnnounced(raw: string | undefined): ReadonlyMap<string, string> {
  if (raw === undefined) return new Map();
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return new Map();
    return new Map(
      Object.entries(value).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === "string" && entry[0].length <= 40 && entry[1].length <= 400,
      ),
    );
  } catch {
    return new Map();
  }
}

export const serializeAnnounced = (announced: ReadonlyMap<string, string>): string =>
  JSON.stringify(Object.fromEntries([...announced.entries()].toSorted()));

/** The banner's compact form, carried on the update-status answer: failing checks only. */
export interface SystemHealthBrief {
  readonly checkedAt: string;
  readonly failing: ReadonlyArray<{
    readonly id: SystemHealthCheckId;
    readonly label: string;
    readonly summary: string;
  }>;
}

export const systemHealthBrief = (report: SystemHealthReport): SystemHealthBrief => ({
  checkedAt: report.checkedAt,
  failing: report.checks
    .filter((entry) => entry.status === "fail")
    .map(({ id, label, summary }) => ({ id, label, summary })),
});

/** One notification for the new failures: the first one's words, and a count of the rest. */
export function systemHealthPushText(fresh: ReadonlyArray<SystemHealthCheck>): {
  readonly title: string;
  readonly body: string;
} {
  const first = fresh[0];
  if (first === undefined) return { title: "Laptop problem", body: "Open hbots to see it." };
  return {
    title: "Laptop problem",
    body:
      fresh.length === 1
        ? first.summary
        : `${first.summary} (${fresh.length - 1} more problem${fresh.length > 2 ? "s" : ""} found.)`,
  };
}

/**
 * Crash records from the kernel log's lines: `systemctl[123]: segfault at …`,
 * `traps: brave[9] general protection fault …`, `… trap invalid opcode …`.
 */
export function parseKernelCrashLines(messages: ReadonlyArray<string>): ReadonlyArray<CrashRecord> {
  const out: Array<CrashRecord> = [];
  for (const message of messages) {
    const match =
      /^(?:traps:\s+)?([^\s[\]]{1,64})\[(\d+)\]:?\s+(segfault at|general protection|trap (?:invalid opcode|divide error|stack segment)|bus error)/.exec(
        message.trim(),
      );
    if (match === null) continue;
    const kind = match[3]!;
    out.push({
      program: match[1]!,
      pid: Number(match[2]),
      signal: kind.startsWith("trap invalid")
        ? "SIGILL"
        : kind.startsWith("trap divide")
          ? "SIGFPE"
          : kind === "bus error"
            ? "SIGBUS"
            : "SIGSEGV",
    });
  }
  return out;
}

/** Signal numbers older systemd-coredump records give without a name (x86 and arm numbering). */
const SIGNAL_NAMES: Readonly<Record<string, string>> = {
  "4": "SIGILL",
  "6": "SIGABRT",
  "7": "SIGBUS",
  "8": "SIGFPE",
  "11": "SIGSEGV",
};

/** Crash records from systemd-coredump's JSON lines (COREDUMP_COMM, _SIGNAL_NAME or _SIGNAL, and _PID). */
export function parseCoredumpJsonLines(stdout: string): ReadonlyArray<CrashRecord> {
  const out: Array<CrashRecord> = [];
  for (const line of stdout.split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      const entry: unknown = JSON.parse(line);
      if (typeof entry !== "object" || entry === null) continue;
      const fields = entry as Record<string, unknown>;
      const comm = typeof fields.COREDUMP_COMM === "string" ? fields.COREDUMP_COMM : null;
      const exe = typeof fields.COREDUMP_EXE === "string" ? fields.COREDUMP_EXE : null;
      const program = comm ?? exe?.split("/").at(-1) ?? null;
      if (program === null || program.length === 0 || program.length > 64) continue;
      const signal =
        typeof fields.COREDUMP_SIGNAL_NAME === "string"
          ? fields.COREDUMP_SIGNAL_NAME
          : typeof fields.COREDUMP_SIGNAL === "string"
            ? (SIGNAL_NAMES[fields.COREDUMP_SIGNAL] ?? null)
            : null;
      const pid =
        typeof fields.COREDUMP_PID === "string" ? Number(fields.COREDUMP_PID) : Number.NaN;
      out.push({
        program,
        signal: signal ?? "UNKNOWN",
        pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
      });
    } catch {
      // One unreadable line costs that line only.
    }
  }
  return out;
}
