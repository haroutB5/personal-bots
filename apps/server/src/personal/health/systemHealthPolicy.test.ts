import { describe, expect, it } from "vite-plus/test";

import {
  DISK_FAIL_BYTES,
  DISK_WARN_BYTES,
  evaluateSystemHealth,
  formatGigabytes,
  newlyFailing,
  parseAnnounced,
  parseCoredumpJsonLines,
  parseFailedUnits,
  parseKernelCrashLines,
  parseMounts,
  serializeAnnounced,
  systemHealthBrief,
  systemHealthPushText,
  type CommandReading,
  type SystemHealthCheckId,
  type SystemHealthReadings,
  type SystemHealthReport,
} from "./systemHealthPolicy.ts";

const GIB = 1024 ** 3;

const answered = (stdout: string, exitCode = 0, stderr = ""): CommandReading => ({
  exitCode,
  signal: null,
  stdout,
  stderr,
  timedOut: false,
  missing: false,
});

const MOUNTS = [
  "/dev/mapper/root / btrfs rw,relatime,compress=zstd:3,ssd 0 0",
  "proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0",
  "/dev/nvme0n1p1 /boot vfat rw,relatime 0 0",
  "tmpfs /run tmpfs rw,nosuid,nodev 0 0",
].join("\n");

/** A healthy laptop: every check ok. */
const healthy = (overrides: Partial<SystemHealthReadings> = {}): SystemHealthReadings => ({
  linux: true,
  userBus: true,
  systemctl: answered("running\n"),
  mounts: MOUNTS,
  stateDir: "/home/h/.t3/userdata",
  stateDirReadOnly: false,
  disk: { freeBytes: 120 * GIB, totalBytes: 500 * GIB },
  crashes: [],
  failedUnits: answered(""),
  ...overrides,
});

const TIMING = { checkedAt: "2026-11-23T09:00:00.000Z", durationMs: 41 };

const evaluate = (readings: SystemHealthReadings) => evaluateSystemHealth(readings, TIMING);

const byId = (report: SystemHealthReport, id: SystemHealthCheckId) => {
  const found = report.checks.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`no ${id} check`);
  return found;
};

