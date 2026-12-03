import { describe, expect, it } from "vite-plus/test";

import { PROOF_EVERY_MS, startLaptopProof } from "./laptopProof";

function harness(on = true) {
  let listener: (() => void) | null = null;
  const clock = { now: 1_000_000 };
  const state = { on, reports: 0 };
  const stop = startLaptopProof({
    subscribeFrames: (next) => {
      listener = next;
      return () => {
        listener = null;
      };
    },
    report: () => {
      state.reports += 1;
    },
    isOn: () => state.on,
    now: () => clock.now,
  });
  return {
    frame: () => listener?.(),
    advance: (ms: number) => {
      clock.now += ms;
    },
    hasListener: () => listener !== null,
    stop,
    state,
  };
}

describe("laptop proof", () => {
  it("reports on the first frame, then at most once a minute while frames keep coming", () => {
    const h = harness();
    h.frame();
    expect(h.state.reports).toBe(1);
    for (let i = 0; i < 20; i += 1) {
      h.advance(5_000);
      h.frame();
    }
    // 100 s of frames every 5 s: the first report, then one a minute later.
    expect(h.state.reports).toBe(2);
  });

  it("reports nothing while no frame arrives, however long (a hung laptop sends none)", () => {
    const h = harness();
    h.frame();
    h.advance(30 * PROOF_EVERY_MS);
    expect(h.state.reports).toBe(1);
    h.frame();
    expect(h.state.reports).toBe(2);
  });

  it("reports nothing with the android-laptop-watch-proof switch off", () => {
    const h = harness(false);
    h.frame();
    h.advance(PROOF_EVERY_MS);
    h.frame();
    expect(h.state.reports).toBe(0);
    h.state.on = true;
    h.frame();
    expect(h.state.reports).toBe(1);
  });

  it("reports again after the wall clock is set back", () => {
    const h = harness();
    h.frame();
    h.advance(-3_600_000);
    h.frame();
    expect(h.state.reports).toBe(2);
  });

  it("keeps working when native refuses a report", () => {
    let listener: (() => void) | null = null;
    let calls = 0;
    startLaptopProof({
      subscribeFrames: (next) => {
        listener = next;
        return () => undefined;
      },
      report: () => {
        calls += 1;
        throw new Error("no native module");
      },
      isOn: () => true,
      now: () => calls * PROOF_EVERY_MS,
    });
    const frame = () => (listener as (() => void) | null)?.();
    expect(frame).not.toThrow();
    expect(frame).not.toThrow();
    expect(calls).toBe(2);
  });

  it("stops listening when stopped", () => {
    const h = harness();
    h.stop();
    expect(h.hasListener()).toBe(false);
  });
});
