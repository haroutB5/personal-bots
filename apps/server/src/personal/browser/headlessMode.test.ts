// @effect-diagnostics nodeBuiltinImport:off - the test writes a temp profile/lock; there is no Effect file API in a unit test.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  BROWSER_HEADED_ENV,
  BROWSER_HEADLESS_ENV,
  browserModePinned,
  describeLaunchFailure,
  DESKTOP_SESSION_WAIT_MS,
  discoverGraphicalSession,
  type GraphicalSession,
  hasGraphicalSession,
  NO_DESKTOP_SESSION_MESSAGE,
  resolveBrowserHeadless,
  waitForGraphicalSession,
} from "./headlessMode.ts";

const roots: string[] = [];

/** A fake XDG_RUNTIME_DIR: sockets are plain files, which is all the lookup reads. */
const runtimeDir = (entries: ReadonlyArray<string> = []) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hbots-session-"));
  roots.push(dir);
  for (const entry of entries) {
    const full = NodePath.join(dir, entry);
    NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
    NodeFS.writeFileSync(full, "");
  }
  return dir;
};

afterEach(() => {
  for (const dir of roots.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

describe("shared browser headless mode", () => {
  it("never runs headless on its own: a Linux server with no display stays headed (sites block headless)", () => {
    expect(resolveBrowserHeadless({})).toBe(false);
    expect(resolveBrowserHeadless({ DISPLAY: "  " })).toBe(false);
    expect(resolveBrowserHeadless({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBe(false);
  });

  it("stays headed with a graphical session", () => {
    expect(resolveBrowserHeadless({ DISPLAY: ":0" })).toBe(false);
    expect(resolveBrowserHeadless({ WAYLAND_DISPLAY: "wayland-1" })).toBe(false);
  });

  it("honours the explicit switches, and knows when the mode is pinned", () => {
    expect(resolveBrowserHeadless({ [BROWSER_HEADLESS_ENV]: "1", DISPLAY: ":0" })).toBe(true);
    expect(resolveBrowserHeadless({ [BROWSER_HEADLESS_ENV]: "true" })).toBe(true);
    expect(resolveBrowserHeadless({ [BROWSER_HEADLESS_ENV]: "0" })).toBe(false);
    expect(resolveBrowserHeadless({ [BROWSER_HEADED_ENV]: "1" })).toBe(false);
    expect(resolveBrowserHeadless({ [BROWSER_HEADLESS_ENV]: "1", [BROWSER_HEADED_ENV]: "1" })).toBe(
      true,
    );
    expect(browserModePinned({})).toBe(false);
    expect(browserModePinned({ [BROWSER_HEADED_ENV]: "1" })).toBe(true);
  });

  it("reads a graphical session from either variable only", () => {
    expect(hasGraphicalSession({ DISPLAY: ":0" })).toBe(true);
    expect(hasGraphicalSession({ WAYLAND_DISPLAY: "wayland-1" })).toBe(true);
    expect(hasGraphicalSession({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBe(false);
  });
});

describe("graphical session discovery at launch", () => {
  it("finds the wayland socket, Hyprland instance and user bus a boot-started service lacks", () => {
    const dir = runtimeDir(["wayland-1", "hypr/abc123/.socket.sock", "bus"]);
    const session = discoverGraphicalSession(
      { XDG_RUNTIME_DIR: dir },
      { platform: "linux", runtimeDir: dir },
    );
    expect(session.available).toBe(true);
    expect(session.env.WAYLAND_DISPLAY).toBe("wayland-1");
    expect(session.env.HYPRLAND_INSTANCE_SIGNATURE).toBe("abc123");
    expect(session.env.DBUS_SESSION_BUS_ADDRESS).toBe(`unix:path=${dir}/bus`);
    expect(session.detail).toContain("wayland-1");
  });

  it("prefers wayland-0 and keeps variables the service already had", () => {
    const dir = runtimeDir(["wayland-1", "wayland-0"]);
    const session = discoverGraphicalSession(
      { XDG_RUNTIME_DIR: dir, HYPRLAND_INSTANCE_SIGNATURE: "given" },
      { platform: "linux", runtimeDir: dir },
    );
    expect(session.env.WAYLAND_DISPLAY).toBe("wayland-0");
    expect(session.env.HYPRLAND_INSTANCE_SIGNATURE).toBe("given");
  });

  it("reports no session on an empty runtime directory, so the launch waits for one", () => {
    const dir = runtimeDir();
    const session = discoverGraphicalSession(
      { XDG_RUNTIME_DIR: dir },
      { platform: "linux", runtimeDir: dir },
    );
    expect(session.available).toBe(false);
    expect(session.detail).toContain("no graphical session");
  });

  it("keeps a wayland name whose socket is not there from counting as a session", () => {
    const dir = runtimeDir();
    const session = discoverGraphicalSession(
      { XDG_RUNTIME_DIR: dir, WAYLAND_DISPLAY: "wayland-9" },
      { platform: "linux", runtimeDir: dir },
    );
    expect(session.available).toBe(false);
  });
});

describe("waiting for the desktop session", () => {
  const NONE: GraphicalSession = {
    available: false,
    env: {},
    detail: "no graphical session found",
  };
  const UP: GraphicalSession = {
    available: true,
    env: { WAYLAND_DISPLAY: "wayland-1" },
    detail: "wayland wayland-1",
  };

  const fakeClock = () => {
    const clock = { t: 1_000 };
    return {
      clock,
      now: () => clock.t,
      sleep: async (ms: number) => {
        clock.t += ms;
      },
    };
  };

  it("returns at once when the session is already there", async () => {
    const { now, sleep } = fakeClock();
    let looks = 0;
    const session = await waitForGraphicalSession(
      {},
      {
        discover: () => {
          looks += 1;
          return UP;
        },
        sleep,
        now,
      },
    );
    expect(session).toBe(UP);
    expect(looks).toBe(1);
  });

  it("picks up the session as soon as Hyprland comes up during the wait", async () => {
    const { clock, now, sleep } = fakeClock();
    const session = await waitForGraphicalSession(
      {},
      {
        discover: () => (clock.t >= 3_000 ? UP : NONE),
        sleep,
        now,
        pollMs: 500,
        timeoutMs: 20_000,
      },
    );
    expect(session.available).toBe(true);
    expect(clock.t).toBe(3_000);
  });

  it("gives up at the deadline and never waits longer (no hang)", async () => {
    const { clock, now, sleep } = fakeClock();
    let looks = 0;
    const session = await waitForGraphicalSession(
      {},
      {
        discover: () => {
          looks += 1;
          return NONE;
        },
        sleep,
        now,
        pollMs: 700,
        timeoutMs: 2_000,
      },
    );
    expect(session.available).toBe(false);
    expect(clock.t).toBe(3_000);
    expect(looks).toBe(4);
  });

  it("has a bounded default and a plain, retryable message", () => {
    expect(DESKTOP_SESSION_WAIT_MS).toBeGreaterThan(0);
    expect(DESKTOP_SESSION_WAIT_MS).toBeLessThanOrEqual(30_000);
    expect(NO_DESKTOP_SESSION_MESSAGE).toContain("Try again");
    expect(NO_DESKTOP_SESSION_MESSAGE).not.toMatch(/headless/i);
  });
});

describe("launch failure message", () => {
  it("names the missing session instead of Chrome's wrapper text", () => {
    const detail = describeLaunchFailure(
      "browserType.launchPersistentContext: Target page, context or browser has been closed\nLooks like you launched a headed browser without having a XServer running.",
    );
    expect(detail).toContain("graphical session");
    expect(detail).toContain("T3CODE_PERSONAL_BROWSER_HEADLESS");
  });

  it("keeps the first line for any other failure", () => {
    expect(describeLaunchFailure("boom\nsecond line")).toBe("Chrome failed to start: boom");
  });
});
