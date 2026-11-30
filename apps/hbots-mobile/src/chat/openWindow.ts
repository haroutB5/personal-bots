import type { Row } from "./messageRows";

/**
 * Rows a chat renders on open (1.67.75): newest first, enough to cover the screen by a low guess
 * of their height, plus one. Rendering all 24 cost 300+ ms of JS and as long mounting before the
 * slide; the rest now render after it. A low guess only renders more rows, never too few.
 */
export const OPEN_ROWS_MAX = 24;

/** dp per text line and per row, both below what the chat draws (a 15 sp body is 22 dp a line). */
const LINE_DP = 16;
const ROW_DP = 16;
/** More characters fit a line than a phone shows, so the line count stays low. */
const CHARS_PER_LINE = 60;

/** A height (dp) the row is at least as tall as. */
export function rowHeightFloor(row: Row): number {
  if (row.kind !== "item") return ROW_DP;
  const item = row.item;
  if (item.kind !== "message" && item.kind !== "group-message") return ROW_DP;
  const text = item.message.text;
  let breaks = 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    breaks += 1;
  }
  // A blank line between paragraphs is a gap, not a line: half the breaks count.
  const lines = Math.max(1, Math.ceil(text.length / CHARS_PER_LINE), Math.ceil(breaks / 2) + 1);
  return ROW_DP + lines * LINE_DP;
}

/** Rows (newest first) to render on open so they cover `viewportDp`, plus one; at most 24. */
export function openRowCount(rowsNewestFirst: ReadonlyArray<Row>, viewportDp: number): number {
  let covered = 0;
  for (let index = 0; index < rowsNewestFirst.length; index += 1) {
    covered += rowHeightFloor(rowsNewestFirst[index]!);
    if (covered >= viewportDp) return Math.min(OPEN_ROWS_MAX, index + 2);
  }
  return Math.min(OPEN_ROWS_MAX, Math.max(1, rowsNewestFirst.length));
}
