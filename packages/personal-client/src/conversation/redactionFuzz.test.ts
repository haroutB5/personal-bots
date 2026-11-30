/**
 * The review of 96f7c6884cd0's leak sweep, small enough for the gates, seeded so a failure
 * runs again the same way; and the over-trim property: text with no secret comes out exactly
 * as a plain word-boundary cut of the raw text.
 */
import {
  liveStatusText,
  maskCommandText,
  maskCommandTextCut,
  MASK_CUT_MARGIN_CHARS,
  MASK_INPUT_MAX_CHARS,
  NOTE_LINE_READ_MAX_CHARS,
  plainLine,
  progressNoteFromToolTitle,
} from "@t3tools/contracts";
import { liveThoughtLine } from "@t3tools/client-runtime/work-log/presentation";
import { describe, expect, it } from "vite-plus/test";

import {
  commandRowLabel,
  commandStepLabel,
  thoughtRowLine,
  WORK_ROW_MAX_CHARS,
} from "./liveWork.ts";

function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) & 0x7f_ff_ff_ff;
    return state / 0x7f_ff_ff_ff;
  };
}

// No 0/O/1/l/I: a five-character piece of a secret never reads as filler.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";

interface Shape {
  readonly name: string;
  readonly text: string;
  readonly secret: string;
}

/** The credential forms of the review's sweep, with a secret of about `length` characters. */
function shapes(length: number, random: () => number): ReadonlyArray<Shape> {
  const token = (size: number) => {
    let out = "";
    for (let index = 0; index < size; index += 1) {
      out += ALPHABET[Math.floor(random() * ALPHABET.length)];
    }
    return out;
  };
  const words = (size: number) => {
    const out: string[] = [];
    let total = 0;
    while (total < size) {
      const word = token(8);
      out.push(word);
      total += word.length + 1;
    }
    return out.join(" ");
  };
  const u = token(Math.max(12, length));
  const sp = words(Math.max(12, length));
  return [
    { name: "env_unq", text: `GH_TOKEN=${u}`, secret: u },
    { name: "env_dq", text: `PASSWORD="${sp}"`, secret: sp },
    { name: "env_sq", text: `PASSWORD='${sp}'`, secret: sp },
    { name: "lower_env", text: `db_password=${u}`, secret: u },
    { name: "json", text: `{"password": "${sp}", "user": "bob"}`, secret: sp },
    { name: "json_sq", text: `{'client_secret': '${sp}'}`, secret: sp },
    { name: "curl_u", text: `curl -u admin:${u} https://example.com`, secret: u },
    { name: "curl_u_q", text: `curl -u "admin:${sp}" https://example.com`, secret: sp },
    { name: "hdr_auth", text: `curl -H "Authorization: Bearer ${sp}" https://x.io`, secret: sp },
    { name: "hdr_auth_sq", text: `curl -H 'Authorization: Bearer ${sp}' https://x.io`, secret: sp },
    { name: "hdr_cookie", text: `curl -H "Cookie: sid=${sp}" https://x.io`, secret: sp },
    { name: "hdr_xapikey", text: `curl --header "X-Api-Key: ${sp}" x.io`, secret: sp },
    { name: "hdr_eq", text: `curl --header="Authorization: Bearer ${sp}" x.io`, secret: sp },
    { name: "bearer", text: `Authorization: Bearer ${u}`, secret: u },
    { name: "bearer_bare", text: `use Bearer ${u} now`, secret: u },
    { name: "url_pw", text: `git clone https://user:${u}@github.com/a/b.git`, secret: u },
    { name: "mysql", text: `mysql -uroot -p${u} mydb`, secret: u },
    { name: "query", text: `curl https://h.io/p?api_key=${u}&x=1`, secret: u },
    { name: "flag", text: `deploy --token ${u} --env prod`, secret: u },
    { name: "flag_eq_q", text: `deploy --client-secret="${sp}" --env prod`, secret: sp },
    { name: "npm", text: `npm config set //registry.npmjs.org/:_authToken ${u}`, secret: u },
    { name: "npmrc", text: `//host/:_auth=${u}`, secret: u },
    { name: "npmrc_prop", text: `npmrc._authToken = "${u}"`, secret: u },
    { name: "sshpass", text: `sshpass -p ${u} ssh host`, secret: u },
    { name: "colon_secret", text: `api_key: ${u}`, secret: u },
    { name: "ansi_c", text: `PASSWORD=$'${sp}'`, secret: sp },
    { name: "escaped_dq", text: `PASSWORD="ab\\"${sp}"`, secret: sp },
  ];
}

const fill = (unit: string) => (size: number) =>
  unit.repeat(Math.ceil(size / unit.length) + 1).slice(0, size);

