/**
 * Full-screen live view zoom and pan as pure math: screen = scale * base + (x, y),
 * base = the frame fitted in the box. The Kotlin view draws the same transform
 * (LiveFrameFitter.zoomed); touches invert it. Nothing here reaches the laptop.
 */

export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** screen = scale * base + (x, y); scale 1 at (0, 0) is fit. */
export interface Zoom {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}

/** Where the fitted frame sits in the box: centred, or at the top while the phone keyboard is up. */
export type FitAlign = "center" | "top";

export interface ZoomSpace {
  readonly box: Size;
  readonly frame: Size;
  readonly align: FitAlign;
}

export const ZOOM_FIT: Zoom = { scale: 1, x: 0, y: 0 };
export const ZOOM_MIN = 1;
export const ZOOM_MAX = 5;
/** Watch mode's double tap zooms to this, at the tapped point. */
export const DOUBLE_TAP_ZOOM = 2.5;
/** Below this the view counts as fit (a pinch that ends at 1.01x snaps back). */
const ZOOMED_EPSILON = 0.02;

const valid = (size: Size) =>
  Number.isFinite(size.width) && Number.isFinite(size.height) && size.width > 0 && size.height > 0;

const clampNumber = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

/** The fitted frame in base space: its scale (box px per frame unit) and top-left corner. */
export function fitPlacement(space: ZoomSpace): {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
} | null {
  const { box, frame } = space;
  if (!valid(box) || !valid(frame)) return null;
  const scale = Math.min(box.width / frame.width, box.height / frame.height);
  const width = frame.width * scale;
  const height = frame.height * scale;
  return {
    scale,
    x: (box.width - width) / 2,
    y: space.align === "top" ? 0 : (box.height - height) / 2,
    width,
    height,
  };
}

export function isZoomed(zoom: Zoom): boolean {
  return zoom.scale > 1 + ZOOMED_EPSILON;
}

/**
 * Keeps the scale in [1, 5] and the picture on screen: on an axis where the
 * zoomed frame is wider than the box its edges never come inside the box; on
 * an axis where it still fits it stays where fit puts it (centred, or top).
 */
export function clampZoom(zoom: Zoom, space: ZoomSpace): Zoom {
  const fit = fitPlacement(space);
  if (fit === null) return ZOOM_FIT;
  const raw = Number.isFinite(zoom.scale) ? zoom.scale : 1;
  const scale = clampNumber(raw, ZOOM_MIN, ZOOM_MAX);
  if (scale <= 1 + 1e-6) return ZOOM_FIT;
  const axis = (
    translate: number,
    boxSize: number,
    fitStart: number,
    fitSize: number,
    top: boolean,
  ): number => {
    const start = scale * fitStart;
    const size = scale * fitSize;
    if (size <= boxSize) {
      // Still fits on this axis: hold it where fit would (centred, or at the top).
      return top ? -start : (boxSize - size) / 2 - start;
    }
    const value = Number.isFinite(translate) ? translate : 0;
    // start + t <= 0 and start + size + t >= boxSize.
    return clampNumber(value, boxSize - start - size, -start);
  };
  return {
    scale,
    x: axis(zoom.x, space.box.width, fit.x, fit.width, false),
    y: axis(zoom.y, space.box.height, fit.y, fit.height, space.align === "top"),
  };
}

/** The base point under a screen point. */
export function screenToBase(point: Point, zoom: Zoom): Point {
  return { x: (point.x - zoom.x) / zoom.scale, y: (point.y - zoom.y) / zoom.scale };
}

/** The screen point a base point is drawn at. */
export function baseToScreen(point: Point, zoom: Zoom): Point {
  return { x: point.x * zoom.scale + zoom.x, y: point.y * zoom.scale + zoom.y };
}

/** Sets the scale with the base point under `focal` kept under it, then clamps. */
export function zoomTo(zoom: Zoom, scale: number, focal: Point, space: ZoomSpace): Zoom {
  const next = clampNumber(scale, ZOOM_MIN, ZOOM_MAX);
  const base = screenToBase(focal, zoom);
  return clampZoom({ scale: next, x: focal.x - base.x * next, y: focal.y - base.y * next }, space);
}

/** Moves the picture by a finger delta, clamped. At fit this is a no-op. */
export function panBy(zoom: Zoom, dx: number, dy: number, space: ZoomSpace): Zoom {
  return clampZoom({ scale: zoom.scale, x: zoom.x + dx, y: zoom.y + dy }, space);
}

/** Watch mode's double tap: zoom to 2.5x at the tapped point, or back to fit when zoomed. */
export function toggleZoomAt(zoom: Zoom, point: Point, space: ZoomSpace): Zoom {
  if (isZoomed(zoom)) return ZOOM_FIT;
  return zoomTo(zoom, DOUBLE_TAP_ZOOM, point, space);
}

