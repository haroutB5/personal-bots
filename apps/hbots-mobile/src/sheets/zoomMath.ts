/**
 * The image preview's pinch and pan, as plain numbers. The view draws the image contained in its
 * box, then applies `translate(x, y) scale(scale)` about the box centre, so a content point `p`
 * (relative to the centre, unscaled) lands at `scale * p + (x, y)`.
 */

export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface ZoomState {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}

export const IDENTITY_ZOOM: ZoomState = { scale: 1, x: 0, y: 0 };

/** Below this share of the box's width a contained image is too narrow to read (a tall capture). */
const NARROW_SHARE = 0.6;
const DETAIL_SCALE = 2.5;
const MIN_MAX_SCALE = 4;

/** The image's size once contained in the box: whole, centred, aspect kept. */
export function containedSize(box: Size, image: Size): Size {
  if (box.width <= 0 || box.height <= 0 || image.width <= 0 || image.height <= 0) {
    return { width: 0, height: 0 };
  }
  const imageAspect = image.width / image.height;
  const boxAspect = box.width / box.height;
  return imageAspect > boxAspect
    ? { width: box.width, height: box.width / imageAspect }
    : { width: box.height * imageAspect, height: box.height };
}

/** The scale at which the contained image fills the box's width. */
export function fitWidthScale(box: Size, content: Size): number {
  return content.width > 0 ? Math.max(1, box.width / content.width) : 1;
}

/** Enough zoom to read a tall capture at twice its fit-width size, and never under 4x. */
export function maxScale(box: Size, content: Size): number {
  if (content.width <= 0 || content.height <= 0) return MIN_MAX_SCALE;
  return Math.max(
    MIN_MAX_SCALE,
    2 * (box.width / content.width),
    2 * (box.height / content.height),
  );
}

function clampAxis(offset: number, scaled: number, viewport: number): number {
  if (scaled <= viewport) return 0;
  const limit = (scaled - viewport) / 2;
  return Math.min(limit, Math.max(-limit, offset));
}

/** Keeps the scale in range and the image's edges from leaving a gap inside the box. */
export function clampZoom(state: ZoomState, box: Size, content: Size): ZoomState {
  const scale = Math.min(maxScale(box, content), Math.max(1, state.scale));
  return {
    scale,
    x: clampAxis(state.x, content.width * scale, box.width),
    y: clampAxis(state.y, content.height * scale, box.height),
  };
}

/**
 * The view the sheet opens on. A tall, narrow image (a long screenshot or a comparison strip)
 * opens at its full width from the top, so it reads at once; anything else opens whole.
 */
export function initialZoom(box: Size, content: Size): ZoomState {
  if (content.width <= 0 || content.width >= box.width * NARROW_SHARE) return IDENTITY_ZOOM;
  const scale = fitWidthScale(box, content);
  return clampZoom({ scale, x: 0, y: Number.MAX_SAFE_INTEGER }, box, content);
}

/**
 * One pinch step. `start` is the zoom when the two fingers landed, `startFocal` and `focal` their
 * midpoint then and now (relative to the box centre), `ratio` the change in their distance.
 * The content point under the first midpoint follows the fingers.
 */
export function pinchZoom(input: {
  readonly start: ZoomState;
  readonly startFocal: Point;
  readonly focal: Point;
  readonly ratio: number;
  readonly box: Size;
  readonly content: Size;
}): ZoomState {
  const ratio = Number.isFinite(input.ratio) && input.ratio > 0 ? input.ratio : 1;
  const scale = Math.min(
    maxScale(input.box, input.content),
    Math.max(1, input.start.scale * ratio),
  );
  const anchor = {
    x: (input.startFocal.x - input.start.x) / input.start.scale,
    y: (input.startFocal.y - input.start.y) / input.start.scale,
  };
  return clampZoom(
    { scale, x: input.focal.x - scale * anchor.x, y: input.focal.y - scale * anchor.y },
    input.box,
    input.content,
  );
}

/** One finger drag while zoomed in. */
export function panZoom(start: ZoomState, delta: Point, box: Size, content: Size): ZoomState {
  return clampZoom({ ...start, x: start.x + delta.x, y: start.y + delta.y }, box, content);
}

/**
 * A double tap. Zoomed in, it shows the whole image again. Zoomed out, a narrow image goes to its
 * full width and anything else to 2.5x, keeping the tapped point under the finger.
 */
export function doubleTapZoom(input: {
  readonly current: ZoomState;
  readonly tap: Point;
  readonly box: Size;
  readonly content: Size;
}): ZoomState {
  if (input.current.scale > 1.01) return IDENTITY_ZOOM;
  const narrow = input.content.width > 0 && input.content.width < input.box.width * NARROW_SHARE;
  const scale = narrow ? fitWidthScale(input.box, input.content) : DETAIL_SCALE;
  const anchor = {
    x: (input.tap.x - input.current.x) / input.current.scale,
    y: (input.tap.y - input.current.y) / input.current.scale,
  };
  return clampZoom(
    { scale, x: input.tap.x - scale * anchor.x, y: input.tap.y - scale * anchor.y },
    input.box,
    input.content,
  );
}

/** One zoom step about the box's centre (the screen reader's zoom in and zoom out), clamped. */
export function stepZoom(current: ZoomState, factor: number, box: Size, content: Size): ZoomState {
  return clampZoom(
    { scale: current.scale * factor, x: current.x * factor, y: current.y * factor },
    box,
    content,
  );
}
