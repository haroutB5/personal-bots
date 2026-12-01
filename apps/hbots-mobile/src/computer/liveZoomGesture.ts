/**
 * Full-screen touches as zoom and pan, never laptop input. Watch: one finger pans
 * while zoomed, two pinch, double tap 2.5x/fit. Take control: only gestures with
 * two or more fingers come here; one finger stays clicks, drags and scrolls.
 */
import {
  panBy,
  pinchMove,
  pinchStart,
  settleZoom,
  toggleZoomAt,
  type PinchStart,
  type Point,
  type Zoom,
  type ZoomSpace,
} from "./liveZoom";

export interface ZoomTouch {
  readonly id: number;
  readonly x: number;
  readonly y: number;
}

export interface LiveZoomGestureOptions {
  readonly watch: boolean;
  readonly zoom: () => Zoom;
  readonly space: () => ZoomSpace | null;
  /** A new zoom while the fingers move (draw it, do not re-render). */
  readonly apply: (zoom: Zoom) => void;
  /** The gesture ended at this zoom (snapped to fit when it is a hair over). */
  readonly settle: (zoom: Zoom) => void;
  readonly now: () => number;
}

/** Which responder callback a touch list comes from. */
export type ZoomTouchPhase = "move" | "end" | "release";

interface RawTouch {
  readonly identifier: number | string;
  readonly locationX: number;
  readonly locationY: number;
}

/**
 * The fingers still down after a responder event. React Native on Android can
 * still list the finger that just lifted in `touches` (the last finger's
 * release does), so an end drops the changed touches and a release has none.
 */
export function zoomTouchList(
  touches: ReadonlyArray<RawTouch>,
  changed: ReadonlyArray<RawTouch>,
  phase: ZoomTouchPhase,
): ZoomTouch[] {
  if (phase === "release") return [];
  const lifted = phase === "end" ? new Set(changed.map((touch) => Number(touch.identifier))) : null;
  return touches
    .filter((touch) => lifted === null || !lifted.has(Number(touch.identifier)))
    .map((touch) => ({ id: Number(touch.identifier), x: touch.locationX, y: touch.locationY }));
}

export const ZOOM_TAP_SLOP_PX = 10;
/** A touch id no finger has: the gesture restarts on the next event. */
const REBASED = -1;
export const ZOOM_TAP_MS = 300;
export const ZOOM_DOUBLE_TAP_MS = 320;
export const ZOOM_DOUBLE_TAP_SLOP_PX = 40;

type State =
  | { readonly kind: "idle" }
  | {
      readonly kind: "one";
      readonly id: number;
      readonly start: Point;
      readonly at: number;
      readonly zoom: Zoom;
      moved: boolean;
    }
  | { readonly kind: "pinch"; readonly ids: readonly [number, number]; readonly start: PinchStart }
  /** Fingers left over after a pinch: nothing happens until the last lifts. */
  | { readonly kind: "drain" };

export class LiveZoomGesture {
  private state: State = { kind: "idle" };
  private lastTap: { x: number; y: number; at: number } | null = null;
  private changed = false;
  private readonly options: LiveZoomGestureOptions;

  constructor(options: LiveZoomGestureOptions) {
    this.options = options;
  }

  /** True from the first finger of a gesture this recognizer owns until the last lifts. */
  get active(): boolean {
    return this.state.kind !== "idle";
  }

  /** True once the gesture became a pinch: no finger of it may click. */
  get pinching(): boolean {
    return this.state.kind === "pinch" || this.state.kind === "drain";
  }

