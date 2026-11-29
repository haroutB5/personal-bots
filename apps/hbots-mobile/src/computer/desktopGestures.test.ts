import { describe, expect, it } from "vite-plus/test";

import {
  DesktopGestureRecognizer,
  desktopFramePoint,
  diffTouches,
  touchScrollWheel,
  type DesktopGestureAction,
  type DesktopTouch,
} from "./desktopGestures";

function harness() {
  let clock = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  let nextTimer = 1;
  const actions: DesktopGestureAction[] = [];
  const recognizer = new DesktopGestureRecognizer({
    emit: (action) => actions.push(action),
    now: () => clock,
    setTimer: (run, ms) => {
      const id = nextTimer++;
      timers.set(id, { at: clock + ms, run });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
  });
  const advance = (ms: number) => {
    clock += ms;
    for (const [id, timer] of timers) {
      if (timer.at <= clock) {
        timers.delete(id);
        timer.run();
      }
    }
  };
  const touch = (id: number, x: number, y: number): DesktopTouch => ({ id, x, y });
  return { recognizer, actions, advance, touch };
}

describe("DesktopGestureRecognizer", () => {
  it("clicks where a quick tap lifts", () => {
    const { recognizer, actions, advance, touch } = harness();
    recognizer.down(touch(1, 100, 50));
    advance(80);
    recognizer.move(touch(1, 103, 52));
    recognizer.up(touch(1, 103, 52));
    expect(actions).toEqual([{ type: "click", x: 103, y: 52, button: "left" }]);
  });

  it("snaps a double tap's second click onto the first", () => {
    const { recognizer, actions, advance, touch } = harness();
    recognizer.down(touch(1, 100, 50));
    recognizer.up(touch(1, 100, 50));
    advance(200);
    recognizer.down(touch(2, 110, 58));
    recognizer.up(touch(2, 110, 58));
    expect(actions).toEqual([
      { type: "click", x: 100, y: 50, button: "left" },
      { type: "click", x: 100, y: 50, button: "left", snapped: true },
    ]);
  });

  it("right-clicks on a long press, once, and not again on lift", () => {
    const { recognizer, actions, advance, touch } = harness();
    recognizer.down(touch(1, 40, 40));
    advance(600);
    recognizer.up(touch(1, 40, 40));
    expect(actions).toEqual([{ type: "click", x: 40, y: 40, button: "right" }]);
  });

  it("drags after a short hold, ending where the finger lifts", () => {
    const { recognizer, actions, advance, touch } = harness();
    recognizer.down(touch(1, 10, 10));
    advance(300);
    recognizer.move(touch(1, 60, 10));
    recognizer.move(touch(1, 90, 20));
    recognizer.up(touch(1, 95, 20));
    expect(actions).toEqual([
      { type: "dragStart", x: 10, y: 10 },
      { type: "dragMove", x: 60, y: 10 },
      { type: "dragMove", x: 90, y: 20 },
      { type: "dragEnd", x: 95, y: 20 },
    ]);
  });

  it("scrolls when the finger moves straight away; up the screen scrolls down", () => {
    const { recognizer, actions, advance, touch } = harness();
    recognizer.down(touch(1, 100, 200));
    advance(30);
    recognizer.move(touch(1, 100, 180));
    recognizer.move(touch(1, 100, 150));
    recognizer.up(touch(1, 100, 150));
    expect(actions).toEqual([
      { type: "scroll", x: 100, y: 180, dx: 0, dy: 20 },
      { type: "scroll", x: 100, y: 150, dx: 0, dy: 30 },
    ]);
  });

  it("scrolls with two fingers and never clicks", () => {
    const { recognizer, actions, touch } = harness();
    recognizer.down(touch(1, 100, 200));
    recognizer.down(touch(2, 140, 200));
    recognizer.move(touch(1, 100, 170));
    recognizer.move(touch(2, 140, 170));
    recognizer.up(touch(1, 100, 170));
    recognizer.up(touch(2, 140, 170));
    expect(actions.every((action) => action.type === "scroll")).toBe(true);
    expect(
      actions.reduce((sum, action) => sum + (action.type === "scroll" ? action.dy : 0), 0),
    ).toBe(30);
  });

  it("never leaves the PC's button down when the touch is taken away mid-drag", () => {
    const { recognizer, actions, advance, touch } = harness();
    recognizer.down(touch(1, 10, 10));
    advance(300);
    recognizer.move(touch(1, 50, 10));
    recognizer.cancel(1);
    expect(actions.at(-1)).toEqual({ type: "dragEnd", x: 50, y: 10 });
  });

  it("lets go of a drag on reset and forgets a pending double tap", () => {
    const { recognizer, actions, advance, touch } = harness();
    recognizer.down(touch(1, 50, 10));
    recognizer.up(touch(1, 50, 10));
    recognizer.down(touch(2, 10, 10));
    advance(300);
    recognizer.move(touch(2, 50, 10));
    recognizer.reset();
    expect(actions.at(-1)).toEqual({ type: "dragEnd", x: 50, y: 10 });
    // Within the double-tap window and on the same point, yet not snapped.
    recognizer.down(touch(3, 50, 10));
    recognizer.up(touch(3, 50, 10));
    expect(actions.at(-1)).toEqual({ type: "click", x: 50, y: 10, button: "left" });
  });
});

describe("diffTouches", () => {
  it("turns React Native's touch lists into down, move and up", () => {
    const calls: string[] = [];
    const recognizer = {
      down: (touch: DesktopTouch) => calls.push(`down ${touch.id}`),
      move: (touch: DesktopTouch) => calls.push(`move ${touch.id} ${touch.x}`),
      up: (touch: DesktopTouch) => calls.push(`up ${touch.id} ${touch.x}`),
    };
    const known = new Map<number, DesktopTouch>();
    diffTouches(recognizer, known, [{ id: 1, x: 5, y: 5 }]);
    diffTouches(recognizer, known, [{ id: 1, x: 9, y: 5 }]);
    diffTouches(recognizer, known, []);
    expect(calls).toEqual(["down 1", "move 1 9", "up 1 9"]);
    expect(known.size).toBe(0);
  });
});

describe("desktopFramePoint", () => {
  it("maps a box point into the frame's pixels", () => {
    expect(
      desktopFramePoint(164, 100, { width: 328, height: 205 }, { width: 1312, height: 820 }),
    ).toEqual({ x: 656, y: 400 });
  });

  it("pulls an edge touch inside the frame, which the server requires", () => {
    const point = desktopFramePoint(
      400,
      -5,
      { width: 328, height: 205 },
      { width: 1312, height: 820 },
    );
    expect(point).toEqual({ x: 1311.99, y: 0 });
  });

  it("has no point before the first frame or box", () => {
    expect(desktopFramePoint(1, 1, { width: 0, height: 0 }, { width: 10, height: 10 })).toBeNull();
    expect(desktopFramePoint(1, 1, { width: 10, height: 10 }, { width: 0, height: 0 })).toBeNull();
  });
});

describe("touchScrollWheel", () => {
  it("scales a finger scroll to wheel units and clamps it to what the server takes", () => {
    expect(touchScrollWheel(40, 328, 1312)).toBe(240);
    expect(touchScrollWheel(-40, 328, 1312)).toBe(-240);
    expect(touchScrollWheel(5_000, 328, 1312)).toBe(2400);
    expect(touchScrollWheel(10, 0, 1312)).toBe(0);
  });
});
