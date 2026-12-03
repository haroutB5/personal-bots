import { describe, expect, it } from "vite-plus/test";

import { PROOF_EVERY_MS, startLaptopProof } from "./laptopProof";

function harness(on = true) {
  let listener: ((connected: boolean) => void) | null = null;
  const timers = new Map<number, () => void>();
  let nextId = 1;
  let reports = 0;
  const state = { on };
  const stop = startLaptopProof({
    subscribeConnected: (next) => {
      listener = next;
      return () => {
        listener = null;
      };
    },
    report: () => {
      reports += 1;
    },
    isOn: () => state.on,
    setInterval: (run, ms) => {
      expect(ms).toBe(PROOF_EVERY_MS);
      const id = nextId++;
      timers.set(id, run);
      return id;
    },
    clearInterval: (id) => {
      timers.delete(id as number);
    },
  });
  return {
    connected: (value: boolean) => listener?.(value),
    tick: () => [...timers.values()].forEach((run) => run()),
    reports: () => reports,
    timers: () => timers.size,
    hasListener: () => listener !== null,
    stop,
    state,
  };
}

describe("laptop proof", () => {
  it("reports when the socket connects and every minute while it stays up", () => {
    const h = harness();
    h.connected(true);
    expect(h.reports()).toBe(1);
    h.tick();
    h.tick();
    expect(h.reports()).toBe(3);
    expect(h.timers()).toBe(1);
  });

  it("stops reporting when the socket drops, and starts again on the next connect", () => {
    const h = harness();
    h.connected(true);
    h.connected(false);
    expect(h.timers()).toBe(0);
    h.tick();
    expect(h.reports()).toBe(1);
    h.connected(true);
    expect(h.reports()).toBe(2);
    expect(h.timers()).toBe(1);
  });

  it("never reports a socket that is not up", () => {
    const h = harness();
    h.connected(false);
    h.tick();
    expect(h.reports()).toBe(0);
  });

  it("reports nothing with the android-laptop-watch-proof switch off", () => {
    const h = harness(false);
    h.connected(true);
    h.tick();
    expect(h.reports()).toBe(0);
  });

  it("keeps one timer when connected is said twice", () => {
    const h = harness();
    h.connected(true);
    h.connected(true);
    expect(h.timers()).toBe(1);
  });

  it("stops the timer and the subscription when stopped", () => {
    const h = harness();
    h.connected(true);
    h.stop();
    expect(h.timers()).toBe(0);
    expect(h.hasListener()).toBe(false);
  });
});
