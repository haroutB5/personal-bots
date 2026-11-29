import { describe, expect, it } from "vite-plus/test";

import { explainSystemFailure } from "./systemFailure.ts";

/** The 23 Nov trace, as the chat received it (paths shortened). */
const NOV_23 = [
  "OpenCodeRuntimeError: Failed to start the OpenCode server.",
  "  cause: ProcessReadError: Failed to read exitCode for process '/usr/bin/systemctl'",
  "    at agentScope.readScope (file:///app/dist/cloud/ManagedEndpointRuntime.js:212:19)",
  "    at processRunner (file:///app/dist/processRunner.js:88:11)",
  "  systemctl exited with signal SIGSEGV (exit code 139)",
].join("\n");

const kindOf = (raw: string) => explainSystemFailure(raw)?.kind ?? null;

describe("explainSystemFailure", () => {
  it("names the 23 Nov systemctl crash and says to restart the laptop", () => {
    expect(explainSystemFailure(NOV_23)).toEqual({
      kind: "service_manager_crash",
      message: "The laptop's system service manager is crashing (systemctl). Restart the laptop.",
    });
  });

  it("reads each way a systemctl crash is reported", () => {
    for (const raw of [
      "ProcessReadError: Failed to read exitCode for process '/usr/bin/systemctl'",
      "Command failed: systemctl --user show-environment\nSegmentation fault (core dumped)",
      "systemctl --user is-active t3code.service exited with code 139",
      "spawn systemctl: exitCode 139",
      "systemctl: code=dumped, status=11/SEGV",
    ]) {
      expect(kindOf(raw), raw).toBe("service_manager_crash");
    }
  });

  it("tells an unreachable user manager apart from a crash", () => {
    expect(kindOf("Failed to connect to bus: No medium found")).toBe("service_manager_unreachable");
    expect(
      kindOf("systemctl --user: Failed to connect to user scope bus via local transport"),
    ).toBe("service_manager_unreachable");
    expect(kindOf("$DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined")).toBe(
      "service_manager_unreachable",
    );
  });

  it("names disk, memory and file-limit failures with a next step", () => {
    expect(explainSystemFailure("EROFS: read-only file system, open '/home/h/.t3/x.db'")).toEqual({
      kind: "read_only_disk",
      message:
        "The laptop's disk has switched to read-only, which usually follows a disk error. Restart the laptop.",
    });
    expect(kindOf("ENOSPC: no space left on device, write")).toBe("disk_full");
    expect(kindOf("SqliteError: database or disk is full: disk quota exceeded")).toBe("disk_full");
    expect(kindOf("spawn claude ENOMEM")).toBe("out_of_memory");
    expect(
      kindOf("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory"),
    ).toBe("out_of_memory");
    expect(kindOf("EMFILE: too many open files, watch '/home/h/project'")).toBe("open_file_limit");
  });

  it("names any other crashed program by its plain name", () => {
    expect(explainSystemFailure("Command failed: /usr/local/bin/opencode serve\nSIGSEGV")).toEqual({
      kind: "program_crashed",
      message:
        "A program on the laptop crashed (opencode). Try again. If it keeps happening, restart the laptop.",
    });
    expect(
      explainSystemFailure("ProcessReadError: Failed to read exitCode for process '/usr/bin/git'")
        ?.message,
    ).toBe(
      "A program on the laptop crashed (git). Try again. If it keeps happening, restart the laptop.",
    );
    expect(explainSystemFailure("Segmentation fault (core dumped)")?.message).toBe(
      "A program on the laptop crashed. Try again. If it keeps happening, restart the laptop.",
    );
    // A name that is not a plain program name is left out rather than shown raw.
    expect(explainSystemFailure("process '/tmp/$(rm -rf ~)' SIGSEGV")?.message).toBe(
      "A program on the laptop crashed. Try again. If it keeps happening, restart the laptop.",
    );
  });

  it("leaves every other failure to the caller", () => {
    for (const raw of [
      "",
      "The last turn failed.",
      "API Error: 529 overloaded",
      "You've hit your usage limit. Resets at 5pm.",
      "Error: process exited with code 1",
      "exit code 1390",
      "systemctl --user restart t3code.service",
      "Invalid API key · Please run /login",
      "fetch failed: ECONNRESET",
      "Request timed out after 600000 ms",
      "port 139 is busy",
      "The tests ran out of time",
    ]) {
      expect(explainSystemFailure(raw), raw).toBeNull();
    }
    expect(explainSystemFailure(null)).toBeNull();
    expect(explainSystemFailure(undefined)).toBeNull();
  });

  it("reads only the top of a huge trace, where the cause is", () => {
    expect(explainSystemFailure(`${"x".repeat(2_000_000)} SIGSEGV`)).toBeNull();
    expect(explainSystemFailure(`systemctl SIGSEGV ${"x".repeat(2_000_000)}`)?.kind).toBe(
      "service_manager_crash",
    );
  });
});
