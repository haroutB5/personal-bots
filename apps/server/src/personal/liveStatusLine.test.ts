import { describe, expect, it } from "vite-plus/test";

import {
  PERSONAL_LIVE_STATUS_MAX_CHARS,
  WRITING_REPLY_LINE,
  liveReplyLine,
  liveStatusLine,
  liveStatusText,
} from "@t3tools/contracts";

import { liveStatusForStep } from "./tasks/taskLiveStatus.ts";

// Fake credentials are built at run time, so no scanner mistakes this file for a leak.
const fake = (...parts: ReadonlyArray<string>) => parts.join("");
const GITHUB = fake("gh", "p_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8");
const OPENAI = fake("sk", "-", "proj", "Abcdefghijklmnopqrstuvwx1234");
const SLACK = fake("xo", "xb-", "1234567890-abcdefghij");
const AWS = fake("AK", "IA", "ABCDEFGHIJKLMNOP");
const JWT = fake("ey", "JhbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", ".", "abcdefghij");

describe("liveStatusLine", () => {
  it("says what a command is for, from its description, never its command", () => {
    expect(
      liveStatusLine({
        type: "command_execution",
        description: "build APK",
        title: `curl -H "Authorization: Bearer ${OPENAI}" https://api.example.com`,
      }),
    ).toBe("Running: build APK");
  });

  it("falls back to a generic line for a command without a description (Codex)", () => {
    expect(liveStatusLine({ type: "command_execution", description: null })).toBe(
      "Running a command",
    );
    expect(liveStatusLine({ type: "command_execution", description: "   " })).toBe(
      "Running a command",
    );
  });

  it("names tools, subagents and waits for the owner", () => {
    expect(liveStatusLine({ type: "dynamic_tool", title: "Delegate task" })).toBe(
      "Running: Delegate task",
    );
    expect(
      liveStatusLine({ type: "dynamic_tool", toolName: "mcp__t3-code__update_work_record" }),
    ).toBe("Running: update work record");
    expect(liveStatusLine({ type: "dynamic_tool" })).toBe("Using a tool");
    expect(liveStatusLine({ type: "subagent", title: "Explore the task feed" })).toBe(
      "Running: Explore the task feed",
    );
    expect(liveStatusLine({ type: "subagent" })).toBe("Running a subagent");
    expect(liveStatusLine({ type: "user_input_request" })).toBe("Waiting for your answer");
    expect(liveStatusLine({ type: "approval_request" })).toBe("Waiting for your approval");
  });

  it("has no line for a step that is not a tool step", () => {
    expect(liveStatusLine({ type: "assistant_message", title: "Done" })).toBeNull();
    expect(liveStatusLine({ type: "reasoning" })).toBeNull();
    expect(liveStatusForStep(undefined)).toBeNull();
  });

  it("is never longer than the line allows", () => {
    const line = liveStatusLine({ type: "command_execution", description: "word ".repeat(60) });
    expect(line).not.toBeNull();
    expect(line!.length).toBeLessThanOrEqual(PERSONAL_LIVE_STATUS_MAX_CHARS);
    expect(line!.endsWith("…")).toBe(true);
  });
});

