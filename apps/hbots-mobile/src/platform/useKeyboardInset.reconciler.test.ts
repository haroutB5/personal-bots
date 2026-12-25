// The chat's message box must stay above the keyboard whatever happens around it (Harout,
// 25 Dec 2026: "1 helper" appeared above the chat while the keyboard was up and the box
// dropped 34 dp behind it). Drives the real hook through React Native's keyboard events.
import { act, createElement, useLayoutEffect } from "react";
import type { LayoutChangeEvent } from "react-native";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type Listener = (event: { endCoordinates: { height: number } }) => void;

const keyboard = vi.hoisted(() => ({
  height: 0,
  listeners: new Map<string, Set<(event: { endCoordinates: { height: number } }) => void>>(),
}));

vi.mock("react-native", () => ({
  Keyboard: {
    isVisible: () => keyboard.height > 0,
    metrics: () => (keyboard.height > 0 ? { height: keyboard.height } : undefined),
    addListener: (name: string, listener: Listener) => {
      const set = keyboard.listeners.get(name) ?? new Set<Listener>();
      set.add(listener);
      keyboard.listeners.set(name, set);
      return { remove: () => set.delete(listener) };
    },
  },
}));

const { useKeyboardInset } = await import("./useKeyboardInset");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Harout's Oppo in dp: the window, and a Gboard with and without its number row. */
const WINDOW = 785;
const KEYBOARD = 268;
const KEYBOARD_TALL = 311;
/** Status bar, header, status line and chat tabs above the chat body. */
const ABOVE = 180;
const HELPER_CHIP = 34;

let tree: ReactTestRenderer | null = null;
let inset: ReturnType<typeof useKeyboardInset>;

function Probe() {
  const value = useKeyboardInset();
  useLayoutEffect(() => {
    inset = value;
  });
  return null;
}

const mount = () => act(() => void (tree = create(createElement(Probe))));

/** Lays the chat body out from `top` to the bottom edge of a window `windowHeight` tall. */
const layOut = (top: number, windowHeight = WINDOW) =>
  act(() =>
    inset.onLayout({
      nativeEvent: { layout: { x: 0, y: top, width: 360, height: windowHeight - top } },
    } as LayoutChangeEvent),
  );

const setKeyboard = (height: number) =>
  act(() => {
    keyboard.height = height;
    const name = height > 0 ? "keyboardDidShow" : "keyboardDidHide";
    for (const listener of keyboard.listeners.get(name) ?? []) {
      listener({ endCoordinates: { height } });
    }
  });

beforeEach(() => {
  keyboard.height = 0;
  keyboard.listeners.clear();
});

afterEach(() => {
  act(() => tree?.unmount());
  tree = null;
});

describe("useKeyboardInset", () => {
  it("keeps the whole keyboard clear when a row appears above the chat while it is open", () => {
    mount();
    layOut(ABOVE);
    setKeyboard(KEYBOARD);
    expect(inset.padding).toBe(KEYBOARD);
    // A helper starts: its chip row pushes the top of the body down, the bottom edge stays.
    layOut(ABOVE + HELPER_CHIP);
    expect(inset.padding).toBe(KEYBOARD);
    expect(inset.frameHeight).toBe(WINDOW - ABOVE - HELPER_CHIP);
  });

  it("stays right after that keyboard closes with no new layout and opens again", () => {
    mount();
    layOut(ABOVE);
    setKeyboard(KEYBOARD);
    layOut(ABOVE + HELPER_CHIP);
    setKeyboard(0);
    expect(inset.padding).toBe(0);
    setKeyboard(KEYBOARD);
    expect(inset.padding).toBe(KEYBOARD);
  });

  it("leaves no gap when the row above goes away while the keyboard is open", () => {
    mount();
    layOut(ABOVE + HELPER_CHIP);
    setKeyboard(KEYBOARD);
    layOut(ABOVE);
    expect(inset.padding).toBe(KEYBOARD);
  });

  it("follows a keyboard that changes height while it is open", () => {
    mount();
    layOut(ABOVE);
    setKeyboard(KEYBOARD);
    setKeyboard(KEYBOARD_TALL);
    expect(inset.padding).toBe(KEYBOARD_TALL);
    setKeyboard(KEYBOARD);
    expect(inset.padding).toBe(KEYBOARD);
  });

  it("pads a chat opened with the keyboard already up, also once a row appears above it", () => {
    keyboard.height = KEYBOARD;
    mount();
    layOut(ABOVE);
    expect(inset.padding).toBe(KEYBOARD);
    layOut(ABOVE + HELPER_CHIP);
    expect(inset.padding).toBe(KEYBOARD);
  });

  it("still adds nothing in a window that resized for the keyboard itself", () => {
    mount();
    layOut(ABOVE);
    setKeyboard(KEYBOARD);
    layOut(ABOVE, WINDOW - KEYBOARD);
    expect(inset.padding).toBe(0);
    layOut(ABOVE + HELPER_CHIP, WINDOW - KEYBOARD);
    expect(inset.padding).toBe(0);
  });
});