/** Text around a secret: prose, lines, a stray quote before it, and no spaces at all. */
const FILLERS: Readonly<Record<string, (size: number) => string>> = {
  prose: fill("lorem ipsum dolor sit amet "),
  lines: fill("lorem ipsum\ndolor sit amet "),
  stray: (size) => `echo "it's one ${fill("lorem ipsum dolor sit amet ")(size)}`.slice(0, size),
  nospace: (size) =>
    `${fill("lorem,ipsum,dolor;sit;amet;")(Math.max(0, size - 1))};`.slice(0, size),
};

/** Five-character pieces of the secret's words: one in the output is a leak. */
function leakedPiece(out: string, secret: string): string | null {
  for (const word of secret.split(" ")) {
    for (let index = 0; index + 5 <= word.length; index += 1) {
      const piece = word.slice(index, index + 5);
      if (out.includes(piece)) return piece;
    }
  }
  return null;
}

interface Surface {
  readonly name: string;
  /** Where this surface cuts. */
  readonly cut: number;
  readonly show: (text: string) => string;
}

const COMMAND_CUT = 1_000;

const SURFACES: ReadonlyArray<Surface> = [
  {
    name: "command",
    cut: COMMAND_CUT,
    show: (text) => maskCommandText(text, { max: COMMAND_CUT }),
  },
  {
    name: "approval card",
    cut: COMMAND_CUT,
    show: (text) => maskCommandTextCut(text, { max: COMMAND_CUT }).text,
  },
  { name: "work row", cut: WORK_ROW_MAX_CHARS, show: commandRowLabel },
  { name: "thought row", cut: WORK_ROW_MAX_CHARS, show: thoughtRowLine },
  {
    name: "progress note",
    cut: NOTE_LINE_READ_MAX_CHARS,
    show: (text) => progressNoteFromToolTitle(text, 1e9) ?? "",
  },
  {
    name: "live line",
    cut: NOTE_LINE_READ_MAX_CHARS,
    show: (text) => liveStatusText(text, 1e9) ?? "",
  },
];

/**
 * Where the text before a secret ends: so that the cut lands on every character of a short
 * secret and on every 31st of a long one (from a different first one per shape), and so that
 * the secret starts just before and just after where reading stops.
 */
function offsets(cut: number, shapeLength: number, phase: number): number[] {
  const out: number[] = [];
  const step = shapeLength > 300 ? 31 : 1;
  for (let at = Math.max(0, cut - shapeLength - 4) + (phase % step); at <= cut + 4; at += step) {
    out.push(at);
  }
  for (const past of [-6, -1, 1]) out.push(cut + MASK_CUT_MARGIN_CHARS + past);
  return out;
}

const SECRET_LENGTHS = [12, 700] as const;
const SHAPE_GROUPS = 3;

interface SweepCase {
  readonly label: string;
  readonly text: string;
  readonly secret: string;
  readonly length: number;
  readonly group: number;
}

/** The sweep's cases: every shape, a short and a long secret, the fillers in turn. */
function sweepCases(cut: number): ReadonlyArray<SweepCase> {
  const random = seeded(12_345);
  const fillers = Object.entries(FILLERS);
  const out: SweepCase[] = [];
  for (const [lengthIndex, length] of SECRET_LENGTHS.entries()) {
    for (const [index, shape] of shapes(length, random).entries()) {
      const [name, filler] = fillers[(index + lengthIndex) % fillers.length]!;
      for (const before of offsets(cut, shape.text.length, index)) {
        let head = filler(before);
        if (name !== "nospace" && before > 0) head = `${head.slice(0, -1)} `;
        out.push({
          label: `${shape.name}/${name}/${String(length)} at ${String(before)}`,
          text: `${head}${shape.text} ${filler(MASK_CUT_MARGIN_CHARS + 64)}`,
          secret: shape.secret,
          length,
          group: index % SHAPE_GROUPS,
        });
      }
    }
  }
  return out;
}

const casesByCut = new Map<number, ReadonlyArray<SweepCase>>();
const casesFor = (cut: number) => {
  let cases = casesByCut.get(cut);
  if (cases === undefined) casesByCut.set(cut, (cases = sweepCases(cut)));
  return cases;
};

// One test per surface, secret length and third of the shapes, so each stays well inside
// the gate's 5 s timeout on a loaded machine.
const SWEEP_PARTS = SURFACES.flatMap((surface) =>
  SECRET_LENGTHS.flatMap((length) =>
    Array.from({ length: SHAPE_GROUPS }, (_, group) => ({
      name: `${surface.name}, a ${String(length)}-character secret, shapes ${String(group + 1)}/${String(SHAPE_GROUPS)}`,
      surface,
      length,
      group,
    })),
  ),
);