/**
 * A two-finger gesture from its start: the base point under the starting
 * centre follows the fingers' centre, and the scale follows the spread.
 * Computed from the start every time, so a long pinch does not drift.
 */
export interface PinchStart {
  readonly zoom: Zoom;
  readonly centre: Point;
  readonly span: number;
}

export function pinchStart(zoom: Zoom, a: Point, b: Point): PinchStart {
  return {
    zoom,
    centre: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    span: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
  };
}

export function pinchMove(start: PinchStart, a: Point, b: Point, space: ZoomSpace): Zoom {
  const centre = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const span = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
  const scale = clampNumber(start.zoom.scale * (span / start.span), ZOOM_MIN, ZOOM_MAX);
  const base = screenToBase(start.centre, start.zoom);
  return clampZoom({ scale, x: centre.x - base.x * scale, y: centre.y - base.y * scale }, space);
}

/** A pinch that ends within a hair of fit snaps to fit, so the Fit button goes away. */
export function settleZoom(zoom: Zoom, space: ZoomSpace): Zoom {
  return isZoomed(zoom) ? clampZoom(zoom, space) : ZOOM_FIT;
}

/**
 * The frame point under a screen point, pulled inside the frame, with how
 * many frame units one screen px covers (for scroll deltas). Inverts the
 * zoom, then the fit. Null until the box and the frame are known.
 */
export function screenToFrame(
  point: Point,
  zoom: Zoom,
  space: ZoomSpace,
): {
  readonly x: number;
  readonly y: number;
  readonly scaleX: number;
  readonly scaleY: number;
} | null {
  const fit = fitPlacement(space);
  if (fit === null) return null;
  const base = screenToBase(point, zoom);
  const fx = (base.x - fit.x) / fit.scale;
  const fy = (base.y - fit.y) / fit.scale;
  const perPx = 1 / (fit.scale * zoom.scale);
  return {
    x: clampNumber(fx, 0, space.frame.width),
    y: clampNumber(fy, 0, space.frame.height),
    scaleX: perPx,
    scaleY: perPx,
  };
}

/** How far outside the drawn picture, in screen px, a touch still counts as on it. */
export const FRAME_EDGE_SLOP_PX = 2;

/**
 * True when a screen point lands on the drawn picture (zoom and fit undone),
 * allowing `slopPx` screen px past its edge. Full screen fills the whole
 * screen with the touch layer, so a tap on the black bars must not click.
 */
export function screenInFrame(
  point: Point,
  zoom: Zoom,
  space: ZoomSpace,
  slopPx: number = FRAME_EDGE_SLOP_PX,
): boolean {
  const fit = fitPlacement(space);
  if (fit === null) return false;
  const base = screenToBase(point, zoom);
  const fx = (base.x - fit.x) / fit.scale;
  const fy = (base.y - fit.y) / fit.scale;
  const slop = slopPx / (fit.scale * zoom.scale);
  return (
    fx >= -slop && fy >= -slop && fx <= space.frame.width + slop && fy <= space.frame.height + slop
  );
}

/** The screen point a frame point is drawn at (the forward transform; for tests and the flow). */
export function frameToScreen(point: Point, zoom: Zoom, space: ZoomSpace): Point | null {
  const fit = fitPlacement(space);
  if (fit === null) return null;
  return baseToScreen({ x: fit.x + point.x * fit.scale, y: fit.y + point.y * fit.scale }, zoom);
}

/**
 * The box changed (the phone rotated, the keyboard moved the picture, the
 * frame changed shape): keep the zoom level and keep the frame point that was
 * in the middle of the screen in the middle, then clamp.
 */
export function refitZoom(zoom: Zoom, before: ZoomSpace, after: ZoomSpace): Zoom {
  if (!isZoomed(zoom)) return ZOOM_FIT;
  const middle = screenToFrame({ x: before.box.width / 2, y: before.box.height / 2 }, zoom, before);
  const fit = fitPlacement(after);
  if (middle === null || fit === null) return clampZoom(zoom, after);
  const base = { x: fit.x + middle.x * fit.scale, y: fit.y + middle.y * fit.scale };
  return clampZoom(
    {
      scale: zoom.scale,
      x: after.box.width / 2 - base.x * zoom.scale,
      y: after.box.height / 2 - base.y * zoom.scale,
    },
    after,
  );
}

export function sameZoom(a: Zoom, b: Zoom): boolean {
  return (
    Math.abs(a.scale - b.scale) < 1e-4 && Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01
  );
}

/** The Fit button's label: "2.5×". */
export function zoomLabel(zoom: Zoom): string {
  const rounded = Math.round(zoom.scale * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}×`;
}
