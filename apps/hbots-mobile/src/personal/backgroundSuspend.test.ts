import { describe, expect, it } from "vite-plus/test";

import {
  ARM_EXPIRES_MS,
  BACKGROUND_GRACE_MS,
  createBackgroundSuspend,
  SUSPEND_CONFIRM_MS,
  type BackgroundHold,
} from "./backgroundSuspend";

function harness(options: { on?: boolean; hold?: BackgroundHold | null } = {}) {
  const log: Array<string> = [];
  const clock = { now: 1_000_000 };
  const state = { on: options.on ?? true, hold: options.hold ?? null };
  const policy = createBackgroundSuspend({
    now: () => clock.now,
    isOn: () => state.on,
    hold: () => state.hold,
    suspend: () => log.push("suspend"),
    resume: () => log.push("resume"),
  });
  const advance = (ms: number) => {
    clock.now += ms;
  };
  /** Frames that keep arriving: one arms the close, one a confirm window later does it. */
  const frames = () => {
    policy.activity();
    advance(SUSPEND_CONFIRM_MS);
    policy.activity();
  };
  return { log, policy, advance, state, frames };
}

describe("background socket suspension", () => {
  it("leaves the socket alone on a quick switch away and back inside the grace window", () => {
    const { log, policy, advance } = harness();
    policy.appState("active");
    policy.appState("background");
    advance(BACKGROUND_GRACE_MS - 1);
    policy.activity();
    policy.appState("active");
    advance(5 * BACKGROUND_GRACE_MS);
    policy.activity();
    expect(log).toEqual([]);
    expect(policy.isSuspended()).toBe(false);
  });

  it("restarts the grace window on every trip to the background", () => {
    const { log, policy, advance } = harness();
    policy.appState("background");
    advance(BACKGROUND_GRACE_MS - 1_000);
    policy.appState("active");
    policy.appState("background");
    advance(BACKGROUND_GRACE_MS - 1_000);
    policy.activity();
    expect(log).toEqual([]);
  });

  it("closes the socket once frames keep coming a second past the grace window, once", () => {
    const { log, policy, advance } = harness();
    policy.appState("background");
    advance(BACKGROUND_GRACE_MS);
    policy.activity();
    expect(log).toEqual([]);
    advance(SUSPEND_CONFIRM_MS - 1);
    policy.activity();
    expect(log).toEqual([]);
    advance(1);
    policy.activity();
    policy.activity();
    advance(BACKGROUND_GRACE_MS);
    policy.activity();
    expect(log).toEqual(["suspend"]);
    expect(policy.isSuspended()).toBe(true);
  });

  it("does nothing in the background until frames arrive (Android stops JS timers there)", () => {
    const { log, policy, advance, frames } = harness();
    policy.appState("background");
    advance(10 * BACKGROUND_GRACE_MS);
    expect(log).toEqual([]);
    frames();
    expect(log).toEqual(["suspend"]);
  });

  it("keeps the socket when held-back frames land just before the app is back on screen", () => {
    // Android thaws the app and its network first: a burst of frames, then "active".
    const { log, policy, advance } = harness();
    policy.appState("background");
    advance(5 * BACKGROUND_GRACE_MS);
    for (let i = 0; i < 50; i += 1) policy.activity();
    advance(200);
    policy.appState("active");
    advance(SUSPEND_CONFIRM_MS);
    policy.activity();
    expect(log).toEqual([]);
    // The next trip to the background starts clean: no close armed from the last one.
    policy.appState("background");
    advance(BACKGROUND_GRACE_MS);
    policy.activity();
    expect(log).toEqual([]);
  });

  it("arms again, not closes, when the last arming is stale (a cached app thawed for a push)", () => {
    const { log, policy, advance } = harness();
    policy.appState("background");
    advance(BACKGROUND_GRACE_MS);
    // A lone frame while Android lets the app run for a moment, then it is frozen again.
    policy.activity();
    advance(5 * 60_000);
    // The owner taps a notification: held-back frames, then "active".
    for (let i = 0; i < 50; i += 1) policy.activity();
    advance(300);
    policy.appState("active");
    expect(log).toEqual([]);
  });

  it("closes once frames keep coming after a stale arming", () => {
    const { log, policy, advance } = harness();
    policy.appState("background");
    advance(BACKGROUND_GRACE_MS);
    policy.activity();
    advance(ARM_EXPIRES_MS + 1);
    policy.activity();
    expect(log).toEqual([]);
    advance(SUSPEND_CONFIRM_MS);
    policy.activity();
    expect(log).toEqual(["suspend"]);
  });

  it("reopens at once when the app comes back, and only then", () => {
    const { log, policy, advance, frames } = harness();
    policy.appState("background");
    advance(BACKGROUND_GRACE_MS);
    frames();
    policy.appState("background");
    expect(log).toEqual(["suspend"]);
    policy.appState("active");
    policy.appState("active");
    expect(log).toEqual(["suspend", "resume"]);
    expect(policy.isSuspended()).toBe(false);
  });

  it("never closes on screen, however long the frames keep coming", () => {
    const { log, policy, advance } = harness();
    policy.appState("active");
    for (let i = 0; i < 100; i += 1) {
      advance(BACKGROUND_GRACE_MS);
      policy.activity();
    }
    expect(log).toEqual([]);
  });

  it("keeps the socket while a voice call needs it, and closes once the call is over", () => {
    const { log, policy, advance, state, frames } = harness({ hold: "voice-call" });
    policy.appState("background");
    advance(5 * BACKGROUND_GRACE_MS);
    frames();
    frames();
    expect(log).toEqual([]);
    expect(policy.lastHold()).toBe("voice-call");
    state.hold = null;
    frames();
    expect(log).toEqual(["suspend"]);
  });

  it("keeps the socket while a message is still being sent", () => {
    const { log, policy, advance, state, frames } = harness({ hold: "outbox" });
    policy.appState("background");
    advance(BACKGROUND_GRACE_MS);
    frames();
    expect(log).toEqual([]);
    expect(policy.lastHold()).toBe("outbox");
    // Once the outbox is empty, the frames after the send's own answer close it.
    state.hold = null;
    frames();
    expect(log).toEqual(["suspend"]);
  });

  it("keeps the old behaviour with the android-background-suspend switch off", () => {
    const { log, policy, advance, state, frames } = harness({ on: false });
    policy.appState("background");
    advance(10 * BACKGROUND_GRACE_MS);
    frames();
    expect(log).toEqual([]);
    state.on = true;
    frames();
    expect(log).toEqual(["suspend"]);
  });

  it("starts the window at the first non-active state, not a later one", () => {
    const { log, policy, advance, frames } = harness();
    policy.appState("inactive");
    advance(BACKGROUND_GRACE_MS / 2);
    policy.appState("background");
    advance(BACKGROUND_GRACE_MS / 2);
    frames();
    expect(log).toEqual(["suspend"]);
  });

  it("starts in the background when the session comes up there", () => {
    const { log, policy, advance, frames } = harness();
    policy.appState("background");
    advance(BACKGROUND_GRACE_MS);
    frames();
    policy.appState("active");
    expect(log).toEqual(["suspend", "resume"]);
  });

  it("a hold that starts while the close is armed disarms it", () => {
    const { log, policy, advance, state } = harness();
    policy.appState("background");
    advance(BACKGROUND_GRACE_MS);
    policy.activity();
    state.hold = "outbox";
    advance(SUSPEND_CONFIRM_MS);
    policy.activity();
    state.hold = null;
    policy.activity();
    expect(log).toEqual([]);
    advance(SUSPEND_CONFIRM_MS);
    policy.activity();
    expect(log).toEqual(["suspend"]);
  });
});
