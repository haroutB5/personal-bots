import { describe, expect, it } from "vite-plus/test";

import {
  hideSecretLikeRuns,
  liveStatusLine,
  liveStatusText,
  maskCommandText,
  progressNoteFromReasoning,
  progressNoteFromToolTitle,
} from "@t3tools/contracts";

// Fake credentials are built at run time, so no scanner mistakes this file for a leak.
const fake = (...parts: ReadonlyArray<string>) => parts.join("");
const GITHUB = fake("gh", "p_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8");
const BASIC_SHORT = Buffer.from(fake("qa", ":", "pw9")).toString("base64"); // 8 chars
const BASIC_MID = Buffer.from(fake("deploy", ":", "s3cr3t-pass")).toString("base64"); // 24 chars
const BEARER_SHORT = fake("x9", "y8", "z7"); // 6 chars
const BEARER_MID = fake("tok", "_", "AbC12"); // 9 chars

/**
 * Each row: what a bot's step said, and the value that must never reach the phone. Every
 * row is checked through each way text reaches the phone: the raw masker, the live status
 * line, a thinking note, a tool step's title and the transcript's work row.
 */
const LEAKS: ReadonlyArray<readonly [name: string, text: string, secret: string]> = [
  ["keyword after an underscore", "Set DB_PASSWORD=hunter2 before the run", "hunter2"],
  ["token name after an underscore", "Export GITHUB_TOKEN=abc then push", "abc then"],
  ["a full env-style key", `GH_TOKEN=${GITHUB} gh pr list`, GITHUB],
  ["any NAME=value", "DEPLOY_HOOK=zq81 and MYAPP_X=plainvalue run", "zq81"],
  ["any NAME=value, second one", "DEPLOY_HOOK=zq81 and MYAPP_X=plainvalue run", "plainvalue"],
  ["a quoted NAME=value", 'SERVICE_CRED="two words" deploy', "two words"],
  ["--password with a space", "mysql --password hunter3 -u root", "hunter3"],
  ["--token with a space", "gh auth login --token tk42z", "tk42z"],
  ["--secret with a space", "vault write --secret s3kr1t now", "s3kr1t"],
  ["--client-secret with a space", "oauth --client-secret cs99x", "cs99x"],
  ["--token= form", "cli --token=tk77q run", "tk77q"],
  [
    "Basic auth under 40 characters",
    `curl -H "Authorization: Basic ${BASIC_SHORT}" x`,
    BASIC_SHORT,
  ],
  ["Basic auth mid length, no header", `send Basic ${BASIC_MID} upstream`, BASIC_MID],
  ["Bearer under 12 characters", `curl -H "Authorization: Bearer ${BEARER_SHORT}"`, BEARER_SHORT],
  ["Bearer under 12 characters, bare", `call with Bearer ${BEARER_MID} now`, BEARER_MID],
  ["?key= in a scheme-less link", "fetch maps.example.com/api?key=k3yv4l&q=1", "k3yv4l"],
  ["&token= in a scheme-less link", "open host.example/x?a=1&access_token=at55", "at55"],
  ["a JSON password field", '{"password": "pw-json-1"}', "pw-json-1"],
  ["curl -u user:password", "curl -u admin:adm1npw https://x.example", "adm1npw"],
  ["a link with user and password", "git clone https://bot:lnkpw7@git.example.com/r", "lnkpw7"],
];

/** Ordinary words that must read the same after masking. */
const PLAIN: ReadonlyArray<string> = [
  "Build the APK",
  "Check CI/CD and/or deploy",
  "Basic setup of the app",
  "Basic Authentication docs",
  "the bearer of bad news",
  "Fix the password reset flow",
  "Read the API key docs",
  "Run vp test run --project unit",
  "Rotate the token now",
];

describe("secret redaction table (1.67.73)", () => {
  it.each(LEAKS)("hideSecretLikeRuns hides %s", (_name, text, secret) => {
    const out = hideSecretLikeRuns(text);
    expect(out).not.toContain(secret);
    expect(out).toContain("[hidden]");
  });

  it.each(LEAKS)("the live status line hides %s", (_name, text, secret) => {
    const line = liveStatusLine({ type: "command_execution", description: text }) ?? "";
    expect(line).not.toContain(secret);
    expect(liveStatusText(text) ?? "").not.toContain(secret);
  });

  it.each(LEAKS)("a progress note hides %s", (_name, text, secret) => {
    expect(progressNoteFromReasoning(text) ?? "").not.toContain(secret);
    expect(progressNoteFromToolTitle(text) ?? "").not.toContain(secret);
  });

  it.each(LEAKS)("the transcript work row hides %s", (_name, text, secret) => {
    const out = maskCommandText(text);
    expect(out).not.toContain(secret);
    expect(out).toContain("[hidden]");
  });

  it.each(PLAIN)("leaves plain words alone: %s", (text) => {
    expect(hideSecretLikeRuns(text)).toBe(text);
    expect(maskCommandText(text)).toBe(text);
  });

  it("keeps a masked command readable", () => {
    expect(maskCommandText(`GH_TOKEN=${GITHUB} gh pr list`)).toBe("[hidden] gh pr list");
    expect(maskCommandText("gh auth login --token tk42z")).toBe("gh auth login --token [hidden]");
    expect(maskCommandText("open maps.example.com/api?key=k3yv4l&q=1")).toBe(
      "open maps.example.com/api?key=[hidden]&q=1",
    );
    expect(maskCommandText("git clone https://bot:lnkpw7@git.example.com/r")).toBe(
      "git clone https://[hidden]@git.example.com/r",
    );
  });

  // 1.67.73 review: three of the new patterns rescanned a long run from each of its parts,
  // so 20 KB of "a.a.a." took 600 ms and 64 KB took seconds, on the phone's JS thread.
  it.each(["a.", "a_", "a-", "x-y.", "token_", "h0.", "?key"])(
    "masks a 64 KB run of %j in one pass",
    (unit) => {
      const text = unit.repeat(Math.ceil((64 * 1024) / unit.length));
      const started = performance.now();
      maskCommandText(text);
      hideSecretLikeRuns(text);
      expect(performance.now() - started).toBeLessThan(500);
    },
  );

  it("is idempotent", () => {
    for (const [, text] of LEAKS) {
      const once = maskCommandText(text);
      expect(maskCommandText(once)).toBe(once);
    }
  });
});
