import { describe, expect, it } from "vite-plus/test";

import type { ConversationItem } from "@hbots/personal-client/conversation/conversationModel";

import type { Row } from "./messageRows";
import {
  KEPT_ROWS_STEP,
  nextKeptRows,
  OPEN_ROWS_MAX,
  openRowCount,
  rowHeightFloor,
} from "./openWindow";

const message = (id: string, text: string): Row => ({
  kind: "item",
  key: id,
  item: { kind: "message", id, message: { text } } as unknown as ConversationItem,
});

const report = (k: number): Row => {
  const rows = Array.from(
    { length: 8 },
    (_, i) => `| "Kings Cross" | 200, Victoria | ${i}.${k} s |`,
  );
  const section = `## ${k}. Live plans\n\nThe **nonsense query** takes nearly 5 s to fail; the time is spent in \`lookup.ts\`.\n\n- one\n- two\n- three\n\n| To | Result | Time |\n| --- | --- | --- |\n${rows.join("\n")}`;
  return message(`r${k}`, [section, section, section].join("\n\n"));
};

describe("rows a chat renders on open", () => {
  it("renders only the rows that cover the screen when replies are long", () => {
    const rows = Array.from({ length: 40 }, (_, k) => report(k));
    // 1.67.74 rendered 24 of these at once (OPEN_ROWS_MAX).
    expect(openRowCount(rows, 785)).toBeLessThanOrEqual(3);
    expect(openRowCount(rows, 785)).toBeLessThan(OPEN_ROWS_MAX);
  });

  it("keeps rendering 24 short messages, which a screen holds", () => {
    const rows = Array.from({ length: 60 }, (_, k) =>
      message(`m${k}`, "Done, the build is green."),
    );
    expect(openRowCount(rows, 785)).toBe(OPEN_ROWS_MAX);
  });

  it("covers the screen with the low guesses plus one more row", () => {
    const rows = Array.from({ length: 30 }, (_, k) => message(`m${k}`, "x".repeat(600)));
    // 600 chars: 10 lines at 16 dp + 16 = 176 dp a row; 785 dp needs 5 rows, then one more.
    expect(rowHeightFloor(rows[0]!)).toBe(176);
    expect(openRowCount(rows, 785)).toBe(6);
  });

  it("renders every row of a short chat, and one for an empty one", () => {
    expect(openRowCount([report(1)].slice(0, 0), 785)).toBe(1);
    expect(openRowCount([message("a", "hi"), message("b", "hello")], 785)).toBe(2);
  });

  it("guesses below what the phone draws: a line is 16 dp and holds 60 characters", () => {
    expect(rowHeightFloor(message("a", "hi"))).toBe(32);
    expect(rowHeightFloor(message("b", "one\n\ntwo\n\nthree"))).toBe(16 + 3 * 16);
    const work: Row = { kind: "work", key: "work:r", work: {} as never };
    expect(rowHeightFloor(work)).toBe(16);
  });

  it("counts a long one-line code line, a table row and a link target as no more than drawn", () => {
    // Each scrolls sideways or is hidden, so it draws one line however long the source is.
    const code = "```ts\n" + "x".repeat(2000) + "\n```";
    expect(rowHeightFloor(message("c", code))).toBe(16 + 1 * 16);
    const table = "| a | b |\n| --- | --- |\n| " + "y".repeat(500) + " | z |";
    expect(rowHeightFloor(message("t", table))).toBe(16 + 3 * 16);
    const link = `see [the report](https://example.com/${"p".repeat(400)})`;
    expect(rowHeightFloor(message("l", link))).toBe(16 + 1 * 16);
  });

  it("never opens with too few rows because one newest reply holds a long code line", () => {
    const code = message("c", "```\n" + "x".repeat(5000) + "\n```");
    const rows = [code, ...Array.from({ length: 30 }, (_, k) => message(`m${k}`, "short"))];
    // 1.67.75 before review: the 5000-char line counted as 84 lines, so 2 rows opened.
    expect(openRowCount(rows, 785)).toBeGreaterThanOrEqual(20);
  });
});

describe("rows kept after the slide", () => {
  it("grows back to the 24 rows 1.67.74 kept, a few at a time", () => {
    const steps: number[] = [];
    let kept: number | null = 4;
    while (kept !== null) {
      steps.push(kept);
      kept = nextKeptRows(kept);
    }
    expect(steps.at(-1)).toBe(OPEN_ROWS_MAX);
    for (let index = 1; index < steps.length; index += 1) {
      expect(steps[index]! - steps[index - 1]!).toBeLessThanOrEqual(KEPT_ROWS_STEP);
      expect(steps[index]!).toBeGreaterThan(steps[index - 1]!);
    }
  });

  it("stops once all are kept", () => {
    expect(nextKeptRows(OPEN_ROWS_MAX)).toBeNull();
    expect(nextKeptRows(OPEN_ROWS_MAX - 1)).toBe(OPEN_ROWS_MAX);
  });
});
