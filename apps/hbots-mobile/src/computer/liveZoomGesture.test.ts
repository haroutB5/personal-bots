import { describe, expect, it } from "vite-plus/test";

import {
  DOUBLE_TAP_ZOOM,
  ZOOM_FIT,
  isZoomed,
  screenToFrame,
  type Zoom,
  type ZoomSpace,
} from "./liveZoom";
import { diffTouches, type DesktopTouch } from "./desktopGestures";
import { LiveZoomGesture, zoomTouchList, type ZoomTouch } from "./liveZoomGesture";

const space: ZoomSpace = {
  box: { width: 360, height: 700 },
  frame: { width: 360, height: 700 },
  align: "center",
};

function harness(watch: boolean) {
  let zoom: Zoom = ZOOM_FIT;
  let clock = 1000;
  const settled: Zoom[] = [];
  let applied = 0;
  const gesture = new LiveZoomGesture({
    watch,
    zoom: () => zoom,
    space: () => space,
    apply: (next) => {
      applied += 1;
      zoom = next;
    },
    settle: (next) => {
      settled.push(next);
      zoom = next;
    },
    now: () => clock,
  });
  const t = (id: number, x: number, y: number): ZoomTouch => ({ id, x, y });
  const tap = (x: number, y: number) => {
    gesture.touches([t(9, x, y)]);
    clock += 60;
    gesture.touches([]);
  };
  return {
    gesture,
    t,
    tap,
    advance: (ms: number) => {
      clock += ms;
    },
    zoom: () => zoom,
    setZoom: (next: Zoom) => {
      zoom = next;
    },
    settled,
    applied: () => applied,
  };
}

function pinchOut(h: ReturnType<typeof harness>) {
  h.gesture.touches([h.t(1, 150, 350)]);
  h.gesture.touches([h.t(1, 150, 350), h.t(2, 210, 350)]);
  h.gesture.touches([h.t(1, 120, 350), h.t(2, 240, 350)]);
  h.gesture.touches([h.t(1, 90, 350), h.t(2, 270, 350)]);
  h.gesture.touches([h.t(2, 270, 350)]);
  h.gesture.touches([]);
}

describe("LiveZoomGesture, watch mode", () => {
  it("pinches to zoom and settles once when the fingers lift", () => {
    const h = harness(true);
    pinchOut(h);
    expect(h.zoom().scale).toBeCloseTo(3, 3);
    expect(h.settled).toHaveLength(1);
    expect(h.applied()).toBeGreaterThan(0);
  });

  it("pans with one finger while zoomed", () => {
    const h = harness(true);
    pinchOut(h);
    const before = screenToFrame({ x: 180, y: 350 }, h.zoom(), space)!;
    h.gesture.touches([h.t(5, 200, 300)]);
    h.gesture.touches([h.t(5, 230, 330)]);
    h.gesture.touches([h.t(5, 260, 360)]);
    h.gesture.touches([]);
    const after = screenToFrame({ x: 240, y: 410 }, h.zoom(), space)!;
    expect(after.x).toBeCloseTo(before.x, 2);
    expect(after.y).toBeCloseTo(before.y, 2);
  });

  it("double tap zooms to 2.5x at the point, a second double tap goes back to fit", () => {
    const h = harness(true);
    h.tap(100, 200);
    h.advance(100);
    h.tap(104, 203);
    expect(h.zoom().scale).toBeCloseTo(DOUBLE_TAP_ZOOM, 3);
    const under = screenToFrame({ x: 100, y: 200 }, h.zoom(), space)!;
    expect(under.x).toBeCloseTo(100, 1);
    h.advance(800);
    h.tap(100, 200);
    h.advance(100);
    h.tap(100, 200);
    expect(h.zoom()).toEqual(ZOOM_FIT);
  });

  it("two slow taps or two far apart are not a double tap", () => {
    const h = harness(true);
    h.tap(100, 200);
    h.advance(600);
    h.tap(100, 200);
    expect(isZoomed(h.zoom())).toBe(false);
    h.advance(600);
    h.tap(100, 200);
    h.advance(80);
    h.tap(300, 600);
    expect(isZoomed(h.zoom())).toBe(false);
  });

  it("a one-finger drag at fit changes nothing", () => {
    const h = harness(true);
    h.gesture.touches([h.t(1, 100, 100)]);
    h.gesture.touches([h.t(1, 200, 300)]);
    h.gesture.touches([]);
    expect(h.zoom()).toEqual(ZOOM_FIT);
  });
});

