import { describe, expect, it } from "vite-plus/test";

import {
  hasUserBus,
  readCrashes,
  readSystemHealth,
  runCommand,
  type CommandRunner,
  type SystemHealthProbeDeps,
} from "./systemHealthProbes.ts";
import type { CommandReading } from "./systemHealthPolicy.ts";

const reading = (overrides: Partial<CommandReading> = {}): CommandReading => ({
  exitCode: 0,
  signal: null,
  stdout: "",
  stderr: "",
  timedOut: false,
  missing: false,
  ...overrides,
});

interface Call {
  readonly file: string;
  readonly args: ReadonlyArray<string>;
  readonly timeoutMs: number;
}

/** Answers by the first argument that tells the four commands apart. */
const fakeRunner = (answers: {
  readonly running?: CommandReading;
  readonly failed?: CommandReading;
  readonly kernel?: CommandReading;
  readonly coredumps?: CommandReading;
}) => {
  const calls: Array<Call> = [];
  const run: CommandRunner = async (file, args, timeoutMs) => {
    calls.push({ file, args, timeoutMs });
    if (args.includes("is-system-running"))
      return answers.running ?? reading({ stdout: "running\n" });
    if (args.includes("--failed")) return answers.failed ?? reading();
    if (args.includes("-k")) return answers.kernel ?? reading({ exitCode: 1 });
    return answers.coredumps ?? reading();
  };
  return { run, calls };
};

const deps = (
  run: CommandRunner,
  overrides: Partial<SystemHealthProbeDeps> = {},
): SystemHealthProbeDeps => ({
  platform: "linux",
  userBus: true,
  stateDir: "/home/h/.t3/userdata",
  run,
  readMounts: async () => "/dev/root / ext4 rw 0 0\n",
  statfs: async () => ({ freeBytes: 50 * 1024 ** 3, totalBytes: 100 * 1024 ** 3 }),
  accessWritable: async () => undefined,
  timeoutMs: 1_234,
  ...overrides,
});

describe("readCrashes", () => {
  it("joins kernel lines and coredump records from the last hour", async () => {
    const { run, calls } = fakeRunner({
      kernel: reading({
        stdout: "systemctl[42]: segfault at 0 ip 1 sp 2 error 4 in ld-linux-x86-64.so.2\n",
      }),
      coredumps: reading({
        stdout: `${JSON.stringify({ COREDUMP_COMM: "systemctl", COREDUMP_SIGNAL_NAME: "SIGSEGV", COREDUMP_PID: "42" })}\n`,
      }),
    });
    expect(await readCrashes(run, 900)).toEqual([
      { program: "systemctl", pid: 42, signal: "SIGSEGV" },
      { program: "systemctl", signal: "SIGSEGV", pid: 42 },
    ]);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.file).toBe("journalctl");
      expect(call.args).toContain("--since=-60min");
      expect(call.args).toContain("--no-pager");
      expect(call.timeoutMs).toBe(900);
    }
    expect(
      calls.some((call) => call.args.includes("MESSAGE_ID=fc2e22bc6ee647b6b90729ab34a250b1")),
    ).toBe(true);
  });

  it("takes journalctl's exit 1 with a quiet stderr as no matches", async () => {
    const { run } = fakeRunner({ kernel: reading({ exitCode: 1 }), coredumps: reading() });
    expect(await readCrashes(run)).toEqual([]);
  });

  it("knows nothing when neither log reads, and keeps the one that does", async () => {
    const denied = reading({
      exitCode: 1,
      stderr: "Hint: You are currently not seeing messages from other users and the system.",
    });
    const both = fakeRunner({
      kernel: denied,
      coredumps: reading({ timedOut: true, exitCode: null }),
    });
    expect(await readCrashes(both.run)).toBeNull();
    const one = fakeRunner({
      kernel: reading({ missing: true, exitCode: null }),
      coredumps: reading({
        stdout: `${JSON.stringify({ COREDUMP_COMM: "brave", COREDUMP_SIGNAL_NAME: "SIGILL", COREDUMP_PID: "7" })}\n`,
      }),
    });
    expect(await readCrashes(one.run)).toEqual([{ program: "brave", signal: "SIGILL", pid: 7 }]);
    const failed = fakeRunner({
      kernel: reading({ exitCode: 1, stderr: "Failed to open journal" }),
      coredumps: reading({ signal: "SIGSEGV", exitCode: null }),
    });
    expect(await readCrashes(failed.run)).toBeNull();
  });
});

