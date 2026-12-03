import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resetPerfOffForTest, setPerfOff } from "../perfFlags";
import { MOTION_REST_AFTER_MS, useMotionRest } from "./motionRest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let tree: ReactTestRenderer | null = null;
const seen: boolean[] = [];

function Probe({ runs, motionKey }: { readonly runs: boolean; readonly motionKey: string }) {
  seen.push(useMotionRest(runs, motionKey));
  return null;
}

function render(runs: boolean, motionKey: string): void {
  act(() => {
    const element = createElement(Probe, { runs, motionKey });
    if (tree === null) tree = create(element);
    else tree.update(element);
  });
}

const latest = (): boolean | undefined => seen.at(-1);
const advance = (ms: number): void => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

beforeEach(() => {
  vi.useFakeTimers();
  seen.length = 0;
});

afterEach(() => {
  act(() => tree?.unmount());
  tree = null;
  vi.useRealTimers();
  resetPerfOffForTest();
});

describe("useMotionRest", () => {
  it("plays for its first stretch, then rests", () => {
    render(true, "working");
    expect(latest()).toBe(false);
    advance(MOTION_REST_AFTER_MS - 1);
    expect(latest()).toBe(false);
    advance(1);
    expect(latest()).toBe(true);
  });

  it("plays again when the motion changes, even back to one that rested", () => {
    render(true, "working");
    advance(MOTION_REST_AFTER_MS);
    expect(latest()).toBe(true);
    render(true, "thinking");
    expect(latest()).toBe(false);
    render(true, "working");
    expect(latest()).toBe(false);
    advance(MOTION_REST_AFTER_MS);
    expect(latest()).toBe(true);
  });

  it("starts the time again after the loop stopped, such as the screen leaving the front", () => {
    render(true, "working");
    advance(MOTION_REST_AFTER_MS);
    render(false, "working");
    expect(latest()).toBe(false);
    render(true, "working");
    expect(latest()).toBe(false);
    advance(MOTION_REST_AFTER_MS - 1);
    expect(latest()).toBe(false);
  });

  it("never rests a loop that is not running", () => {
    render(false, "working");
    advance(MOTION_REST_AFTER_MS * 3);
    expect(latest()).toBe(false);
  });

  it("never rests with the android-motion-rest switch off", () => {
    setPerfOff(["android-motion-rest"]);
    render(true, "working");
    advance(MOTION_REST_AFTER_MS * 3);
    expect(latest()).toBe(false);
  });
});