describe("evaluateSystemHealth", () => {
  it("reports a healthy laptop as five passing checks", () => {
    const report = evaluate(healthy());
    expect(report.status).toBe("ok");
    expect(report.checkedAt).toBe(TIMING.checkedAt);
    expect(report.durationMs).toBe(41);
    expect(report.checks.map((entry) => [entry.id, entry.status, entry.summary])).toEqual([
      ["service_manager", "ok", "Responding (running)."],
      ["disk_writable", "ok", "Writable."],
      ["disk_space", "ok", "120 GB free."],
      ["crashes", "ok", "No crashes in the last hour."],
      ["failed_units", "ok", "None failed."],
    ]);
    expect(report.checks.every((entry) => entry.fingerprint === "")).toBe(true);
  });

  it("names the 23 Nov systemctl crash however it ended, and skips the unit list then", () => {
    for (const systemctl of [
      { ...answered(""), exitCode: null, signal: "SIGSEGV" },
      answered("", 139),
      answered("", 135),
    ]) {
      const report = evaluate(healthy({ systemctl }));
      expect(report.status).toBe("fail");
      expect(byId(report, "service_manager")).toEqual({
        id: "service_manager",
        status: "fail",
        label: "Service manager",
        summary: "The laptop's system service manager is crashing (systemctl). Restart the laptop.",
        fingerprint: "crash",
      });
      expect(byId(report, "failed_units").status).toBe("unknown");
    }
  });

  it("tells a silent or unreachable manager from a crash, and a manager that is only degraded", () => {
    const silent = evaluate(
      healthy({ systemctl: { ...answered(""), exitCode: null, timedOut: true } }),
    );
    expect(byId(silent, "service_manager")).toMatchObject({
      status: "fail",
      fingerprint: "timeout",
      summary:
        "The laptop's user service manager isn't answering (systemd --user). Log out of the laptop and back in, or restart it.",
    });
    const unreachable = evaluate(
      healthy({ systemctl: answered("", 1, "Failed to connect to bus: No medium found\n") }),
    );
    expect(byId(unreachable, "service_manager")).toMatchObject({
      status: "fail",
      fingerprint: "unreachable",
    });
    // "degraded" is the manager answering; the failed unit behind it is its own check.
    const degraded = evaluate(
      healthy({
        systemctl: answered("degraded\n", 1),
        failedUnits: answered("syncthing.service loaded failed failed Syncthing\n"),
      }),
    );
    expect(byId(degraded, "service_manager").status).toBe("ok");
    expect(byId(degraded, "failed_units")).toMatchObject({
      status: "fail",
      fingerprint: "syncthing.service",
      summary:
        "A user service has failed: syncthing.service. Check it with systemctl --user status, or restart the laptop.",
    });
    // An answer it does not know is a warning with its words, never a failure.
    const odd = evaluate(healthy({ systemctl: answered("", 1, "Unexpected reply\nmore") }));
    expect(byId(odd, "service_manager")).toMatchObject({
      status: "warn",
      summary: "systemctl answered: Unexpected reply",
    });
    const missing = evaluate(healthy({ systemctl: { ...answered(""), missing: true } }));
    expect(byId(missing, "service_manager").status).toBe("unknown");
  });

  it("fails a read-only root or data drive, and only those", () => {
    const rootRo = evaluate(
      healthy({ mounts: MOUNTS.replace("btrfs rw,relatime", "btrfs ro,relatime") }),
    );
    expect(byId(rootRo, "disk_writable")).toMatchObject({
      status: "fail",
      fingerprint: "/",
      summary:
        "The laptop's disk has switched to read-only, which usually follows a disk error. Restart the laptop.",
    });
    // A read-only mount elsewhere (a CD, a snap) is not the laptop's disk.
    const other = evaluate(healthy({ mounts: `${MOUNTS}\n/dev/sr0 /media/cd iso9660 ro 0 0` }));
    expect(byId(other, "disk_writable").status).toBe("ok");
    // The data drive is found by its longest mount point, spaces escaped as the kernel writes them.
    const dataRo = evaluate(
      healthy({
        stateDir: "/mnt/my data/t3",
        mounts: `${MOUNTS}\n/dev/sdb1 /mnt/my\\040data ext4 ro,relatime 0 0`,
      }),
    );
    expect(byId(dataRo, "disk_writable")).toMatchObject({
      status: "fail",
      fingerprint: "/mnt/my data",
    });
    const erofs = evaluate(healthy({ stateDirReadOnly: true }));
    expect(byId(erofs, "disk_writable")).toMatchObject({ status: "fail", fingerprint: "state" });
    expect(byId(evaluate(healthy({ mounts: null })), "disk_writable").status).toBe("unknown");
  });

  it("warns under 10 GB free and fails under 2 GB", () => {
    const space = (freeBytes: number) =>
      byId(evaluate(healthy({ disk: { freeBytes, totalBytes: 500 * GIB } })), "disk_space");
    expect(space(DISK_WARN_BYTES)).toMatchObject({ status: "ok", summary: "10 GB free." });
    expect(space(DISK_WARN_BYTES - 1)).toMatchObject({
      status: "warn",
      summary: "Disk space is getting low (9.9 GB free).",
    });
    expect(space(DISK_FAIL_BYTES - 1)).toMatchObject({
      status: "fail",
      fingerprint: "low",
      summary:
        "The laptop's disk is almost full (1.9 GB free). Free up some space, or bots will start failing.",
    });
    expect(space(0).summary).toContain("(0.0 GB free)");
    expect(byId(evaluate(healthy({ disk: null })), "disk_space").status).toBe("unknown");
    expect(
      byId(evaluate(healthy({ disk: { freeBytes: 1, totalBytes: 0 } })), "disk_space").status,
    ).toBe("unknown");
  });

  it("fails on a crashing system tool, warns on other crashes and ignores aborts", () => {
    const crashes = (records: SystemHealthReadings["crashes"]) =>
      byId(evaluate(healthy({ crashes: records })), "crashes");
    // The same crash seen in the kernel log and as a coredump counts once.
    expect(
      crashes([
        { program: "systemctl", signal: "SIGSEGV", pid: 1065766 },
        { program: "systemctl", signal: "SIGSEGV", pid: 1065766 },
        { program: "systemctl", signal: "SIGSEGV", pid: 1065790 },
        { program: "qemu-system-x86", signal: "SIGSEGV", pid: 4 },
      ]),
    ).toEqual({
      id: "crashes",
      status: "fail",
      label: "Crashes",
      summary: "systemctl crashed twice in the last hour. Restart the laptop.",
      fingerprint: "systemctl",
    });
    expect(
      crashes([
        { program: "systemd-logind", signal: "SIGBUS", pid: 9 },
        { program: "dbus-broker", signal: "SIGSEGV", pid: 10 },
      ]),
    ).toMatchObject({
      summary:
        "dbus-broker crashed once in the last hour (and 1 more system tool). Restart the laptop.",
      fingerprint: "dbus-broker,systemd-logind",
    });
    expect(
      crashes([
        { program: "qemu-system-x86", signal: "SIGSEGV", pid: 1 },
        { program: "qemu-system-x86", signal: "SIGSEGV", pid: 2 },
        { program: "brave", signal: "SIGILL", pid: 3 },
        { program: "node", signal: "SIGFPE", pid: 5 },
        { program: "gjs", signal: "SIGSEGV", pid: 6 },
      ]),
    ).toMatchObject({
      status: "warn",
      fingerprint: "",
      summary: "Crashed in the last hour: qemu-system-x86 ×2, brave, gjs and 1 more.",
    });
    // Gradle and shells stopping themselves (SIGABRT) are not crashes.
    expect(
      crashes([
        { program: "java", signal: "SIGABRT", pid: 1 },
        { program: "sh", signal: "SIGABRT", pid: 2 },
        { program: "systemctl", signal: "UNKNOWN", pid: 3 },
      ]).status,
    ).toBe("ok");
    expect(crashes(null).status).toBe("unknown");
  });

  it("lists failed units, at most three by name", () => {
    const units = byId(
      evaluate(
        healthy({
          failedUnits: answered(
            [
              "● b.service loaded failed failed B",
              "a.service loaded failed failed A",
              "c.timer loaded failed failed C",
              "d@1.service loaded failed failed D",
            ].join("\n"),
          ),
        }),
      ),
      "failed_units",
    );
    expect(units).toMatchObject({
      status: "fail",
      fingerprint: "a.service,b.service,c.timer,d@1.service",
      summary:
        "4 user services have failed: a.service, b.service, c.timer and 1 more. Check them with systemctl --user status, or restart the laptop.",
    });
    const unlisted = evaluate(
      healthy({ failedUnits: { ...answered(""), exitCode: null, timedOut: true } }),
    );
    expect(byId(unlisted, "failed_units").status).toBe("unknown");
  });

  it("never fails the systemctl checks of a server started outside a login session", () => {
    // A throwaway server has no XDG_RUNTIME_DIR: its systemctl could only fail to connect.
    const report = evaluate(
      healthy({
        userBus: false,
        systemctl: null,
        failedUnits: null,
        crashes: [{ program: "systemctl", signal: "SIGSEGV", pid: 9 }],
      }),
    );
    const skipped = "Not checked: this server runs outside a login session.";
    expect(byId(report, "service_manager")).toMatchObject({ status: "unknown", summary: skipped });
    expect(byId(report, "failed_units")).toMatchObject({ status: "unknown", summary: skipped });
    // The laptop's own crash log still counts.
    expect(byId(report, "crashes").status).toBe("fail");
    expect(evaluate(healthy({ userBus: false, systemctl: null, failedUnits: null })).status).toBe(
      "ok",
    );
  });

  it("checks only the disk off Linux, and counts unknown as ok", () => {
    const report = evaluate(
      healthy({ linux: false, systemctl: null, mounts: null, crashes: null, failedUnits: null }),
    );
    expect(report.checks.map((entry) => [entry.id, entry.status])).toEqual([
      ["disk_writable", "ok"],
      ["disk_space", "ok"],
    ]);
    expect(report.status).toBe("ok");
    const blind = evaluate(healthy({ crashes: null, mounts: null }));
    expect(blind.status).toBe("ok");
    expect(byId(blind, "crashes").status).toBe("unknown");
    expect(evaluate(healthy({ disk: { freeBytes: 5 * GIB, totalBytes: 9 * GIB } })).status).toBe(
      "warn",
    );
  });
});

