import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { batchedRepliesClock } from "./useBatchedReplies";

afterEach(() => {
  vi.restoreAllMocks();
});

// Review of 96f7c6884cd0 (item 6): the quiet wait is timed on the monotonic clock, so a
// wall clock set back cannot keep a quiet turn's text hidden.
describe("the quiet-turn clock", () => {
  it("runs on performance.now(), whatever the wall clock does", () => {
    let monotonic = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => monotonic);
    const wall = vi.spyOn(Date, "now").mockReturnValue(5_000_000);
    const projection = {};
    expect(batchedRepliesClock(projection, 1_000)).toEqual({ nowMs: 1_000, lastEventAtMs: 1_000 });
    // An hour back on the wall clock, 90 s on: the wait is over.
    wall.mockReturnValue(5_000_000 - 3_600_000);
    monotonic += 90_000;
    expect(batchedRepliesClock(projection, monotonic)).toEqual({
      nowMs: 91_000,
      lastEventAtMs: 1_000,
    });
  });

  it("dates each projection once, when this phone first saw it", () => {
    let monotonic = 50;
    vi.spyOn(performance, "now").mockImplementation(() => monotonic);
    const first = {};
    expect(batchedRepliesClock(first, 0).lastEventAtMs).toBe(50);
    monotonic = 900;
    expect(batchedRepliesClock(first, 0).lastEventAtMs).toBe(50);
    expect(batchedRepliesClock({}, 0).lastEventAtMs).toBe(900);
    expect(batchedRepliesClock(null, 10)).toEqual({ nowMs: 10, lastEventAtMs: 0 });
  });
});
