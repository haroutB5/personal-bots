// New routine's Time box sat wholly behind the keyboard and New bot's instructions from line 4
// (Harout's 1.68.16): these pages did not react to the keyboard at all. The scrolling part has
// to end where the keyboard starts, so Android can bring the focused box into it.
import { act, createElement } from "react";
import type { ViewStyle } from "react-native";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type Listener = (event: { endCoordinates: { height: number } }) => void;

const keyboard = vi.hoisted(() => ({ listeners: new Map<string, Set<Listener>>() }));

vi.mock("react-native", async () => ({
  ...(await import("../chat/testSupport/reactNativeStub")),
  Keyboard: {
    isVisible: () => false,
    metrics: () => undefined,
    addListener: (name: string, listener: Listener) => {
      const set = keyboard.listeners.get(name) ?? new Set<Listener>();
      set.add(listener);
      keyboard.listeners.set(name, set);
      return { remove: () => set.delete(listener) };
    },
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 40, bottom: NAV_BAR, left: 0, right: 0 }),
}));
vi.mock("../shell/ScreenHeader", () => ({ ScreenHeader: () => null }));
vi.mock("../shell/BotAvatar", () => ({ BotAvatar: () => null }));

/** Harout's Oppo in dp. Android reports the keyboard without the navigation bar below it. */
const WINDOW = 785;
const HEADER = 96;
const NAV_BAR = 24;
const KEYBOARD = 275;

const { KeyboardScrollView } = await import("./KeyboardScrollView");
const { SettingsPage } = await import("../settings/SettingsUi");
const { ScreenScroll } = await import("../tasks/TaskUi");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let renderer: ReactTestRenderer;

const setKeyboard = (height: number) =>
  act(() => {
    const name = height > 0 ? "keyboardDidShow" : "keyboardDidHide";
    for (const listener of keyboard.listeners.get(name) ?? []) {
      listener({ endCoordinates: { height } });
    }
  });

/** The view that holds the scroll view, laid out from the header down to the window's edge. */
function frame(): ReactTestInstance {
  const found = renderer.root
    .findAll((node) => typeof node.type === "string" && node.props.onLayout !== undefined)
    .at(0);
  if (found === undefined) throw new Error("the page does not measure itself for the keyboard");
  return found;
}

const layOut = () =>
  act(() =>
    frame().props.onLayout({
      nativeEvent: { layout: { x: 0, y: HEADER, width: 360, height: WINDOW - HEADER } },
    }),
  );

const roomBelow = () =>
  (frame().props.style as ReadonlyArray<ViewStyle | null | undefined>).reduce(
    (room, style) => (style?.paddingBottom as number | undefined) ?? room,
    0,
  );

beforeEach(() => keyboard.listeners.clear());
afterEach(() => act(() => renderer.unmount()));

describe.each([
  ["a page of its own (New bot, Memory, Integrations)", () => createElement(KeyboardScrollView)],
  [
    "a settings page (Add provider)",
    () =>
      createElement(SettingsPage, { title: "Add provider" } as Parameters<typeof SettingsPage>[0]),
  ],
  [
    "a task page (New routine)",
    () => createElement(ScreenScroll, {} as Parameters<typeof ScreenScroll>[0]),
  ],
])("%s", (_name, page) => {
  it("ends at the keyboard while it is up and gets the room back after", () => {
    act(() => void (renderer = create(page())));
    layOut();
    expect(roomBelow()).toBe(0);
    setKeyboard(KEYBOARD);
    expect(roomBelow()).toBe(KEYBOARD + NAV_BAR);
    setKeyboard(0);
    expect(roomBelow()).toBe(0);
    setKeyboard(KEYBOARD);
    expect(roomBelow()).toBe(KEYBOARD + NAV_BAR);
  });
});
