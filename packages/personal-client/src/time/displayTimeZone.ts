/* oxlint-disable effecttsgo/global-date -- Pure UI labels work on epoch millis and plain Dates outside Effect. */
/**
 * The one zone every time on screen is read in. A phone app installs the zone the device is in
 * (`setDisplayTimeZone`) at start and again whenever it changes, so labels follow the owner when
 * they travel. Nothing here decides when a routine runs: routines keep their own zone.
 */

/** Used until an app installs the device's zone, or when that zone cannot be read. */
export const PERSONAL_TIME_ZONE = "Europe/London";

let installed: string | null = null;
const listeners = new Set<() => void>();

/** The zone to show times in, now. Call it when the label is made; never keep the answer. */
export function displayTimeZone(): string {
  return installed ?? PERSONAL_TIME_ZONE;
}

/**
 * The installed zone, or undefined where no app installed one (the parked web app). For labels
 * that use the machine's own clock there.
 */
export function installedTimeZone(): string | undefined {
  return installed ?? undefined;
}

/** `Intl` options that name the installed zone, or leave the machine's own where there is none. */
export function installedZoneOption(): { readonly timeZone?: string } {
  return installed === null ? {} : { timeZone: installed };
}

function isUsableZone(timeZone: string): boolean {
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone }).resolvedOptions().timeZone !== "";
  } catch {
    return false;
  }
}

/** Installs the device's zone and tells the screens. An unreadable zone changes nothing. */
export function setDisplayTimeZone(timeZone: string | null | undefined): void {
  if (timeZone === null || timeZone === undefined || timeZone === installed) return;
  if (!isUsableZone(timeZone)) return;
  installed = timeZone;
  for (const listener of listeners) listener();
}

export function subscribeDisplayTimeZone(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Tests only: back to a process where no app installed a zone. */
export function resetDisplayTimeZone(): void {
  installed = null;
}

export interface CalendarParts {
  readonly year: number;
  /** 1 to 12. */
  readonly month: number;
  readonly day: number;
  /** 0 is Sunday. */
  readonly weekday: number;
  readonly hour: number;
  readonly minute: number;
}

const calendarFormats = new Map<string, Intl.DateTimeFormat>();

function calendarFormat(timeZone: string): Intl.DateTimeFormat {
  let format = calendarFormats.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23",
    });
    calendarFormats.set(timeZone, format);
  }
  return format;
}

/**
 * The calendar fields of an instant in the display zone. Use this instead of `Date`'s own
 * `getHours()` and friends: Hermes keeps the offset it started with, so those stay on the old
 * zone in an app that was open while the phone moved.
 */
export function calendarParts(
  epochMs: number,
  timeZone: string | undefined = installedTimeZone(),
): CalendarParts {
  if (timeZone === undefined) {
    const local = new Date(epochMs);
    return {
      year: local.getFullYear(),
      month: local.getMonth() + 1,
      day: local.getDate(),
      weekday: local.getDay(),
      hour: local.getHours(),
      minute: local.getMinutes(),
    };
  }
  const parts = calendarFormat(timeZone).formatToParts(new Date(epochMs));
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value ?? "0");
  const year = read("year");
  const month = read("month");
  const day = read("day");
  return {
    year,
    month,
    day,
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
    hour: read("hour") % 24,
    minute: read("minute"),
  };
}

export function sameCalendarDay(
  leftMs: number,
  rightMs: number,
  timeZone: string | undefined = installedTimeZone(),
): boolean {
  const left = calendarParts(leftMs, timeZone);
  const right = calendarParts(rightMs, timeZone);
  return left.year === right.year && left.month === right.month && left.day === right.day;
}

const DAY_MS = 86_400_000;

function offsetMs(epochMs: number, timeZone: string): number {
  const minute = Math.floor(epochMs / 60_000) * 60_000;
  const at = calendarParts(minute, timeZone);
  return Date.UTC(at.year, at.month - 1, at.day, at.hour, at.minute) - minute;
}

/**
 * The instant of `hour`:00 on the day `dayOffset` days after the one `epochMs` falls on, in the
 * display zone. An hour the clocks skip becomes the one after it, as `new Date(y, m, d, h)` does.
 */
export function atHourOfDay(
  epochMs: number,
  dayOffset: number,
  hour: number,
  timeZone: string | undefined = installedTimeZone(),
): number {
  const day = calendarParts(epochMs, timeZone);
  if (timeZone === undefined) {
    return new Date(day.year, day.month - 1, day.day + dayOffset, hour, 0, 0, 0).getTime();
  }
  const wall = Date.UTC(day.year, day.month - 1, day.day + dayOffset, hour);
  const offsetBefore = offsetMs(wall - DAY_MS, timeZone);
  const before = wall - offsetBefore;
  if (offsetMs(before, timeZone) === offsetBefore) return before;
  const offsetAfter = offsetMs(wall + DAY_MS, timeZone);
  const after = wall - offsetAfter;
  return offsetMs(after, timeZone) === offsetAfter ? after : before;
}
