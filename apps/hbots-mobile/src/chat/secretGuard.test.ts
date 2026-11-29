import type { ConversationItem } from "@hbots/personal-client/conversation/conversationModel";
import { describe, expect, it } from "vite-plus/test";

import { findSecrets, removeSecrets, secretPromptTitle, secureFormTarget } from "./secretGuard";

// Made-up keys in the real formats: none of them works anywhere. Each is put together at run
// time so the source never holds a whole key-shaped string (a push's secret scanner flags those).
const fake = (...parts: ReadonlyArray<string>): string => parts.join("");
const GITHUB = fake("ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");
const OPENAI = fake("sk", "-proj-", "Q2w3E4r5T6y7U8i9O0p1A2s3D4f5G6h7");
const ANTHROPIC = fake("sk", "-ant-api03-", "Zx9Cv8Bn7Mm6Lk5Jh4Gf3Dd2Ss1Aa0Qq9Ww8Ee7-Rr6Tt5");
const STRIPE = fake("sk", "_live_", "51HaBcDeFgHiJkLmNoPqRsTuV");
const AWS = fake("AKIA", "IOSFODNN7EXAMPLE");
const SLACK = fake("xoxb", "-1234567890-0987654321-", "AbCdEfGhIjKlMnOp");
const JWT = fake(
  "eyJhbGciOiJIUzI1NiJ9",
  ".eyJzdWIiOiIxMjM0NTY3ODkwIn0",
  ".dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
);
const PRIVATE_KEY = [
  fake("-----BEGIN OPENSSH ", "PRIVATE KEY-----"),
  "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
  "QyNTUxOQAAACBvZ2llbWFrZXNhZmFrZWtleWZvcnRoZXRlc3RzaW5ob3N0cw==",
  fake("-----END OPENSSH ", "PRIVATE KEY-----"),
].join("\n");

/** The secrets found, as the text they cover. */
const found = (text: string): ReadonlyArray<string> =>
  findSecrets(text)?.spans.map((span) => text.slice(span.start, span.end)) ?? [];

describe("findSecrets: a password handed over", () => {
  it.each([
    ["my password is Hunter2!", "Hunter2!"],
    ["The password is: Xk9#mq2", "Xk9#mq2"],
    ["password: Tr0ub4dor&3", "Tr0ub4dor&3"],
    ["Password=correct-horse-9", "correct-horse-9"],
    ["the sudo password is 1qaz2wsx", "1qaz2wsx"],
    ["sudo password: 1qaz2wsx", "1qaz2wsx"],
    ["sudo password 1qaz2wsx", "1qaz2wsx"],
    ["sudo pw 1qaz2wsx please", "1qaz2wsx"],
    ["my wifi password for the box is Sunny2024", "Sunny2024"],
    ["the router passphrase is 'blue-Moon7'", "'blue-Moon7'"],
    ["pass: Xk9mq2zz", "Xk9mq2zz"],
    ["user: bob, pass: Hunt3r22", "Hunt3r22"],
    ["login admin pass=Hunt3r22", "Hunt3r22"],
    ["- pass: Hunt3r22", "Hunt3r22"],
    ["my pwd is Hunt3r22", "Hunt3r22"],
    ["pwd: S3cret!", "S3cret!"],
    ["the db pwd x9y8z7w6", "x9y8z7w6"],
    ["my pw is abc123", "abc123"],
    ["the PIN-style password is 482913", "482913"],
    ["password: P@ssword", "P@ssword"],
    ["the password is `Xk9mq2zz`, thanks", "`Xk9mq2zz`"],
    ['password = "hunter2"', '"hunter2"'],
    ["the db password is 3f9a1c27e8b04d55", "3f9a1c27e8b04d55"],
    ["Passwords: Abc123", "Abc123"],
  ])("%s", (text, secret) => {
    expect(found(text)).toEqual([secret]);
    expect(findSecrets(text)?.kind).toBe("password");
  });

  it("finds a password inside a link, and only the password", () => {
    expect(found("connect with postgres://app:pa55word@db.internal:5432/main")).toEqual([
      "pa55word",
    ]);
    expect(found("https://bob:S3cr3t!@example.com/x")).toEqual(["S3cr3t!"]);
  });

  it("finds every password in a message", () => {
    expect(found("wifi password: Sunny2024\nrouter password: Moon9star")).toEqual([
      "Sunny2024",
      "Moon9star",
    ]);
  });
});