describe("LiveZoomGesture, Take control", () => {
  it("never acts on one finger: those stay clicks, drags and scrolls on the laptop", () => {
    const h = harness(false);
    h.tap(100, 200);
    h.advance(100);
    h.tap(100, 200);
    expect(h.zoom()).toEqual(ZOOM_FIT);
    expect(h.settled).toHaveLength(0);
  });

  it("pinches with two fingers and stays a pinch until every finger lifts", () => {
    const h = harness(false);
    pinchOut(h);
    expect(h.zoom().scale).toBeCloseTo(3, 3);
    // The leftover finger after the pinch (touch 2 alone) did not pan.
    expect(h.settled).toHaveLength(1);
  });

  it("is active and pinching from the second finger to the last lift", () => {
    const h = harness(false);
    h.gesture.touches([h.t(1, 150, 350), h.t(2, 210, 350)]);
    expect(h.gesture.pinching).toBe(true);
    h.gesture.touches([h.t(2, 210, 350)]);
    expect(h.gesture.active).toBe(true);
    expect(h.gesture.pinching).toBe(true);
    h.gesture.touches([]);
    expect(h.gesture.active).toBe(false);
  });

  it("two-finger drag pans while zoomed", () => {
    const h = harness(false);
    pinchOut(h);
    const before = h.zoom();
    h.gesture.touches([h.t(3, 100, 300), h.t(4, 200, 300)]);
    h.gesture.touches([h.t(3, 70, 260), h.t(4, 170, 260)]);
    h.gesture.touches([]);
    expect(h.zoom().scale).toBeCloseTo(before.scale, 3);
    expect(h.zoom().x).toBeCloseTo(before.x - 30, 2);
    expect(h.zoom().y).toBeCloseTo(before.y - 40, 2);
  });

  it("cancel settles what was drawn and forgets the gesture", () => {
    const h = harness(false);
    h.gesture.touches([h.t(1, 150, 350), h.t(2, 210, 350)]);
    h.gesture.touches([h.t(1, 120, 350), h.t(2, 240, 350)]);
    h.gesture.cancel();
    expect(h.gesture.active).toBe(false);
    expect(h.settled).toHaveLength(1);
    expect(h.zoom().scale).toBeCloseTo(2, 3);
  });
});

describe("zoomTouchList", () => {
  const raw = (identifier: number, x: number) => ({ identifier, locationX: x, locationY: 50 });

  it("keeps every finger while they move", () => {
    expect(zoomTouchList([raw(0, 10), raw(1, 20)], [raw(1, 20)], "move")).toEqual([
      { id: 0, x: 10, y: 50 },
      { id: 1, x: 20, y: 50 },
    ]);
  });

  it("drops the lifted finger at an end even when React Native still lists it", () => {
    expect(zoomTouchList([raw(0, 10), raw(1, 20)], [raw(0, 10)], "end")).toEqual([
      { id: 1, x: 20, y: 50 },
    ]);
    expect(zoomTouchList([raw(1, 20)], [raw(0, 10)], "end")).toEqual([{ id: 1, x: 20, y: 50 }]);
  });

  it("has no fingers at a release, so a pinch settles and a tap counts", () => {
    expect(zoomTouchList([raw(1, 20)], [raw(1, 20)], "release")).toEqual([]);
    const h = harness(false);
    h.gesture.touches(zoomTouchList([raw(1, 150), raw(2, 210)], [raw(2, 210)], "move"));
    h.gesture.touches(zoomTouchList([raw(1, 90), raw(2, 270)], [raw(1, 90), raw(2, 270)], "move"));
    h.gesture.touches(zoomTouchList([raw(1, 90), raw(2, 270)], [raw(1, 90)], "end"));
    h.gesture.touches(zoomTouchList([raw(2, 270)], [raw(2, 270)], "release"));
    expect(h.gesture.active).toBe(false);
    expect(h.settled).toHaveLength(1);
    expect(h.zoom().scale).toBeCloseTo(3, 3);
  });
});

