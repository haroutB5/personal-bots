// A looping avatar rests as the still drawing after 15 s, and the finish hop still plays when
// the work really ends (1.67.82 review: resting must not spend the "done" hop mid-turn).
import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
vi.mock("../motion/useAppState", () => ({ useAppState: () => "active" }));
vi.mock("../motion/useReducedMotion", () => ({ useReducedMotion: () => false }));
vi.mock("../shell/BotAvatarArt", async () => {
  const { createElement: h } = await import("react");
  return { BotAvatarArt: () => h("Still", null) };
});
vi.mock("./MotionAvatar", async () => {
  const { createElement: h } = await import("react");
  return {
    MotionAvatar: ({ playback }: { playback: { state: string } }) =>
      h("Moving", { state: playback.state }),
  };
});

const { LiveAvatarFace } = await import("./LiveAvatarFace");
const { MOTION_REST_AFTER_MS } = await import("../motion/motionRest");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let tree: ReactTestRenderer | null = null;

function render(motion: string): void {
  act(() => {
    const element = createElement(LiveAvatarFace, {
      shape: "hexagon",
      color: "#f60",
      size: 32,
      motion,
    } as never);
    if (tree === null) tree = create(element);
    else tree.update(element);
  });
}

function drawn(): { readonly type: string; readonly state?: string } {
  const json = tree!.toJSON() as { type: string; props: { state?: string } };
  return { type: json.type, ...(json.props.state ? { state: json.props.state } : {}) };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => tree?.unmount());
  tree = null;
  vi.useRealTimers();
});

describe("LiveAvatarFace motion rest", () => {
  it("loops, rests as the still drawing, then plays the finish hop when the work ends", () => {
    render("working");
    expect(drawn()).toEqual({ type: "Moving", state: "working" });
    act(() => {
      vi.advanceTimersByTime(MOTION_REST_AFTER_MS);
    });
    expect(drawn()).toEqual({ type: "Still" });
    render("idle");
    expect(drawn()).toEqual({ type: "Moving", state: "done" });
  });

  it("plays again when the motion changes after a rest", () => {
    render("thinking");
    act(() => {
      vi.advanceTimersByTime(MOTION_REST_AFTER_MS);
    });
    expect(drawn()).toEqual({ type: "Still" });
    render("working");
    expect(drawn()).toEqual({ type: "Moving", state: "working" });
  });
});
