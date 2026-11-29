import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { untilSocketEnds, watchSocket, type InboundFrames } from "./socketWatchdog";

// Fake time: vi.useFakeTimers fakes Date, and the watchdog reads it through this.
const clock = vi.fn(() => Date.now());

/** A probe the test answers by hand, and the socket's frame counter. */
const rig = () => {
  const probes: Array<{ readonly answer: () => void; readonly fail: () => void }> = [];
  const probe = () =>
    new Promise<void>((resolve, reject) => {
      probes.push({ answer: resolve, fail: () => reject(new Error("socket closed")) });
    });
  let count = 0;
  let lastAt = clock();
  const frames: InboundFrames = { count: () => count, lastAt: () => lastAt };
  const frame = () => {
    count += 1;
    lastAt = clock();
  };
  return { probes, probe, frames, frame };
};

/** Lets the watchdog's awaits run after a timer fired. */
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

const advance = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
};

const isDead = async (dead: Promise<void>) => {
  let done = false;
  void dead.then(() => {
    done = true;
  });
  await settle();
  return done;
};

describe("watchSocket", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("probes 4 s after connect, then 5 s after each answer", async () => {
    const { probes, probe, frames } = rig();
    const watchdog = watchSocket(probe, frames, clock);
    await advance(3_999);
    expect(probes).toHaveLength(0);
    await advance(1);
    expect(probes).toHaveLength(1);
    await advance(300);
    probes[0]?.answer();
    await settle();
    await advance(4_999);
    expect(probes).toHaveLength(1);
    await advance(1);
    expect(probes).toHaveLength(2);
    expect(await isDead(watchdog.dead)).toBe(false);
    watchdog.stop();
  });

  it("calls a socket dead when its probe fails", async () => {
    const { probes, probe, frames } = rig();
    const watchdog = watchSocket(probe, frames, clock);
    await advance(4_000);
    probes[0]?.fail();
    expect(await isDead(watchdog.dead)).toBe(true);
  });

  it("calls a silent socket dead 4 s after the probe, as before", async () => {
    const { probes, probe, frames } = rig();
    const watchdog = watchSocket(probe, frames, clock);
    await advance(4_000);
    expect(probes).toHaveLength(1);
    await advance(3_999);
    expect(await isDead(watchdog.dead)).toBe(false);
    await advance(1);
    expect(await isDead(watchdog.dead)).toBe(true);
  });

  it("without frame counts keeps the 4 s rule, frames or not", async () => {
    const { probes, probe } = rig();
    const watchdog = watchSocket(probe, null, clock);
    await advance(4_000);
    expect(probes).toHaveLength(1);
    await advance(4_000);
    expect(await isDead(watchdog.dead)).toBe(true);
  });

  it("waits for an answer queued behind a download while its parts keep arriving", async () => {
    const { probes, probe, frames, frame } = rig();
    const watchdog = watchSocket(probe, frames, clock);
    await advance(4_000);
    // A 1 MB backlog at 384 kbit/s: a 48 KB part about every second for 22 s.
    for (let second = 0; second < 22; second += 1) {
      await advance(1_000);
      frame();
    }
    expect(await isDead(watchdog.dead)).toBe(false);
    probes[0]?.answer();
    await settle();
    await advance(5_000);
    expect(probes).toHaveLength(2);
    // The next probe answers at once, and the plain rule holds again.
    probes[1]?.answer();
    await settle();
    expect(await isDead(watchdog.dead)).toBe(false);
    watchdog.stop();
  });

  it("calls it dead 15 s after the last frame when the download stops", async () => {
    const { probe, frames, frame } = rig();
    const watchdog = watchSocket(probe, frames, clock);
    await advance(4_000);
    await advance(2_000);
    frame();
    await advance(5_000);
    frame(); // the last one, 7 s after the probe
    await advance(14_999);
    expect(await isDead(watchdog.dead)).toBe(false);
    await advance(1);
    expect(await isDead(watchdog.dead)).toBe(true);
  });

  it("gives a probe at most 120 s, however busy the socket", async () => {
    const { probe, frames, frame } = rig();
    const watchdog = watchSocket(probe, frames, clock);
    await advance(4_000);
    for (let second = 0; second < 119; second += 1) {
      await advance(1_000);
      frame();
    }
    expect(await isDead(watchdog.dead)).toBe(false);
    await advance(1_000);
    expect(await isDead(watchdog.dead)).toBe(true);
  });

  it("stops probing once stopped, and is never dead after", async () => {
    const { probes, probe, frames } = rig();
    const watchdog = watchSocket(probe, frames, clock);
    await advance(4_000);
    expect(probes).toHaveLength(1);
    watchdog.stop();
    await advance(60_000);
    probes[0]?.fail();
    expect(probes).toHaveLength(1);
    expect(await isDead(watchdog.dead)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stopped before its first probe, it never probes", async () => {
    const { probes, probe, frames } = rig();
    const watchdog = watchSocket(probe, frames, clock);
    await advance(1_000);
    watchdog.stop();
    await advance(10_000);
    expect(probes).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stop clears its timers at once, mid-wait and before the first probe (1.67.73)", async () => {
    // The 1.67.72 tests counted timers only after advancing 60 s, when they had fired anyway.
    const waiting = rig();
    const mid = watchSocket(waiting.probe, waiting.frames, clock);
    await advance(4_000);
    expect(waiting.probes).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    mid.stop();
    expect(vi.getTimerCount()).toBe(0);
    const early = watchSocket(rig().probe, rig().frames, clock);
    await advance(1_000);
    expect(vi.getTimerCount()).toBe(1);
    early.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("untilSocketEnds", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops the watchdog when the socket closes", async () => {
    const { probes, probe, frames } = rig();
    const watchdog = watchSocket(probe, frames, clock);
    let close = () => {};
    const closed = new Promise<void>((resolve) => {
      close = resolve;
    });
    const ended = untilSocketEnds(watchdog, [closed]);
    await advance(4_000);
    probes[0]?.answer();
    close();
    await ended;
    expect(vi.getTimerCount()).toBe(0);
    await advance(30_000);
    expect(probes).toHaveLength(1);
  });

  it("stops the watchdog when the wait itself fails (1.67.73: it kept probing a dead session)", async () => {
    const { probes, probe, frames } = rig();
    const watchdog = watchSocket(probe, frames, clock);
    let fail = (_cause: Error) => {};
    const closed = new Promise<void>((_resolve, reject) => {
      fail = reject;
    });
    const ended = untilSocketEnds(watchdog, [closed]);
    const outcome = ended.then(
      () => "resolved",
      (cause: Error) => cause.message,
    );
    fail(new Error("close failed"));
    expect(await outcome).toBe("close failed");
    expect(vi.getTimerCount()).toBe(0);
    await advance(30_000);
    expect(probes).toHaveLength(0);
  });

  it("returns when the watchdog calls the socket dead", async () => {
    const { probes, probe, frames } = rig();
    const watchdog = watchSocket(probe, frames, clock);
    const ended = untilSocketEnds(watchdog, [new Promise<void>(() => {})]);
    await advance(4_000);
    probes[0]?.fail();
    await settle();
    await ended;
    expect(vi.getTimerCount()).toBe(0);
  });
});
