import type { DriverState, SourceDriver } from "@hbots/personal-client/computer/computerDrivers";
import { resolveSource } from "@hbots/personal-client/computer/computerSource";
import { describe, expect, it } from "vite-plus/test";

import {
  DESKTOP_CONTROL_OFF,
  desktopBarView,
  desktopControlMayStay,
  desktopControlStep,
  desktopTakeConfirm,
  followBotHint,
  followTarget,
  type DesktopControl,
  type DesktopControlEvent,
} from "./computerScreenModel";

function driver(
  source: "browser" | "desktop",
  state: DriverState,
  overrides: Partial<SourceDriver> = {},
): SourceDriver {
  return { source, state, botId: null, botName: null, threadId: null, since: null, ...overrides };
}

const off: DesktopControl = DESKTOP_CONTROL_OFF;
const taking: DesktopControl = { kind: "taking" };
const on: DesktopControl = { kind: "on" };

describe("desktopControlStep", () => {
  const run = (state: DesktopControl, ...events: DesktopControlEvent[]) =>
    events.reduce(desktopControlStep, state);

  it("takes, is granted, and hands back", () => {
    expect(run(off, { kind: "take" })).toEqual(taking);
    expect(run(off, { kind: "take" }, { kind: "server", on: true })).toEqual(on);
    expect(run(on, { kind: "handBack" })).toEqual(off);
  });

  it("ends control when the PC says so: idle, Esc at the PC, another device, locked", () => {
    expect(run(on, { kind: "server", on: false, detail: "Remote control ended" })).toEqual(off);
    expect(run(taking, { kind: "server", on: false, detail: "The PC is locked" })).toEqual(off);
  });

  it("ignores a grant that arrives after the owner handed back", () => {
    expect(run(off, { kind: "server", on: true })).toEqual(off);
  });

  it("does not take back control by itself after the connection drops", () => {
    expect(run(on, { kind: "dropped" })).toEqual(off);
  });

  it("keeps asking when a take was still in flight as the socket dropped", () => {
    expect(run(taking, { kind: "dropped" })).toEqual(taking);
  });

  it("lets go when the desktop leaves the screen", () => {
    expect(run(on, { kind: "leave" })).toEqual(off);
    expect(run(taking, { kind: "leave" })).toEqual(off);
  });

  it("does not restart a take that is already asked or granted", () => {
    expect(run(on, { kind: "take" })).toEqual(on);
    expect(run(taking, { kind: "take" })).toEqual(taking);
  });
});

describe("desktopControlMayStay", () => {
  const here = {
    focused: true,
    appActive: true,
    inPip: false,
    desktopAvailable: true,
    desktopOnScreen: true,
  };

  it("stays only while the desktop is on screen in the open app", () => {
    expect(desktopControlMayStay(here)).toBe(true);
    expect(desktopControlMayStay({ ...here, focused: false })).toBe(false);
    expect(desktopControlMayStay({ ...here, appActive: false })).toBe(false);
    expect(desktopControlMayStay({ ...here, inPip: true })).toBe(false);
    expect(desktopControlMayStay({ ...here, desktopAvailable: false })).toBe(false);
    expect(desktopControlMayStay({ ...here, desktopOnScreen: false })).toBe(false);
  });
});

describe("desktopTakeConfirm", () => {
  it("asks before taking the PC from a bot that is using it", () => {
    expect(desktopTakeConfirm(driver("desktop", "using", { botName: "Ada" }))).toEqual({
      title: "Take the desktop?",
      message:
        "Ada is using the desktop. Taking control stops it, and its task is told you took over.",
    });
  });

  it("takes straight away when nobody is using it", () => {
    expect(desktopTakeConfirm(driver("desktop", "none"))).toBeNull();
    expect(desktopTakeConfirm(driver("desktop", "you"))).toBeNull();
  });
});

