import { describe, expect, it } from "vite-plus/test";

import {
  DOUBLE_TAP_ZOOM,
  ZOOM_FIT,
  ZOOM_MAX,
  clampZoom,
  fitPlacement,
  frameToScreen,
  isZoomed,
  panBy,
  pinchMove,
  pinchStart,
  refitZoom,
  screenInFrame,
  screenToFrame,
  settleZoom,
  toggleZoomAt,
  zoomLabel,
  zoomTo,
  type Zoom,
  type ZoomSpace,
} from "./liveZoom";

// The target phone: 360x785 dp at DPR 3. The full-screen stage under the header is about 360x700.
const PORTRAIT_BOX = { width: 360, height: 700 };
const LANDSCAPE_BOX = { width: 785, height: 300 };
// Harout's three-monitor laptop desktop, as one frame.
const WIDE_DESKTOP = { width: 5760, height: 1080 };
// The browser in Take control lays out for the phone box.
const PHONE_PAGE = { width: 360, height: 700 };

const desktop: ZoomSpace = { box: PORTRAIT_BOX, frame: WIDE_DESKTOP, align: "center" };
const page: ZoomSpace = { box: PORTRAIT_BOX, frame: PHONE_PAGE, align: "center" };

const near = (actual: number, expected: number, digits = 3) =>
  expect(actual).toBeCloseTo(expected, digits);

/** The drawn frame's screen rectangle under a zoom. */
function drawn(zoom: Zoom, space: ZoomSpace) {
  const a = frameToScreen({ x: 0, y: 0 }, zoom, space)!;
  const b = frameToScreen({ x: space.frame.width, y: space.frame.height }, zoom, space)!;
  return { left: a.x, top: a.y, right: b.x, bottom: b.y };
}

describe("fitPlacement", () => {
  it("letterboxes a wide desktop in the middle of a portrait box", () => {
    const fit = fitPlacement(desktop)!;
    near(fit.scale, 360 / 5760);
    near(fit.width, 360);
    near(fit.height, 67.5);
    near(fit.x, 0);
    near(fit.y, (700 - 67.5) / 2);
  });

  it("puts the picture at the top while the keyboard is up", () => {
    const fit = fitPlacement({ ...desktop, align: "top" })!;
    near(fit.y, 0);
  });

  it("is null until the box and the frame are measured", () => {
    expect(fitPlacement({ ...desktop, box: { width: 0, height: 700 } })).toBeNull();
    expect(fitPlacement({ ...desktop, frame: { width: 5760, height: 0 } })).toBeNull();
  });
});

describe("zoom limits", () => {
  it("never goes below fit or above 5x", () => {
    expect(clampZoom({ scale: 0.4, x: 30, y: -20 }, desktop)).toEqual(ZOOM_FIT);
    expect(zoomTo(ZOOM_FIT, 12, { x: 180, y: 350 }, desktop).scale).toBe(ZOOM_MAX);
    expect(zoomTo(ZOOM_FIT, 0.2, { x: 180, y: 350 }, desktop)).toEqual(ZOOM_FIT);
  });

  it("treats a non-number scale as fit", () => {
    expect(clampZoom({ scale: Number.NaN, x: 0, y: 0 }, desktop)).toEqual(ZOOM_FIT);
  });

  it("snaps a pinch that ends a hair over fit back to fit", () => {
    expect(settleZoom({ scale: 1.01, x: -1, y: -1 }, page)).toEqual(ZOOM_FIT);
    expect(isZoomed(settleZoom({ scale: 1.5, x: -10, y: -10 }, page))).toBe(true);
  });
});

