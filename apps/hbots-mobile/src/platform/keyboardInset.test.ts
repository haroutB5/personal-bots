import { describe, expect, it } from "vite-plus/test";

import { keyboardRemainder, nextBaseBottom } from "./keyboardInset";

describe("keyboardRemainder", () => {
  it("returns the whole keyboard when the window did not shrink", () => {
    expect(keyboardRemainder({ baseBottom: 785, frameBottom: 785, keyboardHeight: 299 })).toBe(299);
  });

  it("returns nothing when the window already shrank by the keyboard", () => {
    expect(keyboardRemainder({ baseBottom: 785, frameBottom: 486, keyboardHeight: 299 })).toBe(0);
  });

  it("returns only the part the window resize did not cover", () => {
    expect(keyboardRemainder({ baseBottom: 785, frameBottom: 600, keyboardHeight: 299 })).toBe(114);
  });

  it("ignores a hidden keyboard and an unmeasured container", () => {
    expect(keyboardRemainder({ baseBottom: 785, frameBottom: 785, keyboardHeight: 0 })).toBe(0);
    expect(keyboardRemainder({ baseBottom: 0, frameBottom: 0, keyboardHeight: 299 })).toBe(0);
  });
});

describe("nextBaseBottom", () => {
  it("keeps the closed height across a hide with no new layout, so the second open is padded", () => {
    // First open: measured closed at 785, edge-to-edge window stays 785.
    let base = nextBaseBottom({ previous: null, layoutBottom: 785, keyboardOpen: false });
    expect(
      keyboardRemainder({ baseBottom: base ?? 0, frameBottom: 785, keyboardHeight: 299 }),
    ).toBe(299);
    // Keyboard hides: edge-to-edge sends no layout, so base must survive.
    // Second open, still no layout event.
    expect(base).toBe(785);
    expect(
      keyboardRemainder({ baseBottom: base ?? 0, frameBottom: 785, keyboardHeight: 299 }),
    ).toBe(299);
    // A layout while the keyboard is open never replaces the closed height.
    base = nextBaseBottom({ previous: base, layoutBottom: 486, keyboardOpen: true });
    expect(base).toBe(785);
  });

  it("pads a container first laid out with the keyboard already up", () => {
    // A new chat opened from a focused text box: no closed-keyboard layout ever happened.
    let base = nextBaseBottom({ previous: null, layoutBottom: 785, keyboardOpen: true });
    expect(base).toBe(785);
    expect(
      keyboardRemainder({ baseBottom: base ?? 0, frameBottom: 785, keyboardHeight: 299 }),
    ).toBe(299);
    // The next closed-keyboard layout replaces the stand-in.
    base = nextBaseBottom({ previous: base, layoutBottom: 800, keyboardOpen: false });
    expect(base).toBe(800);
    // An unmeasured container still gives nothing to stand in.
    expect(nextBaseBottom({ previous: null, layoutBottom: 0, keyboardOpen: true })).toBeNull();
  });

  it("takes a new closed-keyboard layout, such as a rotation", () => {
    expect(nextBaseBottom({ previous: 785, layoutBottom: 360, keyboardOpen: false })).toBe(360);
  });
});