describe("LiveZoomGesture.rebase (a turn or the keyboard mid-gesture)", () => {
  it("carries a pinch on from the zoom drawn now: the next event does not jump", () => {
    const h = harness(false);
    h.gesture.touches([h.t(1, 150, 350), h.t(2, 210, 350)]);
    h.gesture.touches([h.t(1, 120, 350), h.t(2, 240, 350)]);
    const drawnNow = h.zoom();
    h.gesture.rebase();
    // The box changed: the same fingers now sit at other box points.
    h.gesture.touches([h.t(1, 60, 200), h.t(2, 180, 200)]);
    expect(h.zoom()).toEqual(drawnNow);
    expect(h.gesture.pinching).toBe(true);
    h.gesture.touches([h.t(1, 30, 200), h.t(2, 210, 200)]);
    expect(h.zoom().scale).toBeCloseTo(drawnNow.scale * 1.5, 3);
  });

  it("keeps a watch-mode pan a pan, never a tap", () => {
    const h = harness(true);
    h.setZoom({ scale: 2.5, x: -270, y: -525 });
    h.gesture.touches([h.t(1, 180, 350)]);
    h.gesture.touches([h.t(1, 140, 350)]);
    h.gesture.rebase();
    h.gesture.touches([h.t(1, 140, 350)]);
    h.gesture.touches([]);
    h.advance(100);
    h.tap(140, 350);
    // The second tap alone must not toggle the zoom back to fit.
    expect(h.zoom().scale).toBeCloseTo(2.5, 3);
  });
});

describe("desktop touches after a pinch (stale lifted finger)", () => {
  const raw = (identifier: number, x: number) => ({ identifier, locationX: x, locationY: 50 });
  function recorder() {
    const calls: string[] = [];
    return {
      calls,
      recognizer: {
        down: (touch: DesktopTouch) => calls.push(`down ${touch.id}`),
        move: (touch: DesktopTouch) => calls.push(`move ${touch.id}`),
        up: (touch: DesktopTouch) => calls.push(`up ${touch.id}`),
      },
    };
  }

  it("never turns the last finger's release into a new touch", () => {
    const { calls, recognizer } = recorder();
    // The pinch cleared the recognizer's fingers; Android still lists finger 2 as it lifts.
    const known = new Map<number, DesktopTouch>();
    diffTouches(recognizer, known, zoomTouchList([raw(2, 270)], [raw(2, 270)], "end"));
    diffTouches(recognizer, known, zoomTouchList([raw(2, 270)], [raw(2, 270)], "release"));
    expect(calls).toEqual([]);
    expect(known.size).toBe(0);
  });

  it("still lifts a one-finger tap where it left", () => {
    const { calls, recognizer } = recorder();
    const known = new Map<number, DesktopTouch>();
    diffTouches(recognizer, known, zoomTouchList([raw(0, 10)], [raw(0, 10)], "move"));
    diffTouches(recognizer, known, zoomTouchList([raw(0, 10)], [raw(0, 10)], "end"));
    diffTouches(recognizer, known, zoomTouchList([raw(0, 10)], [raw(0, 10)], "release"));
    expect(calls).toEqual(["down 0", "up 0"]);
  });
});
