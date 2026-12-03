import { describe, expect, it } from "vite-plus/test";

import {
  BACKGROUND_GRACE_MS,
  createBackgroundSuspend,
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
  return { log, policy, advance, state };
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

  it("closes the socket on the first frame after the grace window, once", () => {
    const { log, policy, advance } = harness();
    policy.appState("background");
    advance(BACKGROUND_GRACE_MS);
    policy.activity();
    policy.activity();
    advance(BACKGROUND_GRACE_MS);
    policy.activity();
    expect(log).toEqual(["suspend"]);
    expect(policy.isSuspended()).toBe(true);
  });

  it("does nothing in the background until a frame arrives (Android stops JS timers there)", () => {
    const { log, policy, advance } = harness();
    policy.appState("background");
    advance(10 * BACKGROUND_GRACE_MS);
    expect(log).toEqual([]);
    policy.activity();
    expect(log).toEqual(["suspend"]);
  });

  it("reopens at once when the app comes back, and only then", () => {
    const { log, policy, advance } = harness();
    policy.appState("background");
    advance(BACKGROUND_GRACE_MS);
    policy.activity();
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
    const { log, policy, advance, state } = harness({ hold: "voice-call" });
    policy.appState("background");
    advance(5 * BACKGROUND_GRACE_MS);
    policy.activity();
    expect(log).toEqual([]);
    expect(policy.lastHold()).toBe("voice-call");
    state.hold = null;
    policy.activity();
    expect(log).toEqual(["suspend"]);
  });

  it("keeps the socket while a message is still being sent", () => {
    const { log, policy, advance, state } = harness({ hold: "outbox" });
    policy.appState("background");
    advance(BACKGROUND_GRACE_MS);
    policy.activity();
    expect(log).toEqual([]);
    expect(policy.lastHold()).toBe("outbox");
    // The send's own answer is a frame: once the outbox is empty, that frame closes it.
    state.hold = null;
    policy.activity();
    expect(log).toEqual(["suspend"]);
  });

  it("keeps the old behaviour with the android-background-suspend switch off", () => {
    const { log, policy, advance, state } = harness({ on: false });
    policy.appState("background");
    advance(10 * BACKGROUND_GRACE_MS);
    policy.activity();
    expect(log).toEqual([]);
    state.on = true;
    policy.activity();
    expect(log).toEqual(["suspend"]);
  });

  it("starts the window at the first non-active state, not a later one", () => {
    const { log, policy, advance } = harness();
    policy.appState("inactive");
    advance(BACKGROUND_GRACE_MS / 2);
    policy.appState("background");
    advance(BACKGROUND_GRACE_MS / 2);
    policy.activity();
    expect(log).toEqual(["suspend"]);
  });

  it("starts in the background when the session comes up there", () => {
    const { log, policy, advance } = harness();
    policy.appState("background");
    advance(BACKGROUND_GRACE_MS);
    policy.activity();
    policy.appState("active");
    expect(log).toEqual(["suspend", "resume"]);
  });
});
