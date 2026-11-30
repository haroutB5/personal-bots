// The runtime's own Back listener (1.67.75 P2): a quick second Back from the Tasks tab during the
// native slide reached JS before the pop's event. The listener settled the chat off the stack but
// returned false, so with nothing left to go back to Android's default ran and the app went to
// the background. A Back that settled a native pop is handled: the slide is that Back's effect.
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  pending: null as number | null,
  sent: [] as Array<number | null>,
  backListeners: [] as Array<() => boolean>,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  BackHandler: {
    addEventListener: (_event: "hardwareBackPress", listener: () => boolean) => {
      native.backListeners.push(listener);
      return { remove: () => undefined };
    },
  },
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({
    setNativeBack: (tag: number | null) => void native.sent.push(tag),
    takeNativePop: () => {
      const tag = native.pending;
      native.pending = null;
      return tag;
    },
    addListener: () => ({ remove: () => undefined }),
  }),
}));

vi.mock("../perfFlags", () => ({
  androidPerfOptimizationOn: () => true,
  followPerfOff: (apply: () => void) => apply(),
}));

const { followNativeBackSwitch, nativeBackGate } = await import("./nativeBackRuntime");

/** Android runs the newest hardwareBackPress listener first and stops at the first true. */
const pressBack = (): boolean => native.backListeners.toReversed().some((listener) => listener());

describe("native Back runtime: a second Back during the slide", () => {
  beforeEach(() => {
    native.pending = null;
    native.sent.length = 0;
  });

  it("is handled when it settles the leaving chat, so the app does not go to the background", () => {
    followNativeBackSwitch();
    const left: Array<string> = [];
    nativeBackGate.setTarget(Symbol("chat"), 41, () => left.push("chat"));
    // First Back: the native side popped the chat and the slide runs; JS has not heard yet.
    native.pending = 41;
    // Second Back reaches JS before the pop's event (nothing beneath the Tasks tab handles it).
    expect(pressBack()).toBe(true);
    expect(left).toEqual(["chat"]);
  });

  it("falls through when there is no native pop to settle", () => {
    followNativeBackSwitch();
    expect(native.backListeners).toHaveLength(1);
    expect(pressBack()).toBe(false);
  });
});
