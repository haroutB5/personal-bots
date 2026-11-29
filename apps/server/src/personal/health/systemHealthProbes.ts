// @effect-diagnostics nodeBuiltinImport:off - Effect has no statfs or access(W_OK), and the probes must run fixed argv with a hard kill.
/**
 * The readings behind the laptop health check (rules in systemHealthPolicy.ts).
 *
 * Cheap by design, so it can run every five minutes: four short commands with
 * no shell and a hard 5 s kill, one read of `/proc/self/mounts`, one `statfs`
 * and one `access` of the server's data directory, all at once. Nothing here
 * writes. Every failure becomes a reading ("could not run"), never an error.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import {
  parseCoredumpJsonLines,
  parseKernelCrashLines,
  SYSTEM_HEALTH_COMMAND_TIMEOUT_MS,
  SYSTEM_HEALTH_CRASH_WINDOW_MINUTES,
  type CommandReading,
  type CrashRecord,
  type SystemHealthReadings,
} from "./systemHealthPolicy.ts";

/** systemd-coredump's "Process … dumped core" entries. */
const COREDUMP_MESSAGE_ID = "fc2e22bc6ee647b6b90729ab34a250b1";
const KERNEL_CRASH_PATTERN =
  "segfault at|general protection|trap invalid opcode|trap divide error|bus error";
const MAX_OUTPUT_BYTES = 1024 * 1024;

export type CommandRunner = (
  file: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
) => Promise<CommandReading>;

/** Runs a fixed argv with no shell, killed hard at the deadline. */
export const runCommand: CommandRunner = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    NodeChildProcess.execFile(
      file,
      [...args],
      {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: MAX_OUTPUT_BYTES,
        shell: false,
        windowsHide: true,
        env: { ...process.env, LC_ALL: "C", SYSTEMD_COLORS: "0", SYSTEMD_PAGER: "" },
      },
      (error, stdout, stderr) => {
        const out = String(stdout);
        const err = String(stderr);
        if (error === null) {
          resolve({
            exitCode: 0,
            signal: null,
            stdout: out,
            stderr: err,
            timedOut: false,
            missing: false,
          });
          return;
        }
        const failure = error as NodeJS.ErrnoException & {
          readonly killed?: boolean;
          readonly signal?: NodeJS.Signals | null;
        };
        const code = failure.code as unknown;
        const missing = code === "ENOENT";
        // Our own deadline kills with SIGKILL and sets `killed`; a crash sets only `signal`.
        const timedOut = failure.killed === true && failure.signal === "SIGKILL";
        resolve({
          exitCode: typeof code === "number" ? code : null,
          signal: timedOut ? null : (failure.signal ?? null),
          stdout: out,
          stderr: err.length > 0 ? err : missing ? "" : failure.message,
          timedOut,
          missing,
        });
      },
    );
  });

/** journalctl's word for "you may not read these": the probe then knows nothing, not "no crashes". */
const JOURNAL_DENIED = /insufficient permissions|not seeing messages|no journal files were opened/i;

/**
 * journalctl exits 1 with nothing on stderr when a pattern matched no line;
 * that is an answer ("none"), unlike a denied or failed read.
 */
function journalLines(reading: CommandReading): ReadonlyArray<string> | null {
  if (reading.missing || reading.timedOut || reading.signal !== null) return null;
  if (JOURNAL_DENIED.test(reading.stderr) && reading.stdout.trim().length === 0) return null;
  if (reading.exitCode === 0 || (reading.exitCode === 1 && reading.stderr.trim().length === 0)) {
    return reading.stdout.split("\n").filter((line) => line.trim().length > 0);
  }
  return null;
}