describe("no cut shows a secret (the review's sweep, in small)", () => {
  it.each(SWEEP_PARTS)("$name", ({ surface, length, group }) => {
    const cases = casesFor(surface.cut).filter(
      (sweep) => sweep.length === length && sweep.group === group,
    );
    const leaks: string[] = [];
    for (const { label, text, secret } of cases) {
      const piece = leakedPiece(surface.show(text), secret);
      if (piece !== null && leaks.length < 5) leaks.push(`${label}: ${piece}`);
    }
    expect(leaks).toEqual([]);
    expect(cases.length).toBeGreaterThan(150);
  });

  it("covers every surface with more than 1,200 cases", () => {
    for (const surface of SURFACES) expect(casesFor(surface.cut).length).toBeGreaterThan(1_200);
  });
});

const isSpace = (code: number) => code === 32 || code === 10 || code === 9 || code === 13;

/** A plain cut at a word boundary: `max - 1` characters, back to the last whole word, and "…". */
function plainCut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max - 1;
  if (!isSpace(text.charCodeAt(end))) {
    while (end > 0 && !isSpace(text.charCodeAt(end - 1))) end -= 1;
  }
  return `${text.slice(0, end).trimEnd()}…`;
}

describe("text with no secret comes out as a plain cut of the raw text", () => {
  const prose = fill("The user said it's fine to proceed with the plan. ");
  const words = fill("lorem ipsum dolor sit amet ");
  const script = fill('print("hello world")\n');
  const paths = fill("/home/user/projects/app/src/file-name ");
  // Commands and lines with no credential in them, including the forms near one: a header
  // whose name only looks like a credential's, quotes left open, a shell wrapper, cd.
  const commands = (size: number): ReadonlyArray<string> => [
    words(size),
    prose(size),
    paths(size),
    `echo "it's one ${words(size)}`,
    `git commit -m "${prose(size)}"`,
    `curl -H "Accept: */*" -H "X-Key-Id: 42" -H 'X-Pass-Through: yes' ${words(size)}`,
    `cat > a.py <<'EOF'\n# don't\n${script(size)}EOF`,
    `cd "/tmp/x" && cat > a.py <<'EOF'\n${script(size)}EOF`,
    `/bin/bash -lc 'python - <<EOF\n${script(size)}EOF'`,
    `bash -lc "cat > a.py <<'EOF'\n# don't\n${script(size)}EOF"`,
  ];

  it("a command and its approval card, around the cut", () => {
    for (const size of [COMMAND_CUT - 40, COMMAND_CUT + 1, COMMAND_CUT + 7, 1_600, 3_000]) {
      for (const text of commands(size)) {
        const expected = plainCut(text, COMMAND_CUT);
        expect(maskCommandText(text, { max: COMMAND_CUT }), text.slice(0, 40)).toBe(expected);
        const card = maskCommandTextCut(text, { max: COMMAND_CUT });
        expect(card.text, text.slice(0, 40)).toBe(expected);
        const shown = expected.endsWith("…") ? expected.length - 1 : expected.length;
        expect(card.cutChars, text.slice(0, 40)).toBe(text.length - shown);
      }
    }
  });

  it("a command's work row, cut at 4,000 and read past 20,000", () => {
    for (const size of [3_000, WORK_ROW_MAX_CHARS + 3, 9_000, MASK_INPUT_MAX_CHARS + 300, 31_000]) {
      for (const text of commands(size)) {
        const label = commandStepLabel(text, {
          keepShellWrapper: text.length > MASK_INPUT_MAX_CHARS,
        });
        expect(commandRowLabel(text), text.slice(0, 40)).toBe(plainCut(label, WORK_ROW_MAX_CHARS));
      }
    }
  });

  it("a thought's row keeps its last word (review: 'I will check the…')", () => {
    const rest = fill("More thinking about the problem here. ");
    for (const size of [1_000, 19_990, 25_000]) {
      for (const text of [
        `I will check the logs. ${rest(size)}`,
        `**Checking the logs**\n${rest(size)}`,
        words(size),
        `Thinking ${words(size)}. Done.`,
      ]) {
        expect(thoughtRowLine(text), text.slice(0, 40)).toBe(
          plainCut(liveThoughtLine(text), WORK_ROW_MAX_CHARS),
        );
      }
    }
    expect(thoughtRowLine(`I will check the logs. ${rest(25_000)}`)).toBe("I will check the logs.");
    expect(thoughtRowLine(`**Checking the logs**\n${rest(25_000)}`)).toBe("Checking the logs");
  });

  it("a progress note and a live line, around their cut", () => {
    for (const size of [
      1_500,
      NOTE_LINE_READ_MAX_CHARS + 1,
      2_300,
      NOTE_LINE_READ_MAX_CHARS + 600,
      6_000,
    ]) {
      for (const text of [words(size), prose(size), `echo "it's one ${words(size)}`]) {
        const expected = plainCut(plainLine(text), NOTE_LINE_READ_MAX_CHARS);
        expect(progressNoteFromToolTitle(text, 1e9), text.slice(0, 40)).toBe(expected);
        expect(liveStatusText(text, 1e9), text.slice(0, 40)).toBe(expected);
      }
    }
  });
});