describe("pan clamp", () => {
  it("never lets a zoomed page leave the screen", () => {
    const zoomed = zoomTo(ZOOM_FIT, 3, { x: 180, y: 350 }, page);
    for (const [dx, dy] of [
      [5000, 0],
      [-5000, 0],
      [0, 5000],
      [0, -5000],
      [4000, -4000],
    ] as const) {
      const rect = drawn(panBy(zoomed, dx, dy, page), page);
      expect(rect.left).toBeLessThanOrEqual(0.001);
      expect(rect.top).toBeLessThanOrEqual(0.001);
      expect(rect.right).toBeGreaterThanOrEqual(360 - 0.001);
      expect(rect.bottom).toBeGreaterThanOrEqual(700 - 0.001);
    }
  });

  it("keeps a letterboxed axis centred until the zoomed frame is taller than the box", () => {
    // 3x: 202.5 dp tall, still shorter than 700: stays centred vertically whatever the pan.
    const zoomed = panBy(zoomTo(ZOOM_FIT, 3, { x: 50, y: 350 }, desktop), 0, 900, desktop);
    const rect = drawn(zoomed, desktop);
    near((rect.top + rect.bottom) / 2, 350);
    // Horizontally it is wider than the box: the edges stay outside it.
    expect(rect.left).toBeLessThanOrEqual(0.001);
    expect(rect.right).toBeGreaterThanOrEqual(360 - 0.001);
  });

  it("keeps the top-aligned picture at the top while it is shorter than the box", () => {
    const top: ZoomSpace = { ...desktop, align: "top" };
    const rect = drawn(panBy(zoomTo(ZOOM_FIT, 2, { x: 100, y: 30 }, top), 0, 300, top), top);
    near(rect.top, 0);
  });

  it("does nothing at fit", () => {
    expect(panBy(ZOOM_FIT, 40, 40, page)).toEqual(ZOOM_FIT);
  });
});

describe("tap to remote coordinate", () => {
  it("at fit maps the box onto the frame like before", () => {
    const at = screenToFrame({ x: 90, y: 175 }, ZOOM_FIT, page)!;
    near(at.x, 90);
    near(at.y, 175);
    near(at.scaleX, 1);
  });

  it("at fit maps through the letterbox of a wide desktop", () => {
    const fit = fitPlacement(desktop)!;
    const at = screenToFrame({ x: 180, y: fit.y + 67.5 / 2 }, ZOOM_FIT, desktop)!;
    near(at.x, 2880);
    near(at.y, 540);
  });

  it("pulls a tap in the black band inside the frame", () => {
    const at = screenToFrame({ x: 180, y: 5 }, ZOOM_FIT, desktop)!;
    near(at.y, 0);
  });

  it("inverts zoom and pan at several states (round trip through the drawn point)", () => {
    const states: Array<[string, Zoom, ZoomSpace]> = [
      ["2x centre", zoomTo(ZOOM_FIT, 2, { x: 180, y: 350 }, page), page],
      ["3x top left", zoomTo(ZOOM_FIT, 3, { x: 0, y: 0 }, page), page],
      ["5x bottom right", zoomTo(ZOOM_FIT, 5, { x: 360, y: 700 }, page), page],
      ["2.5x panned", panBy(zoomTo(ZOOM_FIT, 2.5, { x: 100, y: 200 }, page), -60, 45, page), page],
      ["4x desktop", zoomTo(ZOOM_FIT, 4, { x: 300, y: 350 }, desktop), desktop],
      [
        "3x landscape desktop",
        zoomTo(ZOOM_FIT, 3, { x: 600, y: 150 }, { ...desktop, box: LANDSCAPE_BOX }),
        { ...desktop, box: LANDSCAPE_BOX },
      ],
    ];
    for (const [name, zoom, space] of states) {
      for (const target of [
        { x: space.frame.width * 0.5, y: space.frame.height * 0.5 },
        { x: space.frame.width * 0.13, y: space.frame.height * 0.77 },
        { x: space.frame.width * 0.91, y: space.frame.height * 0.08 },
      ]) {
        const screen = frameToScreen(target, zoom, space)!;
        const onScreen =
          screen.x >= 0 &&
          screen.x <= space.box.width &&
          screen.y >= 0 &&
          screen.y <= space.box.height;
        if (!onScreen) continue;
        const back = screenToFrame(screen, zoom, space)!;
        expect(back.x, name).toBeCloseTo(target.x, 2);
        expect(back.y, name).toBeCloseTo(target.y, 2);
      }
    }
  });

  it("hits the zoomed target, where the fit mapping would hit a different cell", () => {
    // A 30 px cell centred at (280, 520) on the phone page, zoomed 3x at (300, 600).
    const zoom = zoomTo(ZOOM_FIT, 3, { x: 300, y: 600 }, page);
    const screen = frameToScreen({ x: 280, y: 520 }, zoom, page)!;
    near(screen.x, 240, 2);
    near(screen.y, 360, 2);
    const right = screenToFrame(screen, zoom, page)!;
    near(right.x, 280, 2);
    near(right.y, 520, 2);
    const wrong = screenToFrame(screen, ZOOM_FIT, page)!;
    expect(Math.abs(wrong.x - 280) > 15 || Math.abs(wrong.y - 520) > 15).toBe(true);
  });

  it("scales scroll deltas down by the zoom", () => {
    const zoom = zoomTo(ZOOM_FIT, 4, { x: 180, y: 350 }, page);
    near(screenToFrame({ x: 10, y: 10 }, zoom, page)!.scaleY, 0.25);
  });
});