describe("desktopBarView", () => {
  it("offers Take control under a watched desktop, with the focused window", () => {
    expect(desktopBarView({ control: off, focusedTitle: "Terminal", takeDisabled: false })).toEqual(
      {
        text: "Terminal",
        action: "take",
        actionLabel: "Take control",
        actionDisabled: false,
      },
    );
    expect(desktopBarView({ control: off, focusedTitle: null, takeDisabled: true }).text).toBe(
      "Desktop",
    );
  });

  it("lets a pending take be cancelled and a granted one handed back", () => {
    expect(desktopBarView({ control: taking, focusedTitle: "x", takeDisabled: false })).toEqual({
      text: "Taking control…",
      action: "cancel",
      actionLabel: "Cancel",
      actionDisabled: false,
    });
    expect(desktopBarView({ control: on, focusedTitle: "Files", takeDisabled: true })).toEqual({
      text: "You · Files",
      action: "handBack",
      actionLabel: "Hand back",
      actionDisabled: false,
    });
  });
});

describe("Follow bot", () => {
  const ada = driver("desktop", "using", { botName: "Ada", since: 5_000 });
  const bob = driver("browser", "using", { botName: "Bob", since: 1_000 });

  it("follows nobody when no bot is working, even after an old step", () => {
    expect(
      followTarget({
        browserDriver: driver("browser", "idle", { botName: "Bob" }),
        desktopDriver: driver("desktop", "none"),
        lastAction: { source: "browser", at: 10, botName: "Bob" },
      }),
    ).toBeNull();
  });

  it("follows the bot using a source now", () => {
    expect(
      followTarget({
        browserDriver: driver("browser", "none"),
        desktopDriver: ada,
        lastAction: { source: "browser", at: 10, botName: "Bob" },
      }),
    ).toEqual({ source: "desktop", at: 5_000, botName: "Ada" });
  });

  it("with bots on both, follows the one that acted last", () => {
    expect(
      followTarget({
        browserDriver: bob,
        desktopDriver: ada,
        lastAction: { source: "browser", at: 9_000, botName: "Bob" },
      }),
    ).toEqual({ source: "browser", at: 9_000, botName: "Bob" });
  });

  it("switches at once when turned on, with no tap grace", () => {
    const target = followTarget({
      browserDriver: driver("browser", "none"),
      desktopDriver: ada,
      lastAction: null,
    });
    expect(
      resolveSource({
        prefs: { auto: true, pinned: "browser" },
        current: "browser",
        helpOpen: false,
        controlSource: null,
        lastBotAction: target,
        lastTapAt: null,
        now: 6_000,
        desktopAvailable: true,
      }),
    ).toBe("desktop");
  });

  it("stays where it is when on and nobody is working", () => {
    expect(
      resolveSource({
        prefs: { auto: true, pinned: "browser" },
        current: "desktop",
        helpOpen: false,
        controlSource: null,
        lastBotAction: null,
        lastTapAt: null,
        now: 6_000,
        desktopAvailable: true,
      }),
    ).toBe("desktop");
  });

  it("says in one line what it does now", () => {
    const prefsOn = { auto: true, pinned: "browser" } as const;
    expect(
      followBotHint({ prefs: prefsOn, shown: "browser", target: null, inControl: false }),
    ).toBe("No bot is working. Switches when one starts.");
    expect(
      followBotHint({
        prefs: prefsOn,
        shown: "desktop",
        target: { source: "desktop", at: 1, botName: "Ada" },
        inControl: false,
      }),
    ).toBe("Following Ada on the desktop.");
    expect(followBotHint({ prefs: prefsOn, shown: "desktop", target: null, inControl: true })).toBe(
      "Stays here while you're in control.",
    );
    expect(
      followBotHint({
        prefs: { auto: false, pinned: "desktop" },
        shown: "desktop",
        target: { source: "browser", at: 1, botName: "Bob" },
        inControl: false,
      }),
    ).toBe("Pinned to the desktop. Turn on to follow the bot.");
  });

  it("keeps every hint short enough for one line at 360 px", () => {
    const hints = [
      followBotHint({
        prefs: { auto: true, pinned: "browser" },
        shown: "browser",
        target: null,
        inControl: false,
      }),
      followBotHint({
        prefs: { auto: false, pinned: "desktop" },
        shown: "desktop",
        target: null,
        inControl: false,
      }),
      followBotHint({
        prefs: { auto: true, pinned: "desktop" },
        shown: "desktop",
        target: null,
        inControl: true,
      }),
    ];
    for (const hint of hints) expect(hint.length).toBeLessThanOrEqual(52);
  });
});