describe("newlyFailing", () => {
  const crash = evaluate(healthy({ systemctl: answered("", 139) }));

  it("announces a failure once, again when it changes shape or comes back", () => {
    const first = newlyFailing(crash, new Map());
    expect(first.fresh.map((entry) => entry.id)).toEqual(["service_manager"]);
    expect([...first.next]).toEqual([["service_manager", "crash"]]);
    // Still failing the same way: nothing new.
    expect(newlyFailing(crash, first.next).fresh).toEqual([]);
    // Same check, another cause: new.
    const silent = evaluate(
      healthy({ systemctl: { ...answered(""), exitCode: null, timedOut: true } }),
    );
    expect(newlyFailing(silent, first.next).fresh.map((entry) => entry.fingerprint)).toEqual([
      "timeout",
    ]);
    // Recovered, then failing again: a new spell.
    const recovered = newlyFailing(evaluate(healthy()), first.next);
    expect(recovered.fresh).toEqual([]);
    expect(recovered.next.size).toBe(0);
    expect(newlyFailing(crash, recovered.next).fresh).toHaveLength(1);
  });

  it("keeps a spell while the check cannot run, and never announces a warning", () => {
    const announced = new Map([["crashes", "systemctl"]]);
    const blind = newlyFailing(evaluate(healthy({ crashes: null })), announced);
    expect(blind.fresh).toEqual([]);
    expect([...blind.next]).toEqual([["crashes", "systemctl"]]);
    const low = evaluate(healthy({ disk: { freeBytes: 5 * GIB, totalBytes: 9 * GIB } }));
    expect(newlyFailing(low, new Map()).fresh).toEqual([]);
  });

  it("stores what was announced as small, stable JSON and reads damage as nothing", () => {
    const stored = serializeAnnounced(
      new Map([
        ["failed_units", "a.service"],
        ["crashes", "systemctl"],
      ]),
    );
    expect(stored).toBe('{"crashes":"systemctl","failed_units":"a.service"}');
    expect([...parseAnnounced(stored)]).toEqual([
      ["crashes", "systemctl"],
      ["failed_units", "a.service"],
    ]);
    for (const damaged of [undefined, "", "{", "[]", "null", '"x"', '{"a":1}']) {
      expect(parseAnnounced(damaged).size, String(damaged)).toBe(0);
    }
  });
});

