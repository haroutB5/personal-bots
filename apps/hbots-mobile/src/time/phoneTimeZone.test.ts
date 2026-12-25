import { displayTimeZone, resetDisplayTimeZone } from "@hbots/personal-client/time/displayTimeZone";
import { formatDayDivider } from "@hbots/personal-client/conversation/conversationModel";
import { messageTimeParts } from "@hbots/personal-client/feed/messageTime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const app = vi.hoisted(() => ({ listener: null as ((state: string) => void) | null }));

vi.mock("react-native", () => ({
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      app.listener = listener;
      return { remove: () => (app.listener = null) };
    },
  },
}));

const { startPhoneTimeZone } = await import("./phoneTimeZone");

/** What Android answers when asked for its zone. */
let phoneZone: string | Error = "America/New_York";
let stop: () => void = () => undefined;

beforeEach(() => {
  // Only the interval: faking everything also swaps `Intl` for a stand-in.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  phoneZone = "America/New_York";
  const real = Intl.DateTimeFormat.prototype.resolvedOptions;
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (
    this: Intl.DateTimeFormat,
  ) {
    if (phoneZone instanceof Error) throw phoneZone;
    return { ...real.call(this), timeZone: phoneZone };
  });
});
afterEach(() => {
  stop();
  resetDisplayTimeZone();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const SENT = new Date("2026-12-25T08:18:00Z");
const NOW = new Date("2026-12-25T08:20:00Z");

describe("the phone's zone", () => {
  it("is used from the first label, and never the server's", () => {
    phoneZone = "Europe/Athens";
    stop = startPhoneTimeZone();
    expect(messageTimeParts(SENT, NOW)).toEqual({ day: null, time: "10:18" });
    expect(formatDayDivider(SENT, NOW)).toBe("Today, 10:18");
  });

  it("is read again when the app comes back to the front", () => {
    stop = startPhoneTimeZone();
    expect(messageTimeParts(SENT, NOW).time).toBe("03:18");
    phoneZone = "Europe/Athens";
    app.listener!("background");
    expect(messageTimeParts(SENT, NOW).time).toBe("03:18");
    app.listener!("active");
    expect(messageTimeParts(SENT, NOW).time).toBe("10:18");
  });

  it("is noticed within half a minute while the app stays open", () => {
    stop = startPhoneTimeZone();
    phoneZone = "Europe/Athens";
    vi.advanceTimersByTime(30_000);
    expect(displayTimeZone()).toBe("Europe/Athens");
  });

  it("falls back to London when it cannot be read, and keeps the last known one after that", () => {
    phoneZone = new Error("no zone");
    stop = startPhoneTimeZone();
    expect(displayTimeZone()).toBe("Europe/London");
    phoneZone = "Europe/Athens";
    app.listener!("active");
    phoneZone = new Error("no zone");
    app.listener!("active");
    expect(displayTimeZone()).toBe("Europe/Athens");
  });

  it("stops looking when stopped", () => {
    stop = startPhoneTimeZone();
    stop();
    phoneZone = "Europe/Athens";
    vi.advanceTimersByTime(120_000);
    expect(app.listener).toBeNull();
    expect(displayTimeZone()).toBe("America/New_York");
  });
});
