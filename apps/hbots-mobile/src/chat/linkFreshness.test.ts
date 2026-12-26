import { describe, expect, it } from "vite-plus/test";

import type { ChatHeaderModel } from "./chatModel";
import {
  headerForFreshness,
  lastUpdatedLabel,
  linkFreshness,
  stopOffered,
  type LinkFreshnessInput,
} from "./linkFreshness";

const LIVE: LinkFreshnessInput = {
  connected: true,
  firstConnect: false,
  synced: true,
  wasSynced: true,
  unconfirmedWork: false,
  graceOver: false,
};
const DOWN = { ...LIVE, connected: false, synced: false };

describe("linkFreshness", () => {
  it("is live only while connected and synced, whatever came before", () => {
    expect(linkFreshness({ ...LIVE, graceOver: true, unconfirmedWork: true })).toBe("live");
    expect(linkFreshness({ ...DOWN, graceOver: true })).toBe("offline");
    // The list can still hold synced data when the socket has gone.
    expect(linkFreshness({ ...DOWN, synced: true, graceOver: true })).toBe("offline");
  });

  it("keeps a chat that was live as it was through a drop shorter than the grace period", () => {
    expect(linkFreshness({ ...DOWN, unconfirmedWork: true })).toBe("live");
    expect(linkFreshness({ ...DOWN, connected: true, unconfirmedWork: true })).toBe("live");
  });

  it("says updating from the reconnect to the first fresh data", () => {
    expect(linkFreshness({ ...DOWN, connected: true, graceOver: true })).toBe("updating");
  });

  it("says offline at once for a chat opened while the laptop is known to be away", () => {
    expect(linkFreshness({ ...DOWN, wasSynced: false })).toBe("offline");
  });

  it("never shows an old running turn as live while a chat opens", () => {
    const opening = { ...DOWN, connected: true, wasSynced: false };
    expect(linkFreshness({ ...opening, unconfirmedWork: true })).toBe("updating");
    // An idle chat catching up for a moment is no news.
    expect(linkFreshness(opening)).toBe("live");
    expect(linkFreshness({ ...opening, graceOver: true })).toBe("updating");
  });

  it("is updating, not offline, while the first connection opens", () => {
    const starting = { ...DOWN, firstConnect: true, wasSynced: false };
    expect(linkFreshness({ ...starting, unconfirmedWork: true })).toBe("updating");
    expect(linkFreshness({ ...starting, graceOver: true })).toBe("updating");
  });
});

describe("stopOffered", () => {
  it("offers Stop for a running turn only while the chat is live", () => {
    expect(stopOffered(true, "live")).toBe(true);
    expect(stopOffered(true, "offline")).toBe(false);
    expect(stopOffered(true, "updating")).toBe(false);
    expect(stopOffered(false, "live")).toBe(false);
  });
});

describe("lastUpdatedLabel", () => {
  const at = Date.UTC(2026, 11, 26, 17, 35);

  it("is the time alone today, in the phone's own zone", () => {
    const now = Date.UTC(2026, 11, 26, 18, 0);
    expect(lastUpdatedLabel(at, now, "Europe/Kyiv")).toBe("19:35");
    expect(lastUpdatedLabel(at, now, "Europe/London")).toBe("17:35");
  });

  it("names the day on any other day, by the phone's midnight", () => {
    // 00:10 in Kyiv is still the 26th in London.
    const now = Date.UTC(2026, 11, 26, 22, 10);
    expect(lastUpdatedLabel(at, now, "Europe/Kyiv")).toBe("Sat 26 Dec, 19:35");
    expect(lastUpdatedLabel(at, now, "Europe/London")).toBe("17:35");
  });
});

describe("headerForFreshness", () => {
  const working: ChatHeaderModel = {
    botName: "Opusito",
    chatTitle: "Speed",
    muted: false,
    muteLabel: null,
    contextBadge: "120k",
    state: "working",
    stateLabel: "Working",
    modelLabel: "Opus 5.6 · H",
    thinking: true,
    workingInBackground: false,
    queuePaused: false,
    liveLine: "Running a command",
  };
  const copy = {
    syncedAtMs: Date.UTC(2026, 11, 26, 17, 35),
    nowMs: Date.UTC(2026, 11, 26, 18, 0),
    timeZone: "Europe/Kyiv",
  };
  const quiet = {
    state: "idle",
    thinking: false,
    workingInBackground: false,
    queuePaused: false,
    liveLine: null,
  };

  it("leaves a live header alone", () => {
    expect(headerForFreshness(working, "live", copy)).toBe(working);
  });

  it("shows no live sign of a saved running turn, and says how old the copy is", () => {
    expect(headerForFreshness(working, "offline", copy)).toMatchObject({
      ...quiet,
      stateLabel: "Offline",
      modelLabel: "last updated 19:35",
      botName: "Opusito",
      contextBadge: "120k",
    });
    const background = { ...working, state: "idle", workingInBackground: true } as const;
    expect(headerForFreshness(background, "offline", copy)).toMatchObject(quiet);
    const paused = { ...working, state: "idle", queuePaused: true, stateLabel: "Paused" } as const;
    expect(headerForFreshness(paused, "offline", copy)).toMatchObject({
      ...quiet,
      stateLabel: "Offline",
    });
  });

  it("says saved copy when nobody noted the time", () => {
    expect(headerForFreshness(working, "offline", { ...copy, syncedAtMs: null })).toMatchObject({
      stateLabel: "Offline",
      modelLabel: "saved copy",
    });
  });

  it("says only that it is updating until fresh data arrives", () => {
    expect(headerForFreshness(working, "updating", copy)).toMatchObject({
      ...quiet,
      stateLabel: "Updating…",
      modelLabel: null,
    });
  });
});
