/**
 * Spots a password or a key in a message before it is sent, so the composer can
 * offer the secure form instead. Runs on the phone only and never logs or sends
 * what it found: it returns where each secret sits so the composer can remove it.
 */

import type { ConversationItem } from "@hbots/personal-client/conversation/conversationModel";

export type SecretKind = "password" | "key";

export interface SecretSpan {
  readonly start: number;
  readonly end: number;
}

export interface SecretFinding {
  /** "key" when any key format matched, else "password". */
  readonly kind: SecretKind;
  /** Where each secret sits in the text, in order and never overlapping. */
  readonly spans: ReadonlyArray<SecretSpan>;
}

/** Longer messages are cut for the check: a pasted log is not worth a slow send. */
const MAX_CHECKED = 20_000;

/**
 * Key formats, found anywhere, code included. Each must also look random (see
 * {@link randomEnough}), so "sk-learn-pipeline-v2" in a sentence is no key.
 */
const KEY_FORMATS: ReadonlyArray<RegExp> = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\b(?:sk|rk|pk)[-_](?:(?:live|test|proj|ant|admin|svcacct)[-_])?(?:api\d+[-_])?[A-Za-z0-9_-]{16,}/g,
  /\bxox[abprse]-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\bya29\.[A-Za-z0-9_-]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
];

const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const PRIVATE_KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;

/** `scheme://user:password@host`: the password part. */
const LINK_LOGIN = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@]{1,64}:([^\s/@]{1,128})@[^\s/]/gi;