describe("pinch", () => {
  it("zooms by the spread and keeps the point under the fingers' centre", () => {
    const start = pinchStart(ZOOM_FIT, { x: 150, y: 300 }, { x: 210, y: 300 });
    const zoom = pinchMove(start, { x: 120, y: 300 }, { x: 240, y: 300 }, page);
    near(zoom.scale, 2);
    const under = screenToFrame({ x: 180, y: 300 }, zoom, page)!;
    near(under.x, 180, 2);
    near(under.y, 300, 2);
  });

  it("pans with the fingers' centre during the pinch", () => {
    const zoomed = zoomTo(ZOOM_FIT, 3, { x: 180, y: 350 }, page);
    const start = pinchStart(zoomed, { x: 150, y: 350 }, { x: 210, y: 350 });
    const before = screenToFrame({ x: 180, y: 350 }, zoomed, page)!;
    const moved = pinchMove(start, { x: 130, y: 330 }, { x: 190, y: 330 }, page);
    const after = screenToFrame({ x: 160, y: 330 }, moved, page)!;
    near(after.x, before.x, 2);
    near(after.y, before.y, 2);
  });
});

describe("double tap (watch mode)", () => {
  it("zooms to 2.5x at the tapped point, then back to fit", () => {
    const point = { x: 90, y: 200 };
    const zoomed = toggleZoomAt(ZOOM_FIT, point, page);
    near(zoomed.scale, DOUBLE_TAP_ZOOM);
    const under = screenToFrame(point, zoomed, page)!;
    near(under.x, 90, 2);
    near(under.y, 200, 2);
    expect(toggleZoomAt(zoomed, point, page)).toEqual(ZOOM_FIT);
  });

  it("near an edge keeps the page edge on or past the screen edge", () => {
    const rect = drawn(toggleZoomAt(ZOOM_FIT, { x: 2, y: 2 }, page), page);
    expect(rect.left).toBeLessThanOrEqual(0.001);
    expect(rect.top).toBeLessThanOrEqual(0.001);
    expect(rect.right).toBeGreaterThanOrEqual(360);
  });
});

