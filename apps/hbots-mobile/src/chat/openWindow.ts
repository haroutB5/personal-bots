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

/** A link's target is not drawn, only its text. */
const LINK_TARGET = /\]\([^)]*\)/g;

/**
 * A height (dp) the row is at least as tall as: per source line, a code fence or table line is
 * one drawn line (it scrolls sideways), prose wraps at no fewer than CHARS_PER_LINE characters,
 * and a blank line is a gap, not a line.
 */
export function rowHeightFloor(row: Row): number {
  if (row.kind !== "item") return ROW_DP;
  const item = row.item;
  if (item.kind !== "message" && item.kind !== "group-message") return ROW_DP;
  let lines = 0;
  let inFence = false;
  for (const line of item.message.text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (trimmed === "") continue;
    if (inFence || trimmed.startsWith("|")) {
      lines += 1;
      continue;
    }
    lines += Math.ceil(trimmed.replace(LINK_TARGET, "]").length / CHARS_PER_LINE);
  }
  return ROW_DP + Math.max(1, lines) * LINE_DP;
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

/**
 * After the slide the kept rows (FlatList never unmounts its first `initialNumToRender`) grow back
 * to 24 as 1.67.74 kept them. Otherwise a scroll back down refilled them 16 at a time in one frame
 * (scroll app-work max 15.6-21.9 ms on 1.67.74, 162-233 ms with only the open rows kept).
 */
export const KEPT_ROWS_STEP = 1;
/** ms between steps: all 24 are kept again about a second after the slide. */
export const KEPT_ROWS_STEP_MS = 48;

/** The next count of kept rows after `current`, or null once all OPEN_ROWS_MAX are kept. */
export function nextKeptRows(current: number): number | null {
  if (current >= OPEN_ROWS_MAX) return null;
  return Math.min(OPEN_ROWS_MAX, current + KEPT_ROWS_STEP);
}