describe("the brief and the notification text", () => {
  it("carries failing checks only, in a few short fields", () => {
    const report = evaluate(
      healthy({
        systemctl: answered("", 139),
        disk: { freeBytes: 5 * GIB, totalBytes: 9 * GIB },
      }),
    );
    expect(systemHealthBrief(report)).toEqual({
      checkedAt: TIMING.checkedAt,
      failing: [
        {
          id: "service_manager",
          label: "Service manager",
          summary:
            "The laptop's system service manager is crashing (systemctl). Restart the laptop.",
        },
      ],
    });
    expect(systemHealthBrief(evaluate(healthy())).failing).toEqual([]);
  });

  it("leads with the first failure and counts the rest", () => {
    const report = evaluate(
      healthy({
        systemctl: answered("", 139),
        stateDirReadOnly: true,
        disk: { freeBytes: GIB, totalBytes: 9 * GIB },
      }),
    );
    const fresh = newlyFailing(report, new Map()).fresh;
    expect(systemHealthPushText(fresh)).toEqual({
      title: "Laptop problem",
      body: "The laptop's system service manager is crashing (systemctl). Restart the laptop. (2 more problems found.)",
    });
    expect(systemHealthPushText(fresh.slice(0, 2)).body).toMatch(/\(1 more problem found\.\)$/);
    expect(systemHealthPushText(fresh.slice(0, 1)).body).not.toContain("more problem");
  });
});