  touches(list: ReadonlyArray<ZoomTouch>): void {
    const space = this.options.space();
    if (list.length === 0) {
      this.finish(space);
      return;
    }
    if (space === null) return;
    if (list.length >= 2) {
      const [a, b] = this.pair(list);
      const state = this.state;
      if (state.kind !== "pinch" || state.ids[0] !== a.id || state.ids[1] !== b.id) {
        this.state = {
          kind: "pinch",
          ids: [a.id, b.id],
          start: pinchStart(this.options.zoom(), a, b),
        };
        this.lastTap = null;
        return;
      }
      this.move(pinchMove(state.start, a, b, space));
      return;
    }
    const touch = list[0]!;
    const state = this.state;
    if (state.kind === "pinch" || state.kind === "drain") {
      // One finger left after a pinch: in watch mode it carries on panning from here.
      if (this.options.watch) {
        this.state = {
          kind: "one",
          id: touch.id,
          start: { x: touch.x, y: touch.y },
          at: this.options.now(),
          zoom: this.options.zoom(),
          moved: true,
        };
      } else {
        this.state = { kind: "drain" };
      }
      return;
    }
    if (!this.options.watch) return;
    if (state.kind !== "one" || state.id !== touch.id) {
      this.state = {
        kind: "one",
        id: touch.id,
        start: { x: touch.x, y: touch.y },
        at: this.options.now(),
        zoom: this.options.zoom(),
        // A finger that was panning before a rebase is still a pan, never a tap.
        moved: state.kind === "one" && state.id === REBASED,
      };
      return;
    }
    const dx = touch.x - state.start.x;
    const dy = touch.y - state.start.y;
    if (!state.moved && Math.hypot(dx, dy) <= ZOOM_TAP_SLOP_PX) return;
    state.moved = true;
    this.move(panBy(state.zoom, dx, dy, space));
  }

  /**
   * The box changed under the fingers (a turn, the keyboard): the next event
   * starts the pinch or pan again from the zoom drawn now, so nothing jumps.
   */
  rebase(): void {
    const state = this.state;
    if (state.kind === "pinch") this.state = { ...state, ids: [REBASED, REBASED] };
    else if (state.kind === "one") this.state = { ...state, id: REBASED, moved: true };
  }

  /** The system took the touches away: keep what was drawn, no tap. */
  cancel(): void {
    const space = this.options.space();
    const wasChanged = this.changed;
    this.state = { kind: "idle" };
    this.changed = false;
    this.lastTap = null;
    if (wasChanged && space !== null) this.options.settle(settleZoom(this.options.zoom(), space));
  }

  private pair(list: ReadonlyArray<ZoomTouch>): readonly [ZoomTouch, ZoomTouch] {
    const state = this.state;
    if (state.kind === "pinch") {
      const a = list.find((touch) => touch.id === state.ids[0]);
      const b = list.find((touch) => touch.id === state.ids[1]);
      if (a !== undefined && b !== undefined) return [a, b];
    }
    const sorted = [...list].sort((left, right) => left.id - right.id);
    return [sorted[0]!, sorted[1]!];
  }

  private move(zoom: Zoom) {
    this.changed = true;
    this.options.apply(zoom);
  }

  private finish(space: ZoomSpace | null) {
    const state = this.state;
    const wasChanged = this.changed;
    this.state = { kind: "idle" };
    this.changed = false;
    if (space === null) return;
    if (wasChanged) {
      this.lastTap = null;
      this.options.settle(settleZoom(this.options.zoom(), space));
      return;
    }
    if (state.kind !== "one" || state.moved || !this.options.watch) return;
    const at = this.options.now();
    if (at - state.at > ZOOM_TAP_MS) {
      this.lastTap = null;
      return;
    }
    const last = this.lastTap;
    if (
      last !== null &&
      at - last.at <= ZOOM_DOUBLE_TAP_MS &&
      Math.hypot(state.start.x - last.x, state.start.y - last.y) <= ZOOM_DOUBLE_TAP_SLOP_PX
    ) {
      this.lastTap = null;
      this.options.settle(toggleZoomAt(this.options.zoom(), last, space));
      return;
    }
    this.lastTap = { x: state.start.x, y: state.start.y, at };
  }
}
