import { describe, expect, it } from "vite-plus/test";

import { maskedWorkRecord, plainError, plainErrorText } from "./taskPresentation.ts";

describe("plainError", () => {
  it("names a laptop failure and keeps the original text as detail", () => {
    expect(plainError("EROFS: read-only file system, open '/home/h/.t3/state.db'")).toEqual({
      message:
        "The laptop's disk has switched to read-only, which usually follows a disk error. Restart the laptop.",
      detail: "EROFS: read-only file system, open '/home/h/.t3/state.db'",
    });
  });

  it("shows any other error as it is", () => {
    expect(plainError("The bot gave up: missing API key")).toEqual({
      message: "The bot gave up: missing API key",
      detail: null,
    });
    expect(plainErrorText(null)).toBeNull();
    expect(plainErrorText("ENOSPC: no space left on device")).toBe(
      "The laptop's disk is full. Free up some space, then try again.",
    );
  });
});

describe("Task detail masks credentials (1.67.73)", () => {
  it("hides them in an error", () => {
    expect(plainError("Command failed: DEPLOY_KEY=zq81 ./deploy.sh").message).toBe(
      "Command failed: [hidden] ./deploy.sh",
    );
  });

  it("hides them in every field of the work record", () => {
    const record = maskedWorkRecord({
      objective: "Ship with --token tk42z",
      decisions: ["Use DB_PASSWORD=hunter2"],
      evidence: [{ label: "curl --secret s3kr1t", ref: "api.example.com?key=k3yv4l" }],
      outstanding: ["Rotate GITHUB_TOKEN=abc"],
      nextStep: "Run with Bearer x9y8z7",
      lastStatus: null,
      lastResult: "Set MYAPP_X=plainvalue",
      updates: [{ at: "2026-11-29T00:00:00Z", text: "-u admin:adm1npw" }],
      updatedAt: "2026-11-29T00:00:00Z",
    });
    const shown = JSON.stringify(record);
    for (const secret of [
      "tk42z",
      "hunter2",
      "s3kr1t",
      "k3yv4l",
      "=abc",
      "x9y8z7",
      "plainvalue",
      "adm1npw",
    ]) {
      expect(shown).not.toContain(secret);
    }
    expect(record.objective).toBe("Ship with --token [hidden]");
  });

  it("keeps paths readable in the work record (1.67.73 review)", () => {
    const path = "qa/hbots-16773/3g/ab2-16773/3g-20261129T200345Z";
    const diff = "git diff -- packages/contracts/src/personalProgressNote.ts";
    const record = maskedWorkRecord({
      objective: "cd /home/harout/Claude/AI/_wt/hbots-slot-1/apps/hbots-mobile && ls",
      decisions: [diff],
      evidence: [{ label: "3G A/B", ref: path }],
      outstanding: [],
      nextStep: "mysql -phunter2 app",
      lastStatus: null,
      lastResult: "",
      updates: [],
      updatedAt: "2026-11-29T00:00:00Z",
    });
    expect(record.objective).toBe(
      "cd /home/harout/Claude/AI/_wt/hbots-slot-1/apps/hbots-mobile && ls",
    );
    expect(record.decisions).toEqual([diff]);
    expect(record.evidence[0]?.ref).toBe(path);
    expect(record.nextStep).toBe("mysql -p[hidden] app");
  });
});