describe("liveStatusText redaction", () => {
  const shown = (description: string) =>
    liveStatusLine({ type: "command_execution", description }) ?? "";

  it("hides credential-looking runs", () => {
    for (const secret of [GITHUB, OPENAI, SLACK, AWS, JWT]) {
      const line = shown(`Push with ${secret} now`);
      expect(line).not.toContain(secret);
      expect(line).toContain("[hidden]");
    }
    expect(shown(`Export PB_SECRET_GITHUB=${GITHUB}`)).not.toContain(GITHUB);
    expect(shown("Set password=hunter2hunter2 for the test")).not.toContain("hunter2");
    expect(shown(`Call the API with Bearer ${OPENAI}`)).not.toContain(OPENAI);
  });

  it("cuts paths to their last part, so no home folder or user name shows", () => {
    expect(shown("Read /home/harout/.ssh/config")).toBe("Running: Read config");
    expect(shown("Build ~/Claude/AI/_wt/hbots-slot-1/apps/hbots-mobile")).toBe(
      "Running: Build hbots-mobile",
    );
    expect(shown("Check ./scripts/personal/perf/README.md")).toBe("Running: Check README.md");
    expect(shown("Copy C:\\Users\\harout\\secrets.txt")).toBe("Running: Copy secrets.txt");
    expect(shown("Run apps/server/src/personal tests")).toBe("Running: Run personal tests");
    // One slash in ordinary words is not a path.
    expect(shown("Check CI/CD and/or deploy")).toBe("Running: Check CI/CD and/or deploy");
  });

  it("cuts links to their host, dropping any user, password, path or query", () => {
    expect(shown(`Fetch https://user:${OPENAI}@api.example.com/v1/keys?token=abc`)).toBe(
      "Running: Fetch api.example.com",
    );
    expect(shown("Open http://localhost:3773/api/personal/tasks")).toBe(
      "Running: Open localhost:3773",
    );
  });

  it("hides email addresses", () => {
    expect(shown("Mail owner@example.com the report")).toBe("Running: Mail [hidden] the report");
  });

  it("keeps one plain line: no markdown, only the first readable line", () => {
    expect(shown("**Build** the `APK`\nthen ./gradlew assembleRelease --token abc")).toBe(
      "Running: Build the APK",
    );
    expect(liveStatusText("\n\n  \nsecond line")).toBe("second line");
  });

  it("drops a description that is nothing but a secret", () => {
    expect(shown(GITHUB)).toBe("Running a command");
    expect(liveStatusText(OPENAI)).toBeNull();
    expect(liveStatusText(undefined)).toBeNull();
  });
});

describe("liveReplyLine (1.67.73 replies in one go)", () => {
  const step = { type: "command_execution", description: "build APK" } as const;
  it("reads Writing reply before anything is said or run", () => {
    expect(liveReplyLine({ text: null, toolSettledAfterText: false, step: null })).toBe(
      WRITING_REPLY_LINE,
    );
    expect(WRITING_REPLY_LINE).toBe("Writing reply…");
  });
  it("shows the in-between line, redacted and clipped, over the step it introduces", () => {
    const fake = (...parts: ReadonlyArray<string>) => parts.join("");
    const token = fake("gh", "p_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8");
    const line = liveReplyLine({
      text: `**Let me check** the logs at https://user:${token}@ci.example.com/x with ${token}.\nMore.`,
      toolSettledAfterText: false,
      step,
    });
    expect(line).toBe("Let me check the logs at ci.example.com with [hidden].");
    const long = liveReplyLine({ text: "word ".repeat(60), toolSettledAfterText: false, step });
    expect(long.length).toBeLessThanOrEqual(PERSONAL_LIVE_STATUS_MAX_CHARS);
    expect(long.endsWith("…")).toBe(true);
  });
  it("moves to the step once a tool after the text finished, else to Writing reply", () => {
    expect(liveReplyLine({ text: "Let me check.", toolSettledAfterText: true, step })).toBe(
      "Running: build APK",
    );
    expect(liveReplyLine({ text: "Let me check.", toolSettledAfterText: true, step: null })).toBe(
      WRITING_REPLY_LINE,
    );
  });
  it("puts a question or approval it waits on first", () => {
    expect(
      liveReplyLine({
        text: "One thing first.",
        toolSettledAfterText: false,
        step: { type: "approval_request" },
      }),
    ).toBe("Waiting for your approval");
  });
  it("skips a line that is only a secret or blank", () => {
    expect(liveReplyLine({ text: "   \n", toolSettledAfterText: false, step: null })).toBe(
      WRITING_REPLY_LINE,
    );
  });
});
