import { describe, expect, it } from "vite-plus/test";

import {
  MASK_INPUT_MAX_CHARS,
  NOTE_LINE_READ_MAX_CHARS,
  hideSecretLikeRuns,
  liveStatusText,
  maskCommandText,
  progressNoteFromReasoning,
  progressNoteFromToolTitle,
} from "@t3tools/contracts";

/**
 * Review of 5d5189a49a8a (item 1): a text was cut before it was masked, so a cut inside a quoted
 * secret left an open quote that no pattern takes, and the secret's first words showed
 * (`PASSWORD="correct horse…`). Each row puts a quoted secret across a cap, the cut landing on
 * every character of the value in turn, and reads it through each way it reaches the phone.
 * Uses only what 5d5189a49a8a exported, so the same rows run red against it.
 */

// The secret's words: none of their first three letters is in the padding or the prefixes.
const WORDS = ["zebrafjord", "quillmoss", "tarnwhistle"] as const;
const VALUE = WORDS.join(" ");
const SHOWN_PIECES = WORDS.map((word) => word.slice(0, 3));

/** Each form: the text before the value (ending in its quote) and after it. */
const FORMS: ReadonlyArray<readonly [name: string, before: string, after: string]> = [
  ['NAME="value"', 'PASSWORD="', '" ./deploy'],
  ['JSON "password": "value"', '{"password": "', '"}'],
  ["JSON 'token': 'value'", "{'token': '", "'}"],
  ['curl -u "user:pass"', 'curl -u "admin:', '" https://x.example'],
  ['-H "Authorization: Bearer …"', '-H "Authorization: Bearer ', '" https://x.example'],
  ["-H 'X-Api-Key: …'", "-H 'X-Api-Key: ", "' https://x.example"],
  ['ssh-keygen -N "phrase"', 'ssh-keygen -t ed25519 -N "', '" -f k'],
  ['--password "value"', 'mysql --password "', '" -u root'],
];

type Surface = readonly [name: string, cap: number, read: (text: string) => string];

const SURFACES: ReadonlyArray<Surface> = [
  ["maskCommandText (20k)", MASK_INPUT_MAX_CHARS, (text) => maskCommandText(text)],
  ["hideSecretLikeRuns (20k)", MASK_INPUT_MAX_CHARS, (text) => hideSecretLikeRuns(text)],
  [
    "a thinking note (2,000 a line)",
    NOTE_LINE_READ_MAX_CHARS,
    (text) => progressNoteFromReasoning(text, 10_000) ?? "",
  ],
  [
    "a tool title's note (2,000 a line)",
    NOTE_LINE_READ_MAX_CHARS,
    (text) => progressNoteFromToolTitle(text, 10_000) ?? "",
  ],
  [
    "the live line (2,000 a line)",
    NOTE_LINE_READ_MAX_CHARS,
    (text) => liveStatusText(text, 10_000) ?? "",
  ],
];

/** `pad` characters of plain words, ending in a space so the next word starts clean. */
const filler = (pad: number) =>
  pad <= 0 ? "" : `${"word ".repeat(Math.ceil(pad / 5)).slice(0, pad - 1)} `;

/** `before + VALUE + after`, padded in front so the cap's cut lands on `VALUE[offset]`. */
function placed(cap: number, before: string, after: string, offset: number): string {
  // A cut keeps at most cap - 1 characters before its "…".
  const pad = cap - 1 - before.length - offset;
  return `${filler(pad)}${before}${VALUE}${after}${" tail".repeat(400)}`;
}

const leaked = (shown: string) => SHOWN_PIECES.filter((piece) => shown.includes(piece));

describe("no cut shows a secret: a quoted secret across each cap", () => {
  for (const [surface, cap, read] of SURFACES) {
    it.each(FORMS)(`${surface}: %s`, (_name, before, after) => {
      const leaks: string[] = [];
      for (let offset = 0; offset <= VALUE.length; offset += 1) {
        const text = placed(cap, before, after, offset);
        const shown = read(text);
        expect(shown.length, `offset ${String(offset)}`).toBeLessThanOrEqual(cap + 1);
        const pieces = leaked(shown);
        if (pieces.length > 0) leaks.push(`${String(offset)}: ${shown.slice(-48)}`);
      }
      expect(leaks).toEqual([]);
    });
  }

  // A quoted secret longer than the stretch read past the cut is still open where reading
  // stops; the cut goes back to before its quote.
  it.each(FORMS)("a quoted secret far longer than the cap's margin: %s", (_name, before, after) => {
    const long = `${VALUE} `.repeat(200);
    for (const [surface, cap, read] of SURFACES) {
      for (const lead of [0, 7, 300, 1_000]) {
        const pad = Math.max(0, cap - 1 - before.length - lead);
        const shown = read(`${filler(pad)}${before}${long}${after}`);
        expect(leaked(shown), `${surface} lead ${String(lead)}`).toEqual([]);
      }
    }
  });

  it("still shows the text up to the cut, and a cut that lands on plain words", () => {
    const words = `${"word ".repeat(MASK_INPUT_MAX_CHARS / 5)}end`;
    const shown = maskCommandText(words);
    expect(shown.endsWith("word…")).toBe(true);
    expect(shown.length).toBeGreaterThan(MASK_INPUT_MAX_CHARS - 10);
    // A quoted value that is no secret, cut, shows up to the cut.
    const quoted = `${"word ".repeat(3_990)}echo "hello there friend, all is well" done`;
    expect(maskCommandText(quoted)).toContain('echo "hello');
  });
});
