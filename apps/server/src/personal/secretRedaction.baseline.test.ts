/**
 * The masker against 1.67.73's, case by case: no secret 1.67.73 hid may show. The review of
 * 32a41959ab68 found 2,074 such cases in 300,000 (API_TOKEN='a'b && GH_TOKEN='s3cr3t value'
 * showed the second value); this is its fuzz and a wider one, small enough for the gates and
 * seeded so a failure runs again the same way. It lives here, not in packages/contracts,
 * because server-tests is the gate that runs masker tests.
 */
import { maskCommandText, maskCommandTextCut } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import * as Baseline from "./secretRedaction.baseline.ts";

/** mulberry32: a seed gives the same cases on every machine. */
function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d_2b_79_f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Whether `masked` shows any six characters of `secret` in a row. */
function shows(masked: string, secret: string): boolean {
  for (let at = 0; at + 6 <= secret.length; at += 1) {
    if (masked.includes(secret.slice(at, at + 6))) return true;
  }
  return false;
}

interface Case {
  readonly text: string;
  readonly secrets: ReadonlyArray<string>;
}

/** The review's sweep: one value, quoted or not, with apostrophes and separators around it. */
function reviewCase(random: () => number): Case {
  const pick = <T>(list: ReadonlyArray<T>) => list[Math.floor(random() * list.length)]!;
  const secret = `Zq${Math.floor(random() * 1e9).toString(36)}Kx`;
  const pieces = ["it", "'", "s", " ", "a", '"', "b", "don", "t", "'", "'", "x", "\\", "$", "9"];
  const more = ["é", "\n", ";", "|", "&", "=", ":", "{", "}", ","];
  const filler = () => {
    let out = "";
    const count = Math.floor(random() * 6);
    for (let index = 0; index < count; index += 1) out += pick([...pieces, ...more]);
    return out;
  };
  const keys = [
    "PASSWORD=",
    "API_TOKEN=",
    "--password ",
    "--token=",
    '{"password": ',
    "{'token': ",
    "secret: ",
    "FOO=",
    "my_var=",
    "-p",
    "mysql -u r -p",
    "Authorization: Bearer ",
  ];
  const before = [
    "",
    "export ",
    "cd /x && ",
    "echo 'a' && ",
    "FOO='prod'uction && ",
    "X='it's' ",
    "git commit -m 'don't' && ",
  ];
  const after = ["", " ./run", "' rest", '" rest', " && ls 'x'", "'}", "\n next", " | sudo -S x"];
  const quote = pick(["'", '"', "", "'", "$'"]);
  const value = `${quote}${filler()}${secret}${filler()}${quote === "$'" ? "'" : quote}`;
  return { text: `${pick(before)}${pick(keys)}${value}${pick(after)}`, secrets: [secret] };
}

/** Up to three values in one command, joined the ways a shell joins them ('a'b, &&, |). */
function joinedCase(random: () => number): Case {
  const pick = <T>(list: ReadonlyArray<T>) => list[Math.floor(random() * list.length)]!;
  const bits = [
    "it",
    "'",
    "s",
    " ",
    "a",
    '"',
    "b",
    "don",
    "t",
    "x",
    "\\",
    "$",
    "9",
    "\n",
    ";",
    "|",
    "&",
    "=",
    ":",
    "{",
    "}",
    ",",
    "(",
    ")",
    "-",
    "/",
    "<",
    ">",
    "`",
    "'a'b",
    "a'b",
    "'it's'",
    `"x'y"`,
  ];
  const filler = (most: number) => {
    let out = "";
    const count = Math.floor(random() * most);
    for (let index = 0; index < count; index += 1) out += pick(bits);
    return out;
  };
  const keys = [
    "PASSWORD=",
    "API_TOKEN=",
    "GH_TOKEN=",
    "--password ",
    "--token=",
    "--token ",
    '{"password": ',
    "{'token': ",
    "secret: ",
    "FOO=",
    "my_var=",
    "mysql -u r -p",
    "sshpass -p ",
    "Authorization: Bearer ",
    "-H 'X-Api-Key: ",
    '-H "Authorization: ',
    "curl -u ",
    "https://u:",
    "?token=",
    "docker login -u x -p ",
    "export DB_PASS=",
    "openssl enc -k ",
    "ssh-keygen -N ",
    "echo ",
    "printf '%s\\n' ",
  ];
  const joins = [" && ", " ", "; ", "\n", " | ", ", ", "'b ", "'b && ", "b ", " -d ", "&"];
  const after = ["", " ./run", "' rest", '" rest', " && ls 'x'", "'}", "}", "\n next"];
  const more = [" | sudo -S x", "'b", "b'", " 'c'", "'s fine'"];
  const count = 1 + Math.floor(random() * 3);
  const secrets: string[] = [];
  let text =
    random() < 0.3
      ? pick(["cd /x && ", "echo 'a' && ", "X='it's' ", "git commit -m 'don't' && ", "FOO='a'b "])
      : "";
  for (let index = 0; index < count; index += 1) {
    const secret = `Zq${Math.floor(random() * 2 ** 40).toString(36)}Kx`;
    secrets.push(secret);
    const quote = pick(["'", '"', "", "'", "$'", "'", '"']);
    const close = random() < 0.85 ? (quote === "$'" ? "'" : quote) : "";
    text += `${pick(keys)}${quote}${filler(6)}${secret}${filler(6)}${close}`;
    if (index < count - 1) text += `${pick(joins)}${filler(3)}`;
  }
  return { text: `${text}${pick([...after, ...more])}`, secrets };
}

/** The cases where the masker shows a secret 1.67.73's hid, the first few of them. */
function regressions(
  make: (random: () => number) => Case,
  seed: number,
  count: number,
  mask: (text: string) => string,
  baseline: (text: string) => string,
) {
  const random = seeded(seed);
  const found: Array<{ text: string; masked: string; baseline: string }> = [];
  let total = 0;
  for (let index = 0; index < count; index += 1) {
    const { text, secrets } = make(random);
    const masked = mask(text);
    const before = baseline(text);
    for (const secret of secrets) {
      if (shows(masked, secret) && !shows(before, secret)) {
        total += 1;
        if (found.length < 5) found.push({ text, masked, baseline: before });
      }
    }
  }
  return { total, found };
}

describe("the masker against 1.67.73's", () => {
  it("shows no secret 1.67.73 hid in the review's sweep", () => {
    expect(
      regressions(reviewCase, 12_345, 20_000, maskCommandText, Baseline.maskCommandText),
    ).toEqual({ total: 0, found: [] });
  });

  it("shows no secret 1.67.73 hid among values joined in one command", () => {
    for (const seed of [1, 2]) {
      expect(
        regressions(joinedCase, seed, 8_000, maskCommandText, Baseline.maskCommandText),
      ).toEqual({ total: 0, found: [] });
    }
  });

  // Against 1.67.73's whole mask: a cut that lands later because more was hidden before it
  // may show words neither masker hides, and those were never hidden.
  it("shows no secret 1.67.73 hid when the command is cut", () => {
    for (const max of [40, 90]) {
      expect(
        regressions(
          joinedCase,
          max,
          3_000,
          (text) => maskCommandTextCut(text, { max }).text,
          Baseline.maskCommandText,
        ),
      ).toEqual({ total: 0, found: [] });
    }
  });
});
