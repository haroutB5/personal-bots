/* oxlint-disable effecttsgo/global-date, effecttsgo/node-builtin-import -- Fixed test instants, and the last test reads the sources from disk to scan them. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterEach, describe, expect, it } from "@effect/vitest";

import { mutedUntilLabel } from "../bots/botMuteModel.ts";
import { snoozePresets, wakeLabel } from "../bots/chatState.ts";
import { formatRelativeTime } from "../bots/relativeTime.ts";
import { formatActivityTime } from "../computer/computerModel.ts";
import { chatNoticeLabel } from "../conversation/chatNotices.ts";
import {
  buildConversationItems,
  dayKey,
  formatDayDivider,
  formatDayDividerOn,
} from "../conversation/conversationModel.ts";
import { formatLocalDateTime, routineNextRunLabel } from "../conversation/taskPresentation.ts";
import type { TimelineEntry } from "../conversation/types.ts";
import { messageTimeParts } from "../feed/messageTime.ts";
import { goalTimelineTime } from "../work/goalTimeline.ts";
import { workRangeMs, workTickLabel } from "../work/workTimeline.ts";
import {
  atHourOfDay,
  calendarParts,
  displayTimeZone,
  resetDisplayTimeZone,
  setDisplayTimeZone,
  subscribeDisplayTimeZone,
} from "./displayTimeZone.ts";

const at = (iso: string) => new Date(iso);
const ms = (iso: string) => Date.parse(iso);
const HOUR_MS = 3_600_000;

afterEach(() => {
  resetDisplayTimeZone();
});

describe("the display zone", () => {
  it("is London until a zone is installed, and an unreadable one changes nothing", () => {
    expect(displayTimeZone()).toBe("Europe/London");
    setDisplayTimeZone("America/New_York");
    setDisplayTimeZone(null);
    setDisplayTimeZone("Not/AZone");
    expect(displayTimeZone()).toBe("America/New_York");
  });

  it("tells the screens once per change", () => {
    let calls = 0;
    const stop = subscribeDisplayTimeZone(() => {
      calls += 1;
    });
    setDisplayTimeZone("Europe/Athens");
    setDisplayTimeZone("Europe/Athens");
    expect(calls).toBe(1);
    stop();
    setDisplayTimeZone("Asia/Tokyo");
    expect(calls).toBe(1);
  });

  it("moves every label from New York to Athens while the process stays up", () => {
    // Harout's own case: 08:18 in London is 10:18 on a phone in Athens.
    const sent = at("2026-12-25T08:18:00Z");
    const now = at("2026-12-25T08:20:00Z");
    const labels = () => ({
      swipe: messageTimeParts(sent, now).time,
      divider: formatDayDivider(sent, now),
      detail: formatLocalDateTime(sent),
      activity: formatActivityTime("2026-12-25T08:18:00Z"),
      goal: goalTimelineTime(sent.getTime(), now.getTime()),
      tick: workTickLabel(sent.getTime()),
      snoozed: wakeLabel(ms("2026-12-25T16:00:00Z"), now.getTime()),
      muted: mutedUntilLabel(
        { muted: true, indefinite: false, untilMs: ms("2026-12-25T13:40:00Z") },
        now.getTime(),
        "en-GB",
      ),
      paused: chatNoticeLabel(
        {
          notice: "usage-limit-paused",
          provider: "Claude",
          resumeAt: "2026-12-25T21:00:00Z",
        } as never,
        "Paused: Claude usage limit. Continues at 21:00.",
        now.getTime(),
      ),
      nextRun: routineNextRunLabel(
        { enabled: true, nextDueAt: { epochMilliseconds: ms("2026-12-25T18:03:00Z") } as never },
        now,
      ),
    });
    setDisplayTimeZone("America/New_York");
    expect(labels()).toEqual({
      swipe: "03:18",
      divider: "Today, 03:18",
      detail: "Fri 25 Dec, 03:18",
      activity: "03:18",
      goal: "3:18",
      tick: "3:18",
      snoozed: "Wakes today 11:00",
      muted: "Muted until 8:40",
      paused: "Paused: Claude usage limit. Continues at 16:00.",
      nextRun: "Next: Today, 13:03",
    });
    setDisplayTimeZone("Europe/Athens");
    expect(labels()).toEqual({
      swipe: "10:18",
      divider: "Today, 10:18",
      detail: "Fri 25 Dec, 10:18",
      activity: "10:18",
      goal: "10:18",
      tick: "10:18",
      snoozed: "Wakes today 18:00",
      muted: "Muted until 15:40",
      paused: "Paused: Claude usage limit. Continues at 23:00.",
      nextRun: "Next: Today, 20:03",
    });
  });

  it("agrees on the day in the swipe, the divider and the list when a zone moves it", () => {
    const sent = at("2026-12-24T23:30:00Z");
    const now = at("2026-12-25T03:00:00Z");
    setDisplayTimeZone("Europe/London");
    expect(messageTimeParts(sent, now)).toEqual({ day: "Yesterday", time: "23:30" });
    expect(formatDayDivider(sent, now)).toBe("Yesterday, 23:30");
    expect(formatRelativeTime(sent, now)).toBe("Yesterday");
    setDisplayTimeZone("Europe/Athens");
    expect(messageTimeParts(sent, now)).toEqual({ day: null, time: "01:30" });
    expect(formatDayDivider(sent, now)).toBe("Today, 01:30");
    expect(formatRelativeTime(sent, now)).toBe("3h");
  });

  it("words a divider against today even in a zone more than 12 hours ahead", () => {
    const now = at("2026-12-25T08:00:00Z");
    const zone = "Pacific/Auckland";
    expect(formatDayDividerOn(now, dayKey(now, zone), zone)).toBe("Today, 21:00");
  });

  it("cuts the transcript's days in the new zone", () => {
    const entry = (id: string, createdAt: string) =>
      ({
        kind: "message",
        id,
        createdAt,
        message: { id, role: "assistant", text: id, streaming: false, createdAt },
      }) as unknown as TimelineEntry;
    const entries = [entry("a", "2026-12-24T21:50:00Z"), entry("b", "2026-12-24T22:10:00Z")];
    const dividers = () =>
      buildConversationItems(entries).filter((item) => item.kind === "divider").length;
    setDisplayTimeZone("America/New_York");
    expect(dividers()).toBe(1);
    setDisplayTimeZone("Europe/Athens");
    expect(dividers()).toBe(2);
  });

  it("follows daylight saving by the date of each message", () => {
    setDisplayTimeZone("Europe/Athens");
    const now = at("2026-12-25T08:00:00Z");
    expect(messageTimeParts(at("2026-07-01T08:00:00Z"), now).time).toBe("11:00");
    expect(messageTimeParts(at("2026-12-01T08:00:00Z"), now).time).toBe("10:00");
    // The hour before and after Athens puts its clocks back on 25 Oct 2026.
    expect(messageTimeParts(at("2026-10-25T00:30:00Z"), now).time).toBe("03:30");
    expect(messageTimeParts(at("2026-10-25T01:30:00Z"), now).time).toBe("03:30");
    // Same winter offset, different summer rules.
    setDisplayTimeZone("America/Denver");
    expect(calendarParts(ms("2026-07-01T18:00:00Z")).hour).toBe(12);
    setDisplayTimeZone("America/Phoenix");
    expect(calendarParts(ms("2026-07-01T18:00:00Z")).hour).toBe(11);
  });

  it("snoozes until 9:00 on the phone's clock, across a clock change too", () => {
    setDisplayTimeZone("Europe/Athens");
    const presets = snoozePresets(at("2026-03-28T10:00:00Z"));
    expect(presets.map((preset) => [preset.key, new Date(preset.untilMs).toISOString()])).toEqual([
      ["hour", "2026-03-28T11:00:00.000Z"],
      ["evening", "2026-03-28T16:00:00.000Z"],
      ["tomorrow", "2026-03-29T06:00:00.000Z"],
      ["next-week", "2026-03-30T06:00:00.000Z"],
    ]);
  });

  it("starts a day at its first instant, in a zone that skips midnight as well", () => {
    // Beirut's clocks go from 00:00 to 01:00 on 29 Mar 2026.
    const noon = ms("2026-03-29T09:00:00Z");
    expect(atHourOfDay(noon, 0, 0, "Asia/Beirut")).toBe(ms("2026-03-28T22:00:00Z"));
    expect(atHourOfDay(noon, 0, 0, "Pacific/Auckland")).toBe(ms("2026-03-28T11:00:00Z"));
    setDisplayTimeZone("America/New_York");
    expect(workRangeMs("today", ms("2026-12-25T08:00:00Z"))).toBe(3 * HOUR_MS);
  });
});

describe("times on screen name their zone", () => {
  it("nothing the phone app draws reads Date's own local fields", () => {
    const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
    const roots = [
      NodePath.resolve(here, ".."),
      NodePath.resolve(here, "../../../../apps/hbots-mobile/src"),
    ];
    const files = (directory: string): ReadonlyArray<string> =>
      NodeFS.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = NodePath.join(directory, entry.name);
        if (entry.isDirectory()) return files(path);
        return /(?<!\.test|\.type-test)\.tsx?$/.test(entry.name) ? [path] : [];
      });
    const localField =
      /\.(?:[gs]et(?:Hours|Minutes|Date|Day|Month|FullYear)|getTimezoneOffset|toDateString|toTimeString)\(/;
    const readers = roots
      .flatMap(files)
      .filter((path) => localField.test(NodeFS.readFileSync(path, "utf8")))
      .map((path) => NodePath.basename(path));
    // Hermes keeps the offset the app started with, so these would stay on the old zone.
    expect(readers).toEqual(["displayTimeZone.ts"]);
  });
});
