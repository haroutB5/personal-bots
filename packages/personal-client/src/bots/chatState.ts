import * as DateTime from "effect/DateTime";

import {
  atHourOfDay,
  calendarParts,
  sameCalendarDay,
  type CalendarParts,
} from "../time/displayTimeZone.ts";

/**
 * Pin, snooze and the wake clock for chats and groups. Pure: every function
 * takes the time it needs, so the screens (and the tests) decide what "now"
 * is. All wall-clock words ("this evening", "tomorrow 09:00") are in the
 */

/** What a chat link or a group carries about pin and snooze. */
export interface ChatStateFields {
  readonly pinnedAt?: DateTime.Utc | undefined;
  readonly snoozedUntil?: DateTime.Utc | undefined;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * The one archive rule for chips, chat lists, sheets and unread dots: the link
 * or the thread. A T3 archive (t3_thread_organize) sets the thread first, and
 * that reaches the phone live while its link list waits for a refresh.
 */
export function isChatArchived(
  link: { readonly archivedAt: DateTime.Utc | null } | null | undefined,
  shell: { readonly archivedAt?: string | null | undefined } | null | undefined,
): boolean {
  return (link?.archivedAt ?? null) !== null || (shell?.archivedAt ?? null) !== null;
}

export function isChatPinned(item: Pick<ChatStateFields, "pinnedAt">): boolean {
  return item.pinnedAt !== undefined && item.pinnedAt !== null;
}

/** When the snooze ends, in epoch ms, or null when it is over (or never was). */
export function snoozeEndMs(
  item: Pick<ChatStateFields, "snoozedUntil">,
  nowMs: number,
): number | null {
  if (item.snoozedUntil === undefined || item.snoozedUntil === null) return null;
  const until = DateTime.toEpochMillis(item.snoozedUntil);
  return until > nowMs ? until : null;
}

export function isChatSnoozed(item: Pick<ChatStateFields, "snoozedUntil">, nowMs: number): boolean {
  return snoozeEndMs(item, nowMs) !== null;
}

/** The nearest wake time still ahead, or null when nothing is snoozed. */
export function nextWakeAtMs(
  items: ReadonlyArray<Pick<ChatStateFields, "snoozedUntil">>,
  nowMs: number,
): number | null {
  let next: number | null = null;
  for (const item of items) {
    const until = snoozeEndMs(item, nowMs);
    if (until !== null && (next === null || until < next)) next = until;
  }
  return next;
}

/**
 * Pinned rows first, the rest after, each part keeping the order it came in
 * (the callers pass newest activity first, so pinned reads newest first too).
 */
export function pinnedFirst<T>(rows: ReadonlyArray<T>, isPinned: (row: T) => boolean): T[] {
  const pinned: T[] = [];
  const rest: T[] = [];
  for (const row of rows) (isPinned(row) ? pinned : rest).push(row);
  return [...pinned, ...rest];
}

/** Soonest wake first, for the Snoozed sections. */
export function soonestWakeFirst<T>(rows: ReadonlyArray<T>, wakeMs: (row: T) => number): T[] {
  return rows.toSorted((left, right) => wakeMs(left) - wakeMs(right));
}

export type SnoozePresetKey = "hour" | "evening" | "tomorrow" | "next-week";

export interface SnoozePreset {
  readonly key: SnoozePresetKey;
  readonly label: string;
  /** What the choice means in words ("Today 18:00"), shown under the label. */
  readonly detail: string;
  readonly untilMs: number;
}

/** "This evening" is offered while it is before this hour, local time. */
export const EVENING_CUTOFF_HOUR = 17;
export const EVENING_HOUR = 18;
export const MORNING_HOUR = 9;

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function clock(at: CalendarParts): string {
  return `${String(at.hour).padStart(2, "0")}:${String(at.minute).padStart(2, "0")}`;
}

/**
 * The words after "Wakes": "today 18:00", "tomorrow 09:00", "Mon 12 Oct 09:00"
 * (the year is added when it is not this one).
 */
export function whenWords(untilMs: number, nowMs: number): string {
  const until = calendarParts(untilMs);
  if (sameCalendarDay(untilMs, nowMs)) return `today ${clock(until)}`;
  if (sameCalendarDay(untilMs, atHourOfDay(nowMs, 1, 12))) return `tomorrow ${clock(until)}`;
  const year = until.year === calendarParts(nowMs).year ? "" : ` ${until.year}`;
  return `${WEEKDAYS[until.weekday]} ${until.day} ${MONTHS[until.month - 1]}${year} ${clock(until)}`;
}

/** "Wakes today 18:00", "Wakes tomorrow 09:00", "Wakes Mon 12 Oct 09:00". */
export function wakeLabel(untilMs: number, nowMs: number): string {
  return untilMs <= nowMs ? "Waking now" : `Wakes ${whenWords(untilMs, nowMs)}`;
}

function capitalised(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The snooze choices at `now`: In 1 hour, This evening (18:00, only before
 * 17:00), Tomorrow (09:00) and Next week (the next Monday 09:00; from a Monday
 * it is the Monday after).
 */
export function snoozePresets(now: Date): ReadonlyArray<SnoozePreset> {
  const nowMs = now.getTime();
  const presets: SnoozePreset[] = [];
  const preset = (key: SnoozePresetKey, label: string, untilMs: number) =>
    presets.push({ key, label, detail: capitalised(whenWords(untilMs, nowMs)), untilMs });
  preset("hour", "In 1 hour", nowMs + HOUR_MS);
  const today = calendarParts(nowMs);
  if (today.hour < EVENING_CUTOFF_HOUR) {
    preset("evening", "This evening", atHourOfDay(nowMs, 0, EVENING_HOUR));
  }
  preset("tomorrow", "Tomorrow", atHourOfDay(nowMs, 1, MORNING_HOUR));
  const daysToMonday = (8 - today.weekday) % 7 || 7;
  preset("next-week", "Next week", atHourOfDay(nowMs, daysToMonday, MORNING_HOUR));
  return presets;
}
