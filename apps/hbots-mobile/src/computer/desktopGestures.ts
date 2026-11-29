/**
 * Touches on the controlled desktop picture as PC actions. Pure, so it is
 * tested without a screen: tap clicks, double tap snaps onto the first point,
 * long press right-clicks, hold then move drags, a move or two fingers scroll.
 */
import { PERSONAL_DESKTOP_WHEEL_NOTCH } from "@t3tools/contracts";

export interface DesktopTouch {
  readonly id: number;
  /** Pixels in the picture's box. */
  readonly x: number;
  readonly y: number;
}

export type DesktopGestureAction =
  | {
      readonly type: "click";
      readonly x: number;
      readonly y: number;
      readonly button: "left" | "right";
      /** A double tap's second click, snapped onto the first tap's point. */
      readonly snapped?: true;
    }
  | { readonly type: "dragStart"; readonly x: number; readonly y: number }
  | { readonly type: "dragMove"; readonly x: number; readonly y: number }
  | { readonly type: "dragEnd"; readonly x: number; readonly y: number }
  /** Box-pixel wheel deltas at (x, y); dy > 0 scrolls down. */
  | {
      readonly type: "scroll";
      readonly x: number;
      readonly y: number;
      readonly dx: number;
      readonly dy: number;
    };

export interface DesktopGestureTiming {
  readonly longPressMs: number;
  /** A finger held this long before moving drags instead of scrolling. */
  readonly dragHoldMs: number;
  /** Movement below this is still a tap or a hold. */
  readonly slopPx: number;
  readonly doubleTapMs: number;
  readonly doubleTapSlopPx: number;
}

export const DESKTOP_GESTURE_TIMING: DesktopGestureTiming = {
  longPressMs: 550,
  dragHoldMs: 250,
  slopPx: 10,
  doubleTapMs: 350,
  doubleTapSlopPx: 28,
};

export interface DesktopGestureOptions {
  readonly emit: (action: DesktopGestureAction) => void;
  readonly now: () => number;
  readonly setTimer: (callback: () => void, ms: number) => unknown;
  readonly clearTimer: (handle: unknown) => void;
  readonly timing?: Partial<DesktopGestureTiming>;
}

type OneFinger = {
  readonly kind: "one";
  readonly id: number;
  readonly startX: number;
  readonly startY: number;
  readonly startAt: number;
  x: number;
  y: number;
  mode: "pending" | "scroll" | "drag" | "pressed";
  timer: unknown;
};

type TwoFingers = {
  readonly kind: "two";
  readonly ids: readonly [number, number];
  readonly points: Map<number, { x: number; y: number }>;
  readonly startCentre: { x: number; y: number };
  lastCentre: { x: number; y: number };
  scrolling: boolean;
};

/** Fingers still down after a gesture ended; nothing happens until they lift. */
type Draining = { readonly kind: "draining"; readonly ids: Set<number> };

type State = { readonly kind: "idle" } | OneFinger | TwoFingers | Draining;

const distance = (ax: number, ay: number, bx: number, by: number) => Math.hypot(ax - bx, ay - by);

export class DesktopGestureRecognizer {
  private state: State = { kind: "idle" };
  private lastTap: { x: number; y: number; at: number } | null = null;
  private readonly timing: DesktopGestureTiming;
  private readonly options: DesktopGestureOptions;

  constructor(options: DesktopGestureOptions) {
    this.options = options;
    this.timing = { ...DESKTOP_GESTURE_TIMING, ...options.timing };
  }