/** Crashes in the window from both the kernel log and systemd-coredump, or null when neither reads. */
export async function readCrashes(
  run: CommandRunner,
  timeoutMs: number = SYSTEM_HEALTH_COMMAND_TIMEOUT_MS,
): Promise<ReadonlyArray<CrashRecord> | null> {
  const since = `--since=-${SYSTEM_HEALTH_CRASH_WINDOW_MINUTES}min`;
  const [kernel, coredumps] = await Promise.all([
    run(
      "journalctl",
      ["-k", since, "-q", "--no-pager", "-o", "cat", "-n", "500", "-g", KERNEL_CRASH_PATTERN],
      timeoutMs,
    ),
    run(
      "journalctl",
      [
        since,
        "-q",
        "--no-pager",
        "-o",
        "json",
        "--output-fields=COREDUMP_COMM,COREDUMP_EXE,COREDUMP_SIGNAL_NAME,COREDUMP_SIGNAL,COREDUMP_PID",
        "-n",
        "200",
        `MESSAGE_ID=${COREDUMP_MESSAGE_ID}`,
      ],
      timeoutMs,
    ),
  ]);
  const kernelLines = journalLines(kernel);
  const coredumpLines = journalLines(coredumps);
  if (kernelLines === null && coredumpLines === null) return null;
  return [
    ...(kernelLines === null ? [] : parseKernelCrashLines(kernelLines)),
    ...(coredumpLines === null ? [] : parseCoredumpJsonLines(coredumpLines.join("\n"))),
  ];
}

export interface SystemHealthProbeDeps {
  readonly platform: NodeJS.Platform;
  /** The server has a user session bus to ask; without one the systemctl probes are skipped. */
  readonly userBus: boolean;
  /** The directory holding the server's data: its drive is the one checked. */
  readonly stateDir: string;
  readonly run: CommandRunner;
  readonly readMounts: () => Promise<string>;
  readonly statfs: (
    path: string,
  ) => Promise<{ readonly freeBytes: number; readonly totalBytes: number }>;
  /** Resolves when writable; rejects with the errno otherwise. */
  readonly accessWritable: (path: string) => Promise<void>;
  readonly timeoutMs?: number;
}

/** What `systemctl --user` needs to find the user manager (sd_bus_open_user). */
export const hasUserBus = (env: NodeJS.ProcessEnv): boolean =>
  Boolean(env.XDG_RUNTIME_DIR?.trim() || env.DBUS_SESSION_BUS_ADDRESS?.trim());

export const liveProbeDeps = (stateDir: string): SystemHealthProbeDeps => ({
  platform: process.platform,
  userBus: hasUserBus(process.env),
  stateDir,
  run: runCommand,
  readMounts: () => NodeFSP.readFile("/proc/self/mounts", "utf8"),
  statfs: async (path) => {
    const stats = await NodeFSP.statfs(path);
    return { freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize };
  },
  accessWritable: (path) => NodeFSP.access(path, NodeFS.constants.W_OK),
});

/** One round of readings, every probe at once. Never rejects. */
export async function readSystemHealth(deps: SystemHealthProbeDeps): Promise<SystemHealthReadings> {
  const linux = deps.platform === "linux";
  const systemd = linux && deps.userBus;
  const timeoutMs = deps.timeoutMs ?? SYSTEM_HEALTH_COMMAND_TIMEOUT_MS;
  const [systemctl, mounts, stateDirReadOnly, disk, crashes, failedUnits] = await Promise.all([
    systemd ? deps.run("systemctl", ["--user", "is-system-running"], timeoutMs) : null,
    linux ? deps.readMounts().catch(() => null) : null,
    deps.accessWritable(deps.stateDir).then(
      () => false,
      (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === "EROFS",
    ),
    deps.statfs(deps.stateDir).catch(() => null),
    linux ? readCrashes(deps.run, timeoutMs).catch(() => null) : null,
    systemd
      ? deps.run(
          "systemctl",
          ["--user", "--failed", "--plain", "--no-legend", "--no-pager"],
          timeoutMs,
        )
      : null,
  ]);
  return {
    linux,
    userBus: deps.userBus,
    systemctl,
    mounts,
    stateDir: deps.stateDir,
    stateDirReadOnly,
    disk,
    crashes,
    failedUnits,
  };
}