describe("findSecrets: a key in a known format", () => {
  it.each([
    ["here is my token " + GITHUB, GITHUB],
    ["use " + OPENAI + " for it", OPENAI],
    [ANTHROPIC, ANTHROPIC],
    ["stripe key " + STRIPE, STRIPE],
    ["aws " + AWS, AWS],
    ["slack " + SLACK, SLACK],
    ["Authorization: Bearer " + JWT, JWT],
    [
      "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuv",
      "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuv",
    ],
    ["google AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q", "AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q"],
    ["gitlab glpat-a1B2c3D4e5F6g7H8i9J0k1L2", "glpat-a1B2c3D4e5F6g7H8i9J0k1L2"],
  ])("%s", (text, key) => {
    expect(found(text)).toEqual([key]);
    expect(findSecrets(text)?.kind).toBe("key");
  });

  it("finds a key even inside code, where a password phrase does not count", () => {
    const text = "```\nexport GITHUB_TOKEN=" + GITHUB + "\npassword = os.environ['PW']\n```";
    expect(found(text)).toEqual([GITHUB]);
  });

  it("takes a whole private key, and one pasted without its end line to the end", () => {
    const text = `my key:\n${PRIVATE_KEY}\nthanks`;
    expect(found(text)).toEqual([PRIVATE_KEY]);
    const cut = PRIVATE_KEY.split("\n").slice(0, 2).join("\n");
    expect(found(`key: ${cut}`)).toEqual([cut]);
  });

  it("calls a message with a key and a password a key", () => {
    expect(findSecrets(`password: Hunt3r22 and ${GITHUB}`)).toMatchObject({ kind: "key" });
    expect(found(`password: Hunt3r22 and ${GITHUB}`)).toEqual(["Hunt3r22", GITHUB]);
  });
});

describe("findSecrets: no false alarms", () => {
  it.each([
    // Talk about passwords.
    "Send me a password reset email",
    "I forgot my password. Is there a reset link?",
    "The password field is required",
    "the password is wrong",
    "password is incorrect, try again",
    "the password reset fix is 9fceb02",
    "password hash: 5f4dcc3b5aa765d61d8327deb882cf99",
    "Password manager is 1Password",
    "the password is in 1Password",
    "Your password must be at least 8 characters: use 12",
    "The password is stored as SHA256",
    "password: ********",
    "Password: N/A",
    "password: same as before",
    "password: <your password>",
    "password: {{secret:DB_PASSWORD}}",
    "password: [redacted]",
    "Password: john@example.com",
    "sudo password prompt keeps appearing",
    "what's the sudo password for?",
    "check the password reset flow on the emulator at 360x785",
    "the password: prompt is broken on build 1.67.69",
    "Password protected: yes",
    "Use the secure form for passwords from now on",
    "the sudo password works now",
    // Code.
    "password = process.env.PW",
    "password=os.getenv('PW')",
    "password: ${PASSWORD}",
    "if (password !== confirm) return",
    "if password == 'x': pass",
    "`password = getPassword(user2)`",
    "```\nconst password = 'hunter2'\nlogin(user, password)\n```",
    "```ts\npass: Hunt3r22\n```",
    "password: ./secrets/db2.txt",
    "password is read from ~/.pgpass",
    "pwd: /home/harout/projects",
    "run pwd && ls -la",
    "pwd | xargs echo",
    "the output of pwd was /tmp/x2",
    // Links.
    "https://example.com/reset?password=abc123",
    "see https://github.com/acme/password-reset/pull/42",
    "postgres://user:pass@localhost/db",
    "postgres://user:${PW}@localhost/db",
    "git@github.com:acme/app2.git",
    // Commit ids and other tokens with no phrase.
    "merged in 9fceb02, then a1b2c3d4e5f6",
    "1qaz2wsx",
    "try 1qaz2wsx3edc",
    "uuid 123e4567-e89b-12d3-a456-426614174000",
    // Weak words in ordinary sentences.
    "tests pass: 12 of 12",
    "Pass: 3/5, Fail: 2",
    "PASS: src/app2.test.ts",
    "it should pass v2.0 through",
    "the pass is valid",
    "my pass expired",
    "bypass: x1y2z3",
    "the compass: N2W",
    // Key look-alikes.
    "pip install sk-learn-pipeline-v2",
    "the risk-assessment-framework-2024 doc",
    "-----BEGIN OPENSSH PRIVATE KEY----- is how the file starts",
    "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA\n-----END PUBLIC KEY-----",
    "eyJ alone is not a token",
    "AKIA is the prefix of an access key id",
    "",
    "   ",
  ])("%j", (text) => {
    expect(findSecrets(text)).toBeNull();
  });

  it("reads only the first 20,000 characters of a huge paste", () => {
    expect(findSecrets(`${"word ".repeat(5_000)}password: Hunt3r22`)).toBeNull();
    expect(findSecrets(`password: Hunt3r22 ${"word ".repeat(5_000)}`)).not.toBeNull();
  });

  it("stays quick on long text full of near misses", () => {
    const text = "password password: pass: pwd is sk-aaaa eyJ ".repeat(400);
    expect(findSecrets(text)).toBeNull();
  });
});