  down(touch: DesktopTouch): void {
    const state = this.state;
    if (state.kind === "idle") {
      const one: OneFinger = {
        kind: "one",
        id: touch.id,
        startX: touch.x,
        startY: touch.y,
        startAt: this.options.now(),
        x: touch.x,
        y: touch.y,
        mode: "pending",
        timer: null,
      };
      one.timer = this.options.setTimer(() => this.longPress(one), this.timing.longPressMs);
      this.state = one;
      return;
    }
    if (state.kind === "one") {
      this.clearOne(state);
      if (state.mode === "drag") this.options.emit({ type: "dragEnd", x: state.x, y: state.y });
      if (state.mode === "drag" || state.mode === "pressed") {
        this.state = { kind: "draining", ids: new Set([state.id, touch.id]) };
        return;
      }
      const centre = { x: (state.x + touch.x) / 2, y: (state.y + touch.y) / 2 };
      this.state = {
        kind: "two",
        ids: [state.id, touch.id],
        points: new Map([
          [state.id, { x: state.x, y: state.y }],
          [touch.id, { x: touch.x, y: touch.y }],
        ]),
        startCentre: centre,
        lastCentre: centre,
        scrolling: false,
      };
      return;
    }
    // A third finger (or one landing while others drain) ends the gesture.
    const ids = new Set<number>(state.ids);
    ids.add(touch.id);
    this.state = { kind: "draining", ids };
  }

  move(touch: DesktopTouch): void {
    const state = this.state;
    if (state.kind === "one" && state.id === touch.id) {
      const lastX = state.x;
      const lastY = state.y;
      state.x = touch.x;
      state.y = touch.y;
      if (state.mode === "pending") {
        if (distance(touch.x, touch.y, state.startX, state.startY) <= this.timing.slopPx) return;
        this.clearOne(state);
        if (this.options.now() - state.startAt >= this.timing.dragHoldMs) {
          state.mode = "drag";
          this.options.emit({ type: "dragStart", x: state.startX, y: state.startY });
          this.options.emit({ type: "dragMove", x: touch.x, y: touch.y });
        } else {
          state.mode = "scroll";
          // The slop already travelled counts, so the page moves with the finger.
          this.options.emit({
            type: "scroll",
            x: touch.x,
            y: touch.y,
            dx: state.startX - touch.x,
            dy: state.startY - touch.y,
          });
        }
        return;
      }
      if (state.mode === "scroll") {
        this.options.emit({
          type: "scroll",
          x: touch.x,
          y: touch.y,
          dx: lastX - touch.x,
          dy: lastY - touch.y,
        });
      } else if (state.mode === "drag") {
        this.options.emit({ type: "dragMove", x: touch.x, y: touch.y });
      }
      return;
    }
    if (state.kind !== "two" || !state.points.has(touch.id)) return;
    state.points.set(touch.id, { x: touch.x, y: touch.y });
    const a = state.points.get(state.ids[0])!;
    const b = state.points.get(state.ids[1])!;
    const centre = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    if (!state.scrolling) {
      if (
        distance(centre.x, centre.y, state.startCentre.x, state.startCentre.y) <= this.timing.slopPx
      ) {
        return;
      }
      state.scrolling = true;
    }
    this.options.emit({
      type: "scroll",
      x: centre.x,
      y: centre.y,
      // Fingers moving up bring later content into view: scroll down.
      dx: state.lastCentre.x - centre.x,
      dy: state.lastCentre.y - centre.y,
    });
    state.lastCentre = centre;
  }

  up(touch: DesktopTouch): void {
    const state = this.state;
    if (state.kind === "one" && state.id === touch.id) {
      this.clearOne(state);
      this.state = { kind: "idle" };
      if (state.mode === "drag") {
        this.options.emit({ type: "dragEnd", x: touch.x, y: touch.y });
        return;
      }
      if (state.mode !== "pending") return;
      this.tap(touch.x, touch.y);
      return;
    }
    this.lift(touch.id);
  }

  /** The touch was taken away (the system grabbed it): never click, never leave a drag down. */
  cancel(id: number): void {
    const state = this.state;
    if (state.kind === "one" && state.id === id) {
      this.clearOne(state);
      this.state = { kind: "idle" };
      if (state.mode === "drag") this.options.emit({ type: "dragEnd", x: state.x, y: state.y });
      return;
    }
    this.lift(id);
  }