describe("readSystemHealth", () => {
  it("runs every probe at once, with the fixed commands and the deadline", async () => {
    const { run, calls } = fakeRunner({
      failed: reading({ stdout: "a.service loaded failed failed A\n" }),
    });
    const readings = await readSystemHealth(deps(run));
    expect(readings).toMatchObject({
      linux: true,
      userBus: true,
      systemctl: { stdout: "running\n" },
      mounts: "/dev/root / ext4 rw 0 0\n",
      stateDir: "/home/h/.t3/userdata",
      stateDirReadOnly: false,
      disk: { freeBytes: 50 * 1024 ** 3, totalBytes: 100 * 1024 ** 3 },
      crashes: [],
      failedUnits: { stdout: "a.service loaded failed failed A\n" },
    });
    const systemctl = calls.filter((call) => call.file === "systemctl").map((call) => call.args);
    expect(systemctl).toEqual([
      ["--user", "is-system-running"],
      ["--user", "--failed", "--plain", "--no-legend", "--no-pager"],
    ]);
    expect(calls.every((call) => call.timeoutMs === 1_234)).toBe(true);
  });

  it("turns every failing probe into a reading, never a rejection", async () => {
    const { run } = fakeRunner({});
    const erofs = Object.assign(new Error("read-only"), { code: "EROFS" });
    const readings = await readSystemHealth(
      deps(run, {
        readMounts: async () => {
          throw new Error("no proc");
        },
        statfs: async () => {
          throw new Error("EIO");
        },
        accessWritable: async () => {
          throw erofs;
        },
      }),
    );
    expect(readings).toMatchObject({ mounts: null, disk: null, stateDirReadOnly: true });
    const denied = await readSystemHealth(
      deps(run, {
        accessWritable: async () => {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        },
      }),
    );
    expect(denied.stateDirReadOnly).toBe(false);
    const broken: CommandRunner = async () => {
      throw new Error("spawn failed");
    };
    const blind = await readSystemHealth(
      deps(broken, {
        run: async (...args) => {
          if (args[0] === "journalctl") return broken(...args);
          return reading({ stdout: "running\n" });
        },
      }),
    );
    expect(blind.crashes).toBeNull();
  });

  it("checks only the disk off Linux", async () => {
    const { run, calls } = fakeRunner({});
    const readings = await readSystemHealth(deps(run, { platform: "win32" }));
    expect(readings).toMatchObject({
      linux: false,
      systemctl: null,
      mounts: null,
      crashes: null,
      failedUnits: null,
    });
    expect(readings.disk).not.toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("without a user session bus", () => {
  it("runs no systemctl probe, and still reads the crash log and the disk", async () => {
    const { run, calls } = fakeRunner({});
    const readings = await readSystemHealth(deps(run, { userBus: false }));
    expect(readings).toMatchObject({
      linux: true,
      userBus: false,
      systemctl: null,
      failedUnits: null,
      crashes: [],
    });
    expect(readings.disk).not.toBeNull();
    expect(calls.map((call) => call.file)).toEqual(["journalctl", "journalctl"]);
  });

  it("counts XDG_RUNTIME_DIR or DBUS_SESSION_BUS_ADDRESS as a bus, and blanks as none", () => {
    expect(hasUserBus({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBe(true);
    expect(hasUserBus({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" })).toBe(true);
    expect(hasUserBus({})).toBe(false);
    expect(hasUserBus({ XDG_RUNTIME_DIR: " ", DBUS_SESSION_BUS_ADDRESS: "" })).toBe(false);
  });
});

describe("runCommand", () => {
  it("reports a death by signal as that signal, not as a timeout", async () => {
    // SIGKILL rather than a real crash: a SIGSEGV here left a coredump in the laptop's
    // journal on every test run, which the live health check then reported.
    const result = await runCommand("sh", ["-c", "kill -KILL $$"], 5_000);
    expect(result).toMatchObject({
      signal: "SIGKILL",
      timedOut: false,
      missing: false,
      exitCode: null,
    });
  });

  // Unkilled, `sleep 30` would outlast the test's own timeout.
  it("kills a command at its deadline and says it timed out", async () => {
    const result = await runCommand("sleep", ["30"], 150);
    expect(result).toMatchObject({ timedOut: true, signal: null, exitCode: null });
  });

  it("tells a missing program from a failing one, and passes no shell", async () => {
    expect(await runCommand("hbots-no-such-program-xyz", [], 1_000)).toMatchObject({
      missing: true,
      timedOut: false,
    });
    expect(await runCommand("sh", ["-c", "echo out; echo err >&2; exit 3"], 5_000)).toEqual({
      exitCode: 3,
      signal: null,
      stdout: "out\n",
      stderr: "err\n",
      timedOut: false,
      missing: false,
    });
    // An argument is never read by a shell.
    const literal = await runCommand("echo", ["$(id -u); ls"], 5_000);
    expect(literal.stdout).toBe("$(id -u); ls\n");
  });
});