describe("rotation refit", () => {
  it("keeps the zoom level and the middle frame point in the middle", () => {
    const zoom = zoomTo(ZOOM_FIT, 3, { x: 120, y: 350 }, desktop);
    const middle = screenToFrame({ x: 180, y: 350 }, zoom, desktop)!;
    const landscape: ZoomSpace = { ...desktop, box: LANDSCAPE_BOX };
    const turned = refitZoom(zoom, desktop, landscape);
    near(turned.scale, 3);
    const now = screenToFrame({ x: 785 / 2, y: 150 }, turned, landscape)!;
    near(now.x, middle.x, 1);
    // Vertically 3x of a 785-wide fit (147 dp) is 441 dp, taller than 300: the middle row stays.
    near(now.y, middle.y, 1);
  });

  it("clamps when the middle cannot stay in the middle", () => {
    const zoom = panBy(zoomTo(ZOOM_FIT, 2, { x: 0, y: 0 }, page), 1000, 1000, page);
    const landscape: ZoomSpace = {
      box: LANDSCAPE_BOX,
      frame: { width: 785, height: 300 },
      align: "center",
    };
    const rect = drawn(refitZoom(zoom, page, landscape), landscape);
    expect(rect.left).toBeLessThanOrEqual(0.001);
    expect(rect.top).toBeLessThanOrEqual(0.001);
    expect(rect.right).toBeGreaterThanOrEqual(785 - 0.001);
    expect(rect.bottom).toBeGreaterThanOrEqual(300 - 0.001);
  });

  it("stays at fit when it was at fit", () => {
    expect(refitZoom(ZOOM_FIT, desktop, { ...desktop, box: LANDSCAPE_BOX })).toEqual(ZOOM_FIT);
  });

  it("refits when the browser page changes shape after the viewport is re-sent", () => {
    const zoom = zoomTo(ZOOM_FIT, 2, { x: 180, y: 350 }, page);
    const after: ZoomSpace = {
      box: LANDSCAPE_BOX,
      frame: { width: 785, height: 300 },
      align: "center",
    };
    const turned = refitZoom(zoom, page, after);
    near(turned.scale, 2);
    expect(screenToFrame({ x: 392.5, y: 150 }, turned, after)).not.toBeNull();
  });
});

describe("zoomLabel", () => {
  it("reads like the Fit button shows it", () => {
    expect(zoomLabel({ scale: 2.5, x: 0, y: 0 })).toBe("2.5×");
    expect(zoomLabel({ scale: 2.04, x: 0, y: 0 })).toBe("2×");
  });
});

describe("screenInFrame (taps on the black bars never click)", () => {
  it("is on the picture in the middle of a letterboxed desktop and off it on the bars", () => {
    const fit = fitPlacement(desktop)!;
    expect(screenInFrame({ x: 180, y: fit.y + 20 }, ZOOM_FIT, desktop)).toBe(true);
    expect(screenInFrame({ x: 180, y: 5 }, ZOOM_FIT, desktop)).toBe(false);
    expect(screenInFrame({ x: 180, y: fit.y + fit.height + 50 }, ZOOM_FIT, desktop)).toBe(false);
  });

  it("allows two screen px past the edge and no more", () => {
    const fit = fitPlacement(desktop)!;
    expect(screenInFrame({ x: 180, y: fit.y - 1.5 }, ZOOM_FIT, desktop)).toBe(true);
    expect(screenInFrame({ x: 180, y: fit.y + fit.height + 1.5 }, ZOOM_FIT, desktop)).toBe(true);
    expect(screenInFrame({ x: 180, y: fit.y - 3 }, ZOOM_FIT, desktop)).toBe(false);
  });

  it("is off the picture in the gap above the keyboard (top align)", () => {
    const top: ZoomSpace = { box: { width: 360, height: 400 }, frame: WIDE_DESKTOP, align: "top" };
    const fit = fitPlacement(top)!;
    expect(fit.y).toBe(0);
    expect(screenInFrame({ x: 100, y: fit.height / 2 }, ZOOM_FIT, top)).toBe(true);
    expect(screenInFrame({ x: 100, y: 300 }, ZOOM_FIT, top)).toBe(false);
  });

  it("follows the zoom: the drawn picture grows and moves", () => {
    const zoom = zoomTo(ZOOM_FIT, 2.5, { x: 180, y: 350 }, desktop);
    const box = drawn(zoom, desktop);
    expect(screenInFrame({ x: 180, y: box.top + 5 }, zoom, desktop)).toBe(true);
    expect(screenInFrame({ x: 180, y: box.bottom - 5 }, zoom, desktop)).toBe(true);
    expect(screenInFrame({ x: 180, y: box.top - 10 }, zoom, desktop)).toBe(false);
    expect(screenInFrame({ x: 180, y: box.bottom + 10 }, zoom, desktop)).toBe(false);
  });

  it("is everywhere on a page that fills the box", () => {
    expect(screenInFrame({ x: 0, y: 0 }, ZOOM_FIT, page)).toBe(true);
    expect(screenInFrame({ x: 360, y: 700 }, ZOOM_FIT, page)).toBe(true);
  });
});
