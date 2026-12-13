import { describe, expect, it } from "vite-plus/test";

import {
  IDENTITY_ZOOM,
  clampZoom,
  containedSize,
  doubleTapZoom,
  initialZoom,
  maxScale,
  panZoom,
  stepZoom,
  pinchZoom,
} from "./zoomMath.ts";

// The preview box on a 360 px wide phone, and two images: a 1600x900 screenshot and a
// 1200x9000 comparison strip (the tall image that drew 69 px wide before 1.67.95).
const box = { width: 336, height: 520 };
const wide = containedSize(box, { width: 1600, height: 900 });
const tall = containedSize(box, { width: 1200, height: 9000 });

describe("containedSize", () => {
  it("fits a wide image to the box's width and a tall one to its height", () => {
    expect(wide).toEqual({ width: 336, height: 189 });
    expect(tall.height).toBe(520);
    expect(tall.width).toBeCloseTo(69.33, 2);
  });

  it("is empty until both sizes are known", () => {
    expect(containedSize(box, { width: 0, height: 10 })).toEqual({ width: 0, height: 0 });
    expect(containedSize({ width: 0, height: 0 }, { width: 10, height: 10 })).toEqual({
      width: 0,
      height: 0,
    });
  });
});

describe("initialZoom", () => {
  it("opens an ordinary image whole", () => {
    expect(initialZoom(box, wide)).toEqual(IDENTITY_ZOOM);
  });

  it("opens a tall strip at its full width from the top", () => {
    const zoom = initialZoom(box, tall);
    expect(zoom.scale * tall.width).toBeCloseTo(box.width, 5);
    expect(zoom.x).toBe(0);
    // The image's top edge sits on the box's top edge.
    expect(zoom.y).toBeCloseTo((tall.height * zoom.scale - box.height) / 2, 5);
  });
});

describe("clampZoom", () => {
  it("never zooms out past the whole image", () => {
    expect(clampZoom({ scale: 0.3, x: 40, y: -40 }, box, wide)).toEqual(IDENTITY_ZOOM);
  });

  it("caps the zoom, and lets a tall strip reach twice its fit-width size", () => {
    // Twice the scale that fills the box on either axis, and never under 4x.
    expect(maxScale(box, wide)).toBeCloseTo((2 * box.height) / wide.height, 5);
    expect(maxScale(box, { width: 336, height: 520 })).toBe(4);
    expect(maxScale(box, tall)).toBeCloseTo((2 * box.width) / tall.width, 5);
    expect(clampZoom({ scale: 100, x: 0, y: 0 }, box, wide).scale).toBe(maxScale(box, wide));
  });

  it("stops a pan at the image's edge so no gap opens inside the box", () => {
    const zoomed = clampZoom({ scale: 2, x: 10_000, y: -10_000 }, box, wide);
    expect(zoomed.x).toBe((wide.width * 2 - box.width) / 2);
    // 2 x 189 = 378 tall in a 520 box: still shorter than the box, so it stays centred.
    expect(zoomed.y).toBe(0);
  });
});

describe("pinchZoom", () => {
  it("keeps the content under the fingers' midpoint while it scales", () => {
    const focal = { x: 60, y: -20 };
    const next = pinchZoom({
      start: IDENTITY_ZOOM,
      startFocal: focal,
      focal,
      ratio: 2,
      box,
      content: wide,
    });
    expect(next.scale).toBe(2);
    // Content point (60, -20) at 2x lands at (120, -40); the offset brings it back to the focal.
    expect(next.x).toBe(-60);
    expect(next.y).toBe(0); // clamped: the 2x image is still shorter than the box
  });

  it("moves with the fingers as well as scaling", () => {
    const next = pinchZoom({
      start: { scale: 2, x: 0, y: 0 },
      startFocal: { x: 0, y: 0 },
      focal: { x: 30, y: 0 },
      ratio: 1,
      box,
      content: wide,
    });
    expect(next).toEqual({ scale: 2, x: 30, y: 0 });
  });

  it("ignores a broken distance ratio", () => {
    const start = { scale: 2, x: 0, y: 0 };
    for (const ratio of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        pinchZoom({
          start,
          startFocal: { x: 0, y: 0 },
          focal: { x: 0, y: 0 },
          ratio,
          box,
          content: wide,
        }).scale,
      ).toBe(2);
    }
  });
});

describe("panZoom", () => {
  it("drags a zoomed image and does nothing at 1x", () => {
    expect(panZoom({ scale: 2, x: 0, y: 0 }, { x: -50, y: 0 }, box, wide)).toEqual({
      scale: 2,
      x: -50,
      y: 0,
    });
    expect(panZoom(IDENTITY_ZOOM, { x: -50, y: 80 }, box, wide)).toEqual(IDENTITY_ZOOM);
  });
});

describe("doubleTapZoom", () => {
  it("zooms an ordinary image to 2.5x at the tap, then back to whole", () => {
    const tap = { x: 40, y: 10 };
    const zoomed = doubleTapZoom({ current: IDENTITY_ZOOM, tap, box, content: wide });
    expect(zoomed.scale).toBe(2.5);
    expect(zoomed.x).toBe(40 - 2.5 * 40);
    expect(doubleTapZoom({ current: zoomed, tap, box, content: wide })).toEqual(IDENTITY_ZOOM);
  });

  it("takes a tall strip to its full width", () => {
    const zoomed = doubleTapZoom({
      current: IDENTITY_ZOOM,
      tap: { x: 0, y: -200 },
      box,
      content: tall,
    });
    expect(zoomed.scale * tall.width).toBeCloseTo(box.width, 5);
    expect(zoomed.x).toBe(0);
  });
});

describe("stepZoom", () => {
  it("zooms about the centre and keeps the centred point centred", () => {
    const zoomed = stepZoom(IDENTITY_ZOOM, 2, box, wide);
    expect(zoomed).toEqual({ scale: 2, x: 0, y: 0 });
    const panned = { scale: 2, x: 40, y: 0 };
    expect(stepZoom(panned, 1.5, box, wide)).toEqual({ scale: 3, x: 60, y: 0 });
  });

  it("never zooms out past the whole image or in past the cap", () => {
    expect(stepZoom({ scale: 1.2, x: 30, y: 0 }, 0.5, box, wide)).toEqual(IDENTITY_ZOOM);
    expect(stepZoom(IDENTITY_ZOOM, 1000, box, wide).scale).toBe(maxScale(box, wide));
  });
});