describe("the readers", () => {
  it("reads kernel crash lines as the kernel writes them", () => {
    expect(
      parseKernelCrashLines([
        "systemctl[1065766]: segfault at 7ffd5c0 ip 00007f3 sp 00007ffd error 4 in ld-linux-x86-64.so.2[7f3+2a000]",
        "traps: brave[9123] general protection fault ip:55d sp:7ff error:0 in brave[55d+9]",
        "traps: node[44] trap invalid opcode ip:1 sp:2 error:0 in node[1+2]",
        "traps: calc[45] trap divide error ip:1 sp:2 error:0",
        "app[46]: bus error at 0",
        "usb 1-1: new high-speed USB device number 5",
        'audit: type=1701 audit(1.2:3): auid=1000 pid=12 comm="x" sig=11',
      ]),
    ).toEqual([
      { program: "systemctl", pid: 1065766, signal: "SIGSEGV" },
      { program: "brave", pid: 9123, signal: "SIGSEGV" },
      { program: "node", pid: 44, signal: "SIGILL" },
      { program: "calc", pid: 45, signal: "SIGFPE" },
      { program: "app", pid: 46, signal: "SIGBUS" },
    ]);
  });

  it("reads coredump records, with a numeric signal when the name is missing", () => {
    const lines = [
      JSON.stringify({
        COREDUMP_COMM: "systemctl",
        COREDUMP_SIGNAL_NAME: "SIGSEGV",
        COREDUMP_PID: "77",
      }),
      JSON.stringify({
        COREDUMP_EXE: "/usr/bin/qemu-system-x86_64",
        COREDUMP_SIGNAL: "11",
        COREDUMP_PID: "78",
      }),
      JSON.stringify({ COREDUMP_COMM: "sh", COREDUMP_SIGNAL_NAME: "SIGABRT", COREDUMP_PID: "x" }),
      JSON.stringify({ COREDUMP_COMM: "odd", COREDUMP_SIGNAL: "99" }),
      JSON.stringify({ COREDUMP_COMM: ["binary"], COREDUMP_SIGNAL_NAME: "SIGSEGV" }),
      "not json",
      "",
    ].join("\n");
    expect(parseCoredumpJsonLines(lines)).toEqual([
      { program: "systemctl", signal: "SIGSEGV", pid: 77 },
      { program: "qemu-system-x86_64", signal: "SIGSEGV", pid: 78 },
      { program: "sh", signal: "SIGABRT", pid: null },
      { program: "odd", signal: "UNKNOWN", pid: null },
    ]);
  });

  it("reads mounts, failed units and sizes", () => {
    expect(parseMounts("a /x\\040y ext4 ro,noatime 0 0\nshort line\n")).toEqual([
      { mountPoint: "/x y", options: ["ro", "noatime"] },
    ]);
    expect(
      parseFailedUnits(
        "× app.service loaded failed failed App\n  \nnot-a-unit\n* x.socket loaded failed failed X\n",
      ),
    ).toEqual(["app.service", "x.socket"]);
    expect(formatGigabytes(1.25 * GIB)).toBe("1.2 GB");
    expect(formatGigabytes(37.9 * GIB)).toBe("37 GB");
  });
});