  /** Stop everything (control ended, the view closed). */
  reset(): void {
    const state = this.state;
    if (state.kind === "one") {
      this.clearOne(state);
      if (state.mode === "drag") this.options.emit({ type: "dragEnd", x: state.x, y: state.y });
    }
    this.state = { kind: "idle" };
    this.lastTap = null;
  }

  private lift(id: number) {
    const state = this.state;
    if (state.kind === "two" && state.points.has(id)) {
      const ids = new Set<number>(state.ids);
      ids.delete(id);
      this.state = ids.size === 0 ? { kind: "idle" } : { kind: "draining", ids };
      return;
    }
    if (state.kind === "draining") {
      state.ids.delete(id);
      if (state.ids.size === 0) this.state = { kind: "idle" };
    }
  }

  private tap(x: number, y: number) {
    const at = this.options.now();
    const last = this.lastTap;
    if (
      last !== null &&
      at - last.at <= this.timing.doubleTapMs &&
      distance(x, y, last.x, last.y) <= this.timing.doubleTapSlopPx
    ) {
      this.lastTap = null;
      this.options.emit({ type: "click", x: last.x, y: last.y, button: "left", snapped: true });
      return;
    }
    this.lastTap = { x, y, at };
    this.options.emit({ type: "click", x, y, button: "left" });
  }

  private longPress(one: OneFinger) {
    if (this.state !== one || one.mode !== "pending") return;
    one.timer = null;
    one.mode = "pressed";
    this.lastTap = null;
    this.options.emit({ type: "click", x: one.startX, y: one.startY, button: "right" });
  }

  private clearOne(one: OneFinger) {
    if (one.timer !== null) this.options.clearTimer(one.timer);
    one.timer = null;
  }
}

/**
 * Feeds the recognizer from the touches React Native reports with every
 * responder event: new ids go down, known ids move, missing ids lift.
 */
export function diffTouches(
  recognizer: Pick<DesktopGestureRecognizer, "down" | "move" | "up">,
  known: Map<number, DesktopTouch>,
  touches: ReadonlyArray<DesktopTouch>,
): void {
  const seen = new Set<number>();
  for (const touch of touches) {
    seen.add(touch.id);
    if (known.has(touch.id)) recognizer.move(touch);
    else recognizer.down(touch);
    known.set(touch.id, touch);
  }
  for (const [id, last] of known) {
    if (seen.has(id)) continue;
    known.delete(id);
    recognizer.up(last);
  }
}

/** A box point as a point in the frame's pixels, pulled inside the frame. */
export function desktopFramePoint(
  x: number,
  y: number,
  box: { readonly width: number; readonly height: number },
  frame: { readonly width: number; readonly height: number },
): { readonly x: number; readonly y: number } | null {
  if (!(box.width > 0 && box.height > 0 && frame.width > 0 && frame.height > 0)) return null;
  const fx = Math.min(frame.width - 0.01, Math.max(0, (x / box.width) * frame.width));
  const fy = Math.min(frame.height - 0.01, Math.max(0, (y / box.height) * frame.height));
  return { x: Math.round(fx * 100) / 100, y: Math.round(fy * 100) / 100 };
}

const MAX_WHEEL = 20 * PERSONAL_DESKTOP_WHEEL_NOTCH;

/**
 * A finger scroll in box pixels as wheel units (120 = one notch), scaled by
 * how many frame pixels one box pixel covers, so the PC's page moves about as
 * far as the finger did.
 */
export function touchScrollWheel(boxDelta: number, boxSize: number, frameSize: number): number {
  if (!(boxSize > 0 && frameSize > 0)) return 0;
  const units = Math.round(boxDelta * (frameSize / boxSize) * 1.5);
  return Math.max(-MAX_WHEEL, Math.min(MAX_WHEEL, units));
}
