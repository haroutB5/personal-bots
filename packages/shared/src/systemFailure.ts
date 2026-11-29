/**
 * Failures of the laptop itself (a crashing systemctl, a full or read-only
 * disk), read from a provider's or start error's raw text as plain words and a
 * next step. Usage limits and sign-in stay with turnFailure.ts.
 */
export type SystemFailureKind =
  /** `systemctl` (the system service manager's tool) crashed or died on a signal. */
  | "service_manager_crash"
  /** The per-user service manager (systemd --user) or its bus is not answering. */
  | "service_manager_unreachable"
  /** The disk went read-only, which Linux does after a disk error. */
  | "read_only_disk"
  /** No space left on the disk. */
  | "disk_full"
  /** The laptop ran out of memory. */
  | "out_of_memory"
  /** The process or the system hit its open-file limit. */
  | "open_file_limit"
  /** Some other program crashed on a signal (segfault, bus error, core dump). */
  | "program_crashed";

export interface SystemFailure {
  readonly kind: SystemFailureKind;
  /** What broke, in plain words, then the next step. One or two short sentences. */
  readonly message: string;
}

/** A crash on a signal, as Node, Effect's process runner and the shell report it. */
const CRASH =
  /\bsig(?:segv|bus|ill|fpe)\b|\bsegv\b|segmentation fault|signal (?:11|7|4|8)\b|core dumped|exit(?:ed)?(?: with)?(?: ?code| status)?[\s:=]*139\b|\bcode[\s:=]+139\b|failed to read exit ?code/;

const SYSTEMCTL = /\bsystemctl\b/;

const BUS_UNREACHABLE =
  /failed to connect to (?:user scope )?bus|failed to connect to bus|dbus_session_bus_address|xdg_runtime_dir (?:is )?not set|could not connect to the user (?:service )?manager|failed to connect to systemd/;

const READ_ONLY = /\berofs\b|read-only file ?system/;

const DISK_FULL =
  /\benospc\b|no space left on device|\bedquot\b|disk quota exceeded|database or disk is full|\bsqlite_full\b/;

const OUT_OF_MEMORY =
  /\benomem\b|cannot allocate memory|javascript heap out of memory|\boom[- ]kill(?:er|ed)?\b|out of memory: kill(?:ed)? process/;

const OPEN_FILES = /\bemfile\b|\benfile\b|too many open files/;

/**
 * The program a crash names, as a short plain word: the last part of a path
 * in `process '/usr/bin/x'`, `spawn x`, `Command failed: x` or `command: x`. Null when none is
 * named or the name is not a plain program name.
 */
function crashedProgram(raw: string): string | null {
  const candidates = [
    /process ['"`]([^'"`]{1,200})['"`]/i.exec(raw)?.[1],
    /\bspawn(?:Sync)? ['"`]?([^\s'"`]{1,200})/i.exec(raw)?.[1],
    /\bcommand failed:\s*['"`]?([^\s'"`]{1,200})/i.exec(raw)?.[1],
    /\bcommand\s*[:=]\s*['"`]?([^\s'"`]{1,200})/i.exec(raw)?.[1],
  ];
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const name = candidate.split(/[\\/]/).at(-1) ?? "";
    if (/^[A-Za-z0-9][A-Za-z0-9._+-]{0,40}$/.test(name)) return name;
  }
  return null;
}

/**
 * Reads a raw error as a failure of the laptop, or null when it is not one
 * (most errors). Checked from the most specific cause to the least: a
 * systemctl crash names systemctl, not "a program".
 */
export function explainSystemFailure(raw: string | null | undefined): SystemFailure | null {
  if (raw === null || raw === undefined || raw.length === 0) return null;
  // Long traces are cut: the cause is near the top, and the regexes stay cheap.
  const text = raw.slice(0, 8_000).toLowerCase();
  if (SYSTEMCTL.test(text) && CRASH.test(text)) {
    return {
      kind: "service_manager_crash",
      message: "The laptop's system service manager is crashing (systemctl). Restart the laptop.",
    };
  }
  if (BUS_UNREACHABLE.test(text)) {
    return {
      kind: "service_manager_unreachable",
      message:
        "The laptop's user service manager isn't answering (systemd --user). Log out of the laptop and back in, or restart it.",
    };
  }
  if (READ_ONLY.test(text)) {
    return {
      kind: "read_only_disk",
      message:
        "The laptop's disk has switched to read-only, which usually follows a disk error. Restart the laptop.",
    };
  }
  if (DISK_FULL.test(text)) {
    return {
      kind: "disk_full",
      message: "The laptop's disk is full. Free up some space, then try again.",
    };
  }
  if (OUT_OF_MEMORY.test(text)) {
    return {
      kind: "out_of_memory",
      message:
        "The laptop ran out of memory. Close some apps, then try again. If it keeps happening, restart the laptop.",
    };
  }
  if (OPEN_FILES.test(text)) {
    return {
      kind: "open_file_limit",
      message: "The laptop hit its limit of open files. Restart the laptop, then try again.",
    };
  }
  if (CRASH.test(text)) {
    const program = crashedProgram(raw.slice(0, 8_000));
    return {
      kind: "program_crashed",
      message:
        program === null
          ? "A program on the laptop crashed. Try again. If it keeps happening, restart the laptop."
          : `A program on the laptop crashed (${program}). Try again. If it keeps happening, restart the laptop.`,
    };
  }
  return null;
}