describe("removeSecrets", () => {
  const removed = (text: string) => {
    const finding = findSecrets(text);
    if (finding === null) throw new Error("nothing found");
    return removeSecrets(text, finding);
  };

  it("takes the secret out and closes the gap", () => {
    expect(removed("my password is Hunter2! can you log in")).toBe("my password is can you log in");
    expect(removed("the password is Hunter22")).toBe("the password is");
    expect(removed("wifi password: Sunny2024\nrouter password: Moon9star")).toBe(
      "wifi password:\nrouter password:",
    );
    expect(removed(`token ${GITHUB} for the CI`)).toBe("token for the CI");
  });

  it("leaves no empty backticks, and keeps the rest of a link", () => {
    expect(removed("the password is `Xk9mq2zz` thanks")).toBe("the password is thanks");
    expect(removed("use postgres://app:pa55word@db/main")).toBe("use postgres://app:@db/main");
  });

  it("leaves text with nothing to remove as it was", () => {
    expect(removeSecrets("hello", { kind: "password", spans: [] })).toBe("hello");
  });
});

describe("secureFormTarget", () => {
  // Only the fields the guard reads; the rest of each item does not matter here.
  const asItems = (rows: ReadonlyArray<object>) => rows as ReadonlyArray<ConversationItem>;
  const items = asItems([
    { kind: "message", id: "m1" },
    { kind: "secret", id: "secret:old", card: { kind: "pending" } },
    { kind: "login", id: "login:done", request: { status: "filled" } },
    { kind: "login", id: "login:new", request: { status: "pending" } },
    { kind: "message", id: "m2" },
  ]);

  it("takes a password to the newest open form, and a key only to a secret form", () => {
    expect(secureFormTarget(items, "password")).toEqual({ kind: "card", itemId: "login:new" });
    expect(secureFormTarget(items, "key")).toEqual({ kind: "card", itemId: "secret:old" });
  });

  it("takes it to the settings screen when no form is open", () => {
    const answered = asItems([
      { kind: "secret", id: "secret:a", card: { kind: "answered" } },
      { kind: "login", id: "login:b", request: { status: "filling" } },
    ]);
    expect(secureFormTarget(answered, "key")).toEqual({ kind: "screen", screen: "apiKeys" });
    expect(secureFormTarget(answered, "password")).toEqual({ kind: "card", itemId: "login:b" });
    expect(secureFormTarget([], "password")).toEqual({ kind: "screen", screen: "passwords" });
  });

  it("names what it found in the question", () => {
    expect(secretPromptTitle("password")).toBe("This looks like a password");
    expect(secretPromptTitle("key")).toBe("This looks like a secret key");
  });
});
