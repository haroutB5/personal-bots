import { describe, expect, it } from "vite-plus/test";

import { historyFitsOnScreen, invertedHistoryViewport } from "./historyAutoLoad";

describe("invertedHistoryViewport", () => {
  it("measures from the oldest end: the newest message is the bottom of the content", () => {
    const at = (offsetFromNewest: number) =>
      invertedHistoryViewport({ offsetFromNewest, viewportSize: 800, contentSize: 5000 }, 1, false);
    expect(at(0).scrollOffset).toBe(4200);
    expect(at(4200).scrollOffset).toBe(0);
    expect(at(1000).scrollOffset).toBe(3200);
  });

  it("clamps overscroll at either end", () => {
    const at = (offsetFromNewest: number) =>
      invertedHistoryViewport({ offsetFromNewest, viewportSize: 800, contentSize: 5000 }, 1, false);
    expect(at(-60).scrollOffset).toBe(4200);
    expect(at(4500).scrollOffset).toBe(0);
  });

  it("a page added above keeps the offset from the newest end, so the oldest-end offset grows by the page", () => {
    const before = invertedHistoryViewport(
      { offsetFromNewest: 4000, viewportSize: 800, contentSize: 5000 },
      1,
      false,
    );
    const after = invertedHistoryViewport(
      { offsetFromNewest: 4000, viewportSize: 800, contentSize: 5600 },
      2,
      false,
    );
    expect(after.scrollOffset - before.scrollOffset).toBe(600);
  });

  it("passes through size, time and suppression", () => {
    expect(
      invertedHistoryViewport(
        { offsetFromNewest: 0, viewportSize: 300, contentSize: 200 },
        42,
        true,
      ),
    ).toEqual({
      scrollOffset: 0,
      viewportSize: 300,
      contentSize: 200,
      timestampMs: 42,
      suppressed: true,
    });
  });
});

describe("historyFitsOnScreen", () => {
  it("is true only when measured content fits in a measured viewport", () => {
    expect(historyFitsOnScreen({ offsetFromNewest: 0, viewportSize: 785, contentSize: 400 })).toBe(
      true,
    );
    expect(historyFitsOnScreen({ offsetFromNewest: 0, viewportSize: 785, contentSize: 786 })).toBe(
      true,
    );
    expect(historyFitsOnScreen({ offsetFromNewest: 0, viewportSize: 785, contentSize: 900 })).toBe(
      false,
    );
    expect(historyFitsOnScreen({ offsetFromNewest: 0, viewportSize: 0, contentSize: 400 })).toBe(
      false,
    );
    expect(historyFitsOnScreen({ offsetFromNewest: 0, viewportSize: 785, contentSize: 0 })).toBe(
      false,
    );
  });
});
