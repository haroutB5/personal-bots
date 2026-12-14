import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import {
  MASK_CUT_MARGIN_CHARS,
  MASK_INPUT_MAX_CHARS,
  hideSecretLikeRuns,
  liveStatusLine,
  liveStatusText,
  maskCommandText,
  maskCommandTextCut,
  maskWithin,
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
const digest = (seed: string) => NodeCrypto.createHash("sha512").update(seed).digest();
/** 44 characters of base64 with two `/` in it: aKV2…DbR/L/8QM…czlR. */
const BASE64_SLASHED = digest("seed16").subarray(0, 33).toString("base64");
const BASE64_PLAIN = digest("seed-plain").subarray(0, 45).toString("base64");
const BASE64_URL = digest("u0").subarray(0, 36).toString("base64url");
const HEX_40 = digest("hex40").subarray(0, 20).toString("hex");
const HEX_64 = digest("hex64").subarray(0, 32).toString("hex");
const JWT = [
  fake("ey", "JhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"),
  digest("jwt-body").subarray(0, 30).toString("base64url"),
  digest("jwt-sig").subarray(0, 32).toString("base64url"),
].join(".");
const HOOK_TOKEN = digest("hook").subarray(0, 51).toString("base64url");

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
  // 1.67.73 review: a long opaque run is still hidden once paths are read as paths.
  ["base64 with slashes in it", `echo ${BASE64_SLASHED} | base64 -d`, BASE64_SLASHED],
  ["plain base64 of 60 characters", `send ${BASE64_PLAIN} upstream`, BASE64_PLAIN],
  ["a base64url token", `use ${BASE64_URL} as the key`, BASE64_URL],
  ["a 40-character hex secret", `sign with ${HEX_40} now`, HEX_40],
  ["a 64-character hex secret", `cat /run/secrets/${HEX_64}`, HEX_64],
  ["a JWT", `curl -H "X-Auth: ${JWT}" x`, JWT],
  [
    "a token as a link's last part",
    `curl https://hooks.example.com/api/webhooks/1234/${HOOK_TOKEN}`,
    HOOK_TOKEN,
  ],
  // 1.67.73 review: short password flags.
  ["mysql -p glued to the password", "mysql -u root -phunter2 app", "hunter2"],
  ["mysqldump -p glued to the password", "mysqldump -pdump99pw app > a.sql", "dump99pw"],
  ["sshpass -p", "sshpass -p sshpw42 ssh host", "sshpw42"],
  ["sshpass -p glued", "sshpass -psshpw43 ssh host", "sshpw43"],
  ["redis-cli -a", "redis-cli -h cache -a redispw7 ping", "redispw7"],
  ["docker login -p", "docker login -u bot -p dockpw5 registry.example", "dockpw5"],
  [
    "aws configure set with a space",
    "aws configure set aws_secret_access_key awsk3y9 --profile ci",
    "awsk3y9",
  ],
  ["aws configure set a session token", "aws configure set aws_session_token tok77 ", "tok77"],
  // Review of 6b1e669dc286 (P2 5): more tools that take a password on the command line.
  ["a compact JSON password", '{"password":"pwjs2"}', "pwjs2"],
  ["mongo -p", "mongo -u admin -p mongopw7 app", "mongopw7"],
  ["mongosh -p", "mongosh mongodb://db.example -u a -p mongopw8", "mongopw8"],
  ["az login -p", "az login -u me@example.com -p azpw9", "azpw9"],
  [
    "az login --service-principal -p",
    "az login --service-principal -u app -p azsp4 --tenant t",
    "azsp4",
  ],
  ["smbclient -U user%password", "smbclient //files/share -U svc%smbpw3", "smbpw3"],
  ["lftp -u user,password", "lftp -u deploy,lftppw6 sftp://files.example", "lftppw6"],
  ["htpasswd -b", "htpasswd -b .htpasswd alice htpw5", "htpw5"],
  ["htpasswd -cb", "htpasswd -cb /etc/nginx/.htpasswd bob htpw6", "htpw6"],
  ["htpasswd -nb (no file)", "htpasswd -nb carol htpw7", "htpw7"],
  [
    "npm config set _authToken with a space",
    "npm config set //registry.npmjs.org/:_authToken npmtk8",
    "npmtk8",
  ],
  ["an .npmrc _authToken=", "echo //npm.example/:_authToken=npmtk9 >> .npmrc", "npmtk9"],
  ["-H x-auth", 'curl -H "x-auth: xauth4" https://api.example', "xauth4"],
  ["-H x-auth with a scheme", 'curl -H "X-Auth: Token xauth5" https://api.example', "xauth5"],
  ["-H x-api-key", "curl -H 'x-api-key: xkey6' https://api.example", "xkey6"],
  // Review of 5d5189a49a8a (item 5): header names read part by part.
  ["-H api-key", 'curl -H "Api-Key: apik7" https://api.example', "apik7"],
  ["-H x-auth-token", 'curl -H "X-Auth-Token: xat8" https://api.example', "xat8"],
  ["-H x-goog-api-key", "curl -H 'X-Goog-Api-Key: goog9' https://api.example", "goog9"],
  ["-H x-amz-security-token", 'curl -H "x-amz-security-token: amz10" x', "amz10"],
  ["-H x-hub-signature-256", 'curl -H "X-Hub-Signature-256: sha256=hub11" x', "hub11"],
  ["-H proxy-authorization", 'curl -H "Proxy-Authorization: Basic pxy12" x', "pxy12"],
  ["-H cookie", 'curl -H "Cookie: sid=ck13; theme=dark" https://x.example', "ck13"],
  // The Authorization rule takes one word; the header rule runs first and takes them all.
  [
    "-H authorization, a value with spaces",
    'curl -H "Authorization: Bearer one two3 three4" https://x.example',
    "two3",
  ],
  ["an .npmrc _auth=", "echo //npm.example/:_auth=npmau14 >> .npmrc", "npmau14"],
  ["npm_config__auth=", "npm_config__auth=npmau15 npm publish", "npmau15"],
  ["a line-start _auth=", "_auth=npmau16", "npmau16"],
  ["ssh-keygen -N", "ssh-keygen -t ed25519 -N sshkpw1 -f ~/.ssh/ci", "sshkpw1"],
  ["ssh-keygen -P (old passphrase)", "ssh-keygen -p -P oldkpw2 -N newkpw3 -f k", "oldkpw2"],
  ["ssh-keygen -N, the new one", "ssh-keygen -p -P oldkpw2 -N newkpw3 -f k", "newkpw3"],
  ["openssl -k", "openssl enc -aes-256-cbc -k oslpw4 -in a -out b", "oslpw4"],
  ["openssl -pass pass:", "openssl enc -d -aes-256-cbc -pass pass:oslpw5 -in b", "oslpw5"],
  ["openssl -passin pass:", "openssl pkcs12 -in c.p12 -passin pass:oslpw6 -nodes", "oslpw6"],
  ["openssl -passout pass:", "openssl pkcs12 -export -passout pass:oslpw7 -out c.p12", "oslpw7"],
  // Review of 96f7c6884cd0 (item 4): every header flag form, either quote inside the other.
  ["--header= with spaces", 'curl --header="Authorization: Bearer hdra1 hdrb2" x', "hdrb2"],
  ["-H glued", 'curl -H"Authorization: Bearer hdrc3 hdrd4" x', "hdrd4"],
  ["-H, an apostrophe inside", `curl -H "Authorization: Bearer hd'e5 hdrf6 g" x`, "hdrf6"],
  ["-H, double quotes inside", `curl -H 'Cookie: session="ckq57"' x`, "ckq57"],
  ["--header, a quote inside", `curl --header 'X-Api-Key: a"b ckey68' x`, "ckey68"],
  ["--header=, single quotes", "curl --header='Proxy-Authorization: Basic pxa79 b' x", "pxa79"],
  ["-H, an escaped quote inside", 'curl -H "Authorization: Bearer a\\"b hesc8" x', "hesc8"],
  // Review of 96f7c6884cd0 (item 5): any _auth or _authToken assignment.
  ["a property _authToken", 'npmrc._authToken = "abc123XYZsecret"', "abc123XYZsecret"],
  ["a property _auth, quoted", 'settings._auth="dXNlcjpwYXNz"', "dXNlcjpwYXNz"],
  ["a property _auth in code", "config._auth = cfgau17", "cfgau17"],
  // Review of 96f7c6884cd0 (item 7): an escaped quote and a shell's ANSI-C quotes.
  ["an escaped quote in a value", 'PASSWORD="ab\\"cd efgh"', "cd efgh"],
  ["ANSI-C quotes", "PASSWORD=$'s3cret pass'", "s3cret pass"],
  ["ANSI-C quotes with an escaped quote", "export API_TOKEN=$'ab\\'c ansi9'", "ansi9"],
];