const FENCED_CODE = /```[\s\S]*?(?:```|$)/g;
const INLINE_CODE = /`([^`\n]+)`/g;
const LINK = /\b[a-z][a-z0-9+.-]{1,20}:\/\/\S+|\bwww\.\S+/gi;

/**
 * "password: x", "the sudo password is x", "my wifi password for the box is x".
 * Group 1 is the words between the word and the "is", group 2 the token.
 */
const STRONG_PHRASE =
  /\b(?:password|passwd|passcode|passphrase)s?\b((?:[ \t]+[^\s:=]+){0,4}?)[ \t]*(?::|=|\bis\b:?)[ \t]*(\S+)/gi;
/** "sudo password hunter2", with no colon or "is". */
const SUDO_BARE = /\bsudo[ \t]+(?:password|passwd|pass|pwd|pw)[ \t]+(\S+)/gi;

/**
 * "pass" and "pwd" are weak words ("tests pass: 12", "run pwd"), so they count
 * only at the start of a line or a clause, or after a word that names a login.
 */
const WEAK_LEAD =
  "(?:(?:^|[,;(])[ \\t]*(?:[-*•>][ \\t]*)?|\\b(?:my|the|your|our|wifi|wi-fi|sudo|root|admin|user|login|account|db|database|server|ssh|vpn|router|email|mail)[ \\t]+)";
/** "pass: x", "pwd = x", "my pw is x". */
const WEAK_PHRASE = new RegExp(
  `${WEAK_LEAD}(?:pass|pwd|pw)[ \\t]*(?::|=|\\bis\\b:?)[ \\t]*(\\S+)`,
  "gim",
);
/** "my pwd x1y2z3": "pass" never counts without a colon, "pwd" and "pw" may. */
const WEAK_BARE = new RegExp(`${WEAK_LEAD}(?:pwd|pw)[ \\t]+(\\S+)`, "gim");

/** "password reset is 9fceb02": the word names a thing, it does not hand one over. */
const COMPOUND_NOUNS = new Set([
  "reset",
  "resets",
  "manager",
  "managers",
  "field",
  "fields",
  "policy",
  "policies",
  "hash",
  "hashes",
  "hashing",
  "length",
  "rule",
  "rules",
  "strength",
  "requirement",
  "requirements",
  "prompt",
  "prompts",
  "error",
  "errors",
  "bug",
  "bugs",
  "fix",
  "fixes",
  "change",
  "changes",
  "form",
  "input",
  "screen",
  "page",
  "check",
  "checks",
  "validation",
  "validator",
  "expiry",
  "flow",
  "test",
  "tests",
  "generator",
  "update",
  "issue",
  "issues",
  "recovery",
  "storage",
  "version",
  "format",
  "column",
  "type",
  "protected",
  "less",
  "free",
  "commit",
  "commits",
  "branch",
  "pr",
  "ticket",
]);

/** Words that often follow "password:" in a form, a doc or a commit and are no password. */
const NOT_A_PASSWORD = new Set([
  "none",
  "null",
  "undefined",
  "required",
  "optional",
  "hidden",
  "redacted",
  "unchanged",
  "empty",
  "unknown",
  "correct",
  "incorrect",
  "invalid",
  "sha1",
  "sha256",
  "sha512",
  "md5",
  "bcrypt",
  "argon2",
  "argon2id",
  "pbkdf2",
  "scrypt",
  "aes128",
  "aes256",
  "base64",
  "utf8",
  "utf-8",
  "2fa",
  "mfa",
  "totp",
  "oauth",
  "oauth2",
  "http2",
]);

const TRAILING = /[.,;:!?)\]}"'`”’»]+$/;
const LEADING = /^["'`“‘«([{]+/;

/** Whether the token after a phrase reads as a password, not a word, a path or code. */
function passwordLike(raw: string, strong: boolean): boolean {
  if (/^[<{[(].*[>}\])]$/.test(raw)) return false;
  const token = raw.replace(LEADING, "").replace(TRAILING, "");
  if (token.length < 4 || token.length > 128) return false;
  if (NOT_A_PASSWORD.has(token.toLowerCase())) return false;
  // A variable, a template, a link, a shell redirect or pipe.
  if (/^[$%]/.test(token) || token.includes("://") || /[<>|]/.test(token)) return false;
  // A path: "/etc/x", "~/x", "./x", "src/app2.ts", "C:\x".
  if (/^[~.]?\//.test(token) || /^[A-Za-z]:\\/.test(token)) return false;
  if (/[/\\]/.test(token) && (!strong || /\.[A-Za-z0-9]{1,5}$/.test(token))) return false;
  // An expression: a dotted name, or a name followed by a call or an index.
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(token)) return false;
  if (/^[A-Za-z_$][\w$.]*[([]/.test(token)) return false;
  // A version number or an email address.
  if (/^v?\d+(?:\.\d+)+[a-z0-9.-]*$/i.test(token)) return false;
  if (/^[^@\s]+@[^@\s]+\.[A-Za-z]{2,}$/.test(token)) return false;
  const letters = /[A-Za-z]/.test(token);
  const digits = /\d/.test(token);
  if (!letters) return strong && /^\d{4,}$/.test(token);
  if (digits) return true;
  // Letters and symbols only: "p@ssword" is one, "self-explanatory" is not.
  return strong && /[!@#$%^&*+=?~_]/.test(token);
}

/** A key's random part: mixed-case letters and digits, or a long unbroken run. */
function randomEnough(token: string): boolean {
  if (!/\d/.test(token) || !/[A-Za-z]/.test(token)) return false;
  if (!/^(?:sk|rk|pk)[-_]/.test(token)) return true;
  return (/[a-z]/.test(token) && /[A-Z]/.test(token)) || /[A-Za-z0-9]{20,}/.test(token);
}

/** Same length, so offsets still point into the original text; never letters or digits. */
const blank = (found: string) => found.replace(/[^\n]/g, "#");

/**
 * The text with code and links blanked out. A one-word inline code span keeps
 * its word, since "the password is `Xk9mq2`" is how people share one.
 */
function proseOf(text: string): string {
  return text
    .replace(FENCED_CODE, blank)
    .replace(INLINE_CODE, (found, inner: string) =>
      /\s/.test(inner) ? blank(found) : ` ${inner} `,
    )
    .replace(LINK, blank);
}

function keySpans(text: string): Array<SecretSpan> {
  const spans: Array<SecretSpan> = [];
  for (const pattern of KEY_FORMATS) {
    for (const match of text.matchAll(pattern)) {
      if (!randomEnough(match[0])) continue;
      spans.push({ start: match.index, end: match.index + match[0].length });
    }
  }
  for (const begin of text.matchAll(PRIVATE_KEY_BEGIN)) {
    const after = begin.index + begin[0].length;
    PRIVATE_KEY_END.lastIndex = after;
    const end = PRIVATE_KEY_END.exec(text);
    const stop = end === null ? text.length : end.index + end[0].length;
    // A header named in a sentence is no key: the key is the base64 under it.
    const body = text.slice(after, end === null ? text.length : end.index).replace(/\s/g, "");
    if (!/[A-Za-z0-9+/=]{40,}/.test(body)) continue;
    spans.push({ start: begin.index, end: stop });
  }
  return spans;
}

function linkPasswordSpans(text: string): Array<SecretSpan> {
  const spans: Array<SecretSpan> = [];
  for (const match of text.matchAll(LINK_LOGIN)) {
    const password = match[1] ?? "";
    if (!passwordLike(password, true)) continue;
    const at = match.index + match[0].lastIndexOf(`:${password}@`) + 1;
    spans.push({ start: at, end: at + password.length });
  }
  return spans;
}

/** The token's place in the text, taking in backticks around it so none are left empty. */
function tokenSpan(text: string, end: number, token: string): SecretSpan {
  const start = end - token.length;
  return text[start - 1] === "`" && text[end] === "`"
    ? { start: start - 1, end: end + 1 }
    : { start, end };
}

function phraseSpans(text: string): Array<SecretSpan> {
  const prose = proseOf(text);
  const spans: Array<SecretSpan> = [];
  const take = (match: RegExpExecArray, token: string, strong: boolean) => {
    if (!passwordLike(token, strong)) return;
    spans.push(tokenSpan(text, match.index + match[0].length, token));
  };
  for (const match of prose.matchAll(STRONG_PHRASE)) {
    const firstWord =
      (match[1] ?? "")
        .trim()
        .split(/[ \t]+/)[0]
        ?.toLowerCase() ?? "";
    if (COMPOUND_NOUNS.has(firstWord)) continue;
    take(match, match[2] ?? "", true);
  }
  for (const match of prose.matchAll(SUDO_BARE)) take(match, match[1] ?? "", true);
  for (const match of prose.matchAll(WEAK_PHRASE)) take(match, match[1] ?? "", false);
  for (const match of prose.matchAll(WEAK_BARE)) take(match, match[1] ?? "", false);
  return spans;
}

/** Sorted, with overlapping spans joined. */
function merged(spans: ReadonlyArray<SecretSpan>): ReadonlyArray<SecretSpan> {
  const sorted = spans
    .filter((span) => span.end > span.start)
    .toSorted((left, right) => left.start - right.start || right.end - left.end);
  const out: Array<SecretSpan> = [];
  for (const span of sorted) {
    const last = out.at(-1);
    if (last !== undefined && span.start <= last.end) {
      out[out.length - 1] = { start: last.start, end: Math.max(last.end, span.end) };
    } else {
      out.push(span);
    }
  }
  return out;
}

/** The passwords and keys in a message about to be sent, or null when there are none. */
export function findSecrets(text: string): SecretFinding | null {
  if (text.trim().length === 0) return null;
  const checked = text.length > MAX_CHECKED ? text.slice(0, MAX_CHECKED) : text;
  const keys = keySpans(checked);
  const spans = merged([...keys, ...linkPasswordSpans(checked), ...phraseSpans(checked)]);
  if (spans.length === 0) return null;
  return { kind: keys.length > 0 ? "key" : "password", spans };
}

/** The message with every found secret taken out, and the gap each one leaves closed up. */
export function removeSecrets(text: string, finding: SecretFinding): string {
  let out = "";
  let at = 0;
  for (const span of finding.spans) {
    let before = text.slice(at, span.start);
    const next = text[span.end] ?? "";
    // "is hunter2 now" leaves "is now"; "is hunter2" at a line's end leaves "is".
    if (next === " " || next === "\t") before = before.replace(/[ \t]$/, "");
    else if (next === "" || next === "\n") before = before.replace(/[ \t]+$/, "");
    out += before;
    at = span.end;
  }
  return out + text.slice(at);
}

/** Where "Use secure form" takes a secret: a form the bot already asked with, or a settings screen. */
export type SecureScreen = "passwords" | "apiKeys";

export type SecureFormTarget =
  | { readonly kind: "card"; readonly itemId: string }
  | { readonly kind: "screen"; readonly screen: SecureScreen };

/**
 * The newest form in this chat still waiting for a secret: a key goes only to a
 * secret form, a password to a secret or a login form. With none open, the
 * Passwords or API keys screen.
 */
export function secureFormTarget(
  items: ReadonlyArray<ConversationItem>,
  kind: SecretKind,
): SecureFormTarget {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind === "secret" && item.card.kind === "pending") {
      return { kind: "card", itemId: item.id };
    }
    if (
      kind === "password" &&
      item?.kind === "login" &&
      (item.request.status === "pending" || item.request.status === "filling")
    ) {
      return { kind: "card", itemId: item.id };
    }
  }
  return { kind: "screen", screen: kind === "key" ? "apiKeys" : "passwords" };
}

/** The question's title, by what was found. */
export function secretPromptTitle(kind: SecretKind): string {
  return kind === "key" ? "This looks like a secret key" : "This looks like a password";
}

export const SECRET_PROMPT_MESSAGE = "Send it securely instead?";