/**
 * Paths, diffs and links that must read word for word on every surface (the work row, an
 * approval card, task detail): the owner has to see what a command touches before allowing it.
 */
const READABLE: ReadonlyArray<readonly [name: string, text: string]> = [
  ["a long repo path", "cd /home/harout/Claude/AI/_wt/hbots-slot-1/apps/hbots-mobile && ls"],
  [
    "a path with no leading slash",
    "ls packages/personal-client/src/conversation/toolApprovalCards",
  ],
  [
    "a git diff with paths",
    "git diff 221fd6f619..HEAD -- packages/contracts/src/personalProgressNote.ts apps/server/src/personal/secretRedaction.test.ts",
  ],
  [
    "a link's path",
    "curl https://api.example.com/api/v1/users/12345/profile/settings/notifications",
  ],
  [
    "a home path with a release id",
    "cat ~/.personal-bots/releases/e38e353c7a0e/gate-evidence.json",
  ],
  [
    "a path with a task id",
    "ls /home/harout/.personal-bots/tasks/da9e55d5-b7e8-4973-a241-cb9b8ffb2b24/",
  ],
  ["camelCase and capitals", "open src/main/java/com/Example/XMLHttpRequestHandler/README_FIRST"],
  ["node_modules and tests", "vp test run node_modules/@scope/pkg/__tests__/redaction_table/cases"],
  [
    "an Android ABI folder",
    "adb install apps/hbots-mobile/android/app/build/outputs/apk/arm64-v8a",
  ],
  ["mysql with a prompt", "mysql -u root -p app_db"],
  ["ssh on a port", "ssh -p 2222 host"],
  ["docker run with a port", "docker run -p8080:80 nginx"],
  ["ssh-keygen with no passphrase", "ssh-keygen -t ed25519 -N '' -f ~/.ssh/ci"],
  ["htpasswd that prompts", "htpasswd -c /etc/nginx/.htpasswd alice"],
  ["mongosh with no password", "mongosh mongodb://db.example/app --quiet"],
  ["openssl with a key file", "openssl x509 -in cert.pem -noout -subject"],
  ["lftp without a user", "lftp sftp://files.example"],
  // Review of 5d5189a49a8a (item 5): only a credential header's value is hidden.
  ["a keyboard header", 'curl -H "x-keyboard-layout: us" https://api.example'],
  ["a request id header", "curl -H 'X-Request-Id: 42' -H 'Accept: application/json' x"],
  ["a cache key header with key inside a word", 'curl -H "X-Monkey-Business: yes" x'],
  // Review of 96f7c6884cd0 (item 4): a credential word that is not the name's last part.
  ["a pass-through header", 'curl -H "X-Pass-Through: yes" x'],
  ["a key id header", "curl --header='X-Key-Id: 42' x"],
  ["a forwarded-pass header", "curl -H 'X-Forwarded-Pass: 1' x"],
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

  it.each(READABLE)("keeps %s readable", (_name, text) => {
    expect(maskCommandText(text)).toBe(text);
    expect(hideSecretLikeRuns(text)).toBe(text);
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
    expect(maskCommandText("mysql -u root -phunter2 app")).toBe("mysql -u root -p[hidden] app");
    expect(maskCommandText("redis-cli -h cache -a redispw7 ping")).toBe(
      "redis-cli -h cache -a [hidden] ping",
    );
    expect(maskCommandText("aws configure set aws_secret_access_key awsk3y9")).toBe(
      "aws configure set aws_secret_access_key [hidden]",
    );
    expect(maskCommandText(`cat /run/secrets/${HEX_64}`)).toBe("cat [hidden]");
  });

  // 1.67.73 review: three of the new patterns rescanned a long run from each of its parts,
  // so 20 KB of "a.a.a." took 600 ms and 64 KB took seconds, on the phone's JS thread.
  it.each(["a.", "a_", "a-", "x-y.", "token_", "h0.", "?key", "ab/", "a/B", "mysql ", "mysql -p"])(
    "masks a 64 KB run of %j in one pass",
    (unit) => {
      const text = unit.repeat(Math.ceil((64 * 1024) / unit.length));
      const started = performance.now();
      maskCommandText(text);
      hideSecretLikeRuns(text);
      expect(performance.now() - started).toBeLessThan(500);
    },
  );

  // Review of 6b1e669dc286 (P2 5): a masked JSON body stays JSON.
  it.each([
    ['{"password":"pw"}', { password: "[hidden]" }],
    ['{"password": "pw-json-1", "user": "ana"}', { password: "[hidden]", user: "ana" }],
    ['{"token":"abc","db":{"api_key":"k9"}}', { token: "[hidden]", db: { api_key: "[hidden]" } }],
    ['{"client_secret":"","n":1}', { client_secret: "[hidden]", n: 1 }],
  ])("keeps %s valid JSON", (text, parsed) => {
    const out = maskCommandText(text);
    expect(JSON.parse(out)).toEqual(parsed);
    expect(hideSecretLikeRuns(text)).toBe(out);
  });

  // Review of 6b1e669dc286 (P2 3): the curl -u rule rescanned an unclosed quote from each `:`,
  // so 60 KB of `curl -u "a:a:…` took a second on the phone's JS thread.
  it("masks 60 KB of an unclosed curl -u quote full of colons in under 20 ms", () => {
    const text = `curl -u "${"a:".repeat(30_000)}`;
    expect(text.length).toBeGreaterThanOrEqual(60_000);
    maskCommandText(text.slice(0, 1_000)); // warm the patterns
    // Best of three: the quadratic scan took a second every time; a loaded gate machine can
    // stretch one 3 ms pass past the budget (48 ms in the 1.68.0 gate, 4 server lanes).
    for (const max of [undefined, Number.POSITIVE_INFINITY]) {
      const timings = [0, 1, 2].map(() => {
        const started = performance.now();
        maskCommandText(text, { max });
        return performance.now() - started;
      });
      expect(Math.min(...timings), `max ${String(max)}`).toBeLessThan(20);
    }
  });

  it.each([
    '-H "x-auth: ',
    "-H 'x-api-key:",
    '"password":',
    "'token': '",
    "htpasswd -b ",
    "openssl -k ",
    "ssh-keygen -N ",
    "smbclient -U a%",
    "lftp -u a,",
    "npm config set //r/:_authToken ",
    "_auth=",
    "-pass pass:",
    "mongosh -p ",
  ])("masks a 64 KB run of the new pattern %j in one pass", (unit) => {
    const text = unit.repeat(Math.ceil((64 * 1024) / unit.length));
    const started = performance.now();
    maskCommandText(text, { max: Number.POSITIVE_INFINITY });
    hideSecretLikeRuns(text, { max: Number.POSITIVE_INFINITY });
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("cuts a huge text after masking it, dropping the word the cut lands in", () => {
    const secret = `GH${"x".repeat(30)}`;
    const text = `${"word ".repeat(10)}${secret}`;
    const cut = maskWithin(text, 60, maskCommandText);
    expect(cut).toBe(`${"word ".repeat(10).trimEnd()}…`);
    expect(cut).not.toContain("GH");
    expect(maskWithin("short", 60, maskCommandText)).toBe("short");
    expect(maskCommandText("a".repeat(MASK_INPUT_MAX_CHARS + 10)).length).toBeLessThanOrEqual(
      MASK_INPUT_MAX_CHARS,
    );
  });

  // Without the open-quote check the margin alone would show a quoted secret longer than it.
  it("masks past the cut, and cuts back to before a quote still open where reading stops", () => {
    const pad = "word ".repeat(10);
    const seen = maskWithin(`${pad}PASSWORD="two words" ok then more`, 70, maskCommandText);
    expect(seen).toBe(`${pad}[hidden] ok then…`);
    const long = `"${"plum ".repeat(MASK_CUT_MARGIN_CHARS)}"`;
    // 1.67.74: the closed quote's hidden run shows as its marker, never its words.
    expect(maskWithin(`${pad}PASSWORD=${long}`, 60, maskCommandText)).toBe(`${pad}[hidden]…`);
    expect(maskWithin(`${pad}echo ${long}`, 70, maskCommandText)).toBe(`${pad}echo "plum plum…`);
  });

  // A list of fields masked one by one keeps every field whole (a limit is never an index).
  it("masks a list field by field", () => {
    const fields = ["git diff -- packages/a/src/b.ts", "DB_PASSWORD=pw1 run", "ls"];
    expect(fields.map((field) => maskCommandText(field))).toEqual([
      "git diff -- packages/a/src/b.ts",
      "[hidden] run",
      "ls",
    ]);
  });

  // Review of 96f7c6884cd0 (item 7): a quoted value may span lines. A command (the work row,
  // an approval card, task detail) hides all of it; a note or a live line, which reads one
  // line, hides from the line whose quote stays open (see Known for the lines after it).
  it("hides a quoted value that spans lines", () => {
    const text = 'export API_KEY="mlfirst1\nmlsecond2" && deploy';
    expect(maskCommandText(text)).toBe("export [hidden] && deploy");
    expect(hideSecretLikeRuns(text)).toBe("export [hidden] && deploy");
    expect(maskCommandText("PASSWORD='mla\nmlb3'")).toBe("[hidden]");
    expect(progressNoteFromToolTitle(text) ?? "").not.toContain("mlfirst1");
    expect(liveStatusText(text) ?? "").not.toContain("mlfirst1");
    expect(progressNoteFromToolTitle("echo \"it's one line") ?? "").toBe("echo \"it's one line");
  });

  // 1.67.73 follow-ups (1.67.74).
  it("shows the start of a quoted value too long to read as its hidden marker, not only …", () => {
    const prose = "plum and pear in the long message ".repeat(750);
    expect(prose.length).toBeGreaterThan(MASK_INPUT_MAX_CHARS);
    const text = `MSG="${prose}" ./run`;
    expect(maskCommandText(text)).toBe("[hidden]…");
    expect(maskCommandTextCut(text)).toEqual({ text: "[hidden]…", cutChars: text.length });
    const flagged = `deploy --token "${prose}" now`;
    expect(maskCommandText(flagged)).toBe("deploy --token [hidden]…");
    expect(maskCommandText(flagged)).not.toContain("plum");
  });

  it("reads an apostrophe between letters as part of a single-quoted value", () => {
    expect(maskCommandText(`DATA='{"note": "it's fine"}' ./post`)).toBe("[hidden] ./post");
    expect(maskCommandText(`API_TOKEN='don't-${GITHUB}' run`)).toBe("[hidden] run");
    // Still a shell's single quotes: an apostrophe after a value ends it, as before.
    expect(maskCommandText("FOO='a' echo 'b'")).toBe("[hidden] echo 'b'");
    expect(maskCommandText("{'token': 'abc', 'user': 'ana'}")).toBe(
      "{'token': '[hidden]', 'user': 'ana'}",
    );
    expect(maskCommandText("PASSWORD='it'sXsecret'")).toBe("[hidden]");
    expect(maskCommandText("echo 'a' 'b'")).toBe("echo 'a' 'b'");
    expect(maskCommandText("git commit -m 'don't stop'")).toBe("git commit -m 'don't stop'");
  });

  // Review of 32a41959ab68: 'a'b is a shell joining two words, and reading on from there took
  // the next value's opening quote as the closing one, so that value showed.
  it("does not read a joined 'a'b on into the next value", () => {
    expect(maskCommandText("API_TOKEN='a'b && GH_TOKEN='s3cr3t value'")).toBe(
      "[hidden]b && [hidden]",
    );
    expect(maskCommandText("FOO='a'b BAR='Zq secretKx' baz")).toBe("[hidden]b [hidden] baz");
    expect(maskCommandText("{'token': 'a'b, 'secret': 'Zq secretKx'}")).not.toContain("Zq");
    // A double-quoted value the longer reading would cut in two.
    expect(maskCommandText(`A_TOKEN='a'b PASSWORD="Zq x' Kx"`)).not.toContain("Kx");
    // A value an earlier rule hid with the longer reading, which 1.67.73's quote reached past.
    expect(maskCommandText("PASSWORD='a/ZqsecretKx/a{ && \n--token 'Zq603a9dsKx'axt'}")).toBe(
      "[hidden]}",
    );
    expect(maskCommandText("TITLE='Rock'n'Roll' DB_PASS='Zq secret Kx'")).toBe("[hidden] [hidden]");
  });

  it("hides a password piped to sudo -S", () => {
    expect(maskCommandText("echo hunter2 | sudo -S apt update")).toBe(
      "echo [hidden] | sudo -S apt update",
    );
    expect(maskCommandText("printf '%s\\n' 'pw two' | sudo -kS reboot")).toBe(
      "printf [hidden] | sudo -kS reboot",
    );
    expect(maskCommandText('echo -n "$PW" | sudo --stdin true')).toBe(
      "echo -n [hidden] | sudo --stdin true",
    );
    // Echo into sudo without -S is plain text.
    expect(maskCommandText("echo yes | sudo tee /etc/x")).toBe("echo yes | sudo tee /etc/x");
    expect(maskCommandText("yes | sudo apt install x")).toBe("yes | sudo apt install x");
    // Review of 32a41959ab68: sudo by its path or through env, yes, and a here-string.
    expect(maskCommandText("echo hunter2 | /usr/bin/sudo -S true")).toBe(
      "echo [hidden] | /usr/bin/sudo -S true",
    );
    expect(maskCommandText("echo hunter2 | env sudo -S true")).toBe(
      "echo [hidden] | env sudo -S true",
    );
    expect(maskCommandText("yes hunter2 | sudo -S true")).toBe("yes [hidden] | sudo -S true");
    expect(maskCommandText("sudo -S apt update <<< hunter2")).toBe(
      "sudo -S apt update <<< [hidden]",
    );
    expect(maskCommandText("sudo -S apt update <<< 'hun ter2' && ls")).toBe(
      "sudo -S apt update <<< [hidden] && ls",
    );
    expect(maskCommandText("sudo apt update <<< yes")).toBe("sudo apt update <<< yes");
    const started = performance.now();
    maskCommandText("echo ".repeat(13_000), { max: Number.POSITIVE_INFINITY });
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("is idempotent", () => {
    for (const [, text] of LEAKS) {
      const once = maskCommandText(text);
      expect(maskCommandText(once)).toBe(once);
    }
  });
});
