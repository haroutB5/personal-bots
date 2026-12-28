// Inline sheets draw inside the page instead of a Modal. In 1.68.23 the App lock sheet sat in
// the page's scrolling list, mostly below the screen edge, and Back closed the page under an
// open sheet (This phone, Edit bot) instead of the sheet.
import { act, createElement, useState } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const back = vi.hoisted(() => ({
  listeners: [] as Array<() => boolean>,
  blocked: false,
}));

vi.mock("react-native", async () => {
  const { createElement: h } = await import("react");
  return {
    ...(await import("../chat/testSupport/reactNativeStub")),
    useWindowDimensions: () => ({ width: 360, height: 785 }),
    Keyboard: {
      isVisible: () => false,
      metrics: () => undefined,
      addListener: () => ({ remove: () => undefined }),
    },
    Modal: (props: Record<string, unknown>) =>
      props.visible === true ? h("Modal", props, props.children as never) : null,
    // As React Native: the newest listener runs first, until one says it took the press.
    BackHandler: {
      addEventListener: (_event: string, listener: () => boolean) => {
        back.listeners.push(listener);
        return {
          remove: () => {
            back.listeners = back.listeners.filter((entry) => entry !== listener);
          },
        };
      },
    },
  };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 40, bottom: 24, left: 0, right: 0 }),
}));
vi.mock("../motion/useSheetMotion", () => ({
  useSheetMotion: (visible: boolean) => ({
    mounted: visible,
    closing: false,
    backdropStyle: { opacity: 1 },
    panelStyle: { opacity: 1, transform: [] },
  }),
}));
vi.mock("../motion/useWindowTouch", () => ({ useWindowTouch: () => () => undefined }));
vi.mock("../shell/nativeBackRuntime", async () => {
  const { useEffect } = await import("react");
  return {
    useNativeBackBlocker: (active: boolean) =>
      useEffect(() => {
        if (!active) return;
        back.blocked = true;
        return () => {
          back.blocked = false;
        };
      }, [active]),
  };
});
vi.mock("../shell/ScreenHeader", () => ({ ScreenHeader: () => null }));
vi.mock("../ui/icons", () => ({ IconX: () => null, IconCheck: () => null }));

const { LockCoveredContext } = await import("../security/lockCover");
const { SettingsPage } = await import("../settings/SettingsUi");
const { ChoiceSheet } = await import("./ChoiceSheet");
const { SheetShell } = await import("./SheetShell");
const { SheetText } = await import("./SheetText");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CHOICES = ["Off", "Immediately", "After 1 minute", "After 5 minutes"].map((label) => ({
  value: label,
  label,
}));

let renderer: ReactTestRenderer;
const leavePage = vi.fn(() => true);

/** A settings page whose sheet is a child of the page, as This phone and Voice draw theirs. */
function Page({ covered = false }: { readonly covered?: boolean }) {
  const [open, setOpen] = useState(true);
  return createElement(
    LockCoveredContext.Provider,
    { value: { covered, coveredNow: () => covered } },
    createElement(
      SettingsPage,
      { title: "This phone" } as Parameters<typeof SettingsPage>[0],
      createElement(ChoiceSheet, {
        visible: open,
        title: "App lock",
        choices: CHOICES,
        value: "Off",
        onSelect: () => undefined,
        onClose: () => setOpen(false),
      }),
    ),
  );
}

const option = (label: string): ReactTestInstance | undefined =>
  renderer.root
    .findAll(
      (node) => (node.type as unknown) === "Pressable" && node.props.accessibilityLabel === label,
    )
    .at(0);
const pressBack = () =>
  act(() => {
    back.listeners.toReversed().some((listener) => listener());
  });

beforeEach(() => {
  leavePage.mockClear();
  // The navigator listens from the start and pops the page.
  back.listeners = [leavePage];
  back.blocked = false;
});
afterEach(() => act(() => renderer.unmount()));

/** As React Native's TextInput: it renders itself on every key, with whatever `value` it then has. */
const drawn: string[] = [];
function NativeField({ value, onKey }: { value: string; onKey: (text: string) => void }) {
  const [, setEvents] = useState(0);
  drawn.push(value);
  return createElement("NativeField", {
    press: (text: string) => {
      setEvents((count) => count + 1);
      onKey(text);
    },
  });
}
function NamePage() {
  const [draft, setDraft] = useState("Gem");
  return createElement(
    SettingsPage,
    { title: "Gemini" } as Parameters<typeof SettingsPage>[0],
    createElement(
      SheetShell,
      { visible: true, title: "Add account", onClose: () => undefined, inline: true },
      createElement(SheetText, {
        value: draft,
        onChangeText: setDraft,
        // eslint-disable-next-line react/no-children-prop -- the render function is a typed prop
        children: (text, onKey) => createElement(NativeField, { value: text, onKey }),
      }),
      createElement("Pressable", { accessibilityLabel: "Clear", clear: () => setDraft("") }),
    ),
  );
}

describe("a text field in an inline sheet", () => {
  it("never gets the text from before the last key, and still follows its owner", () => {
    act(() => void (renderer = create(createElement(NamePage))));
    const field = () =>
      renderer.root.findAll((node) => (node.type as unknown) === "NativeField")[0]!;
    drawn.length = 0;
    act(() => field().props.press("Gemi"));
    expect(new Set(drawn)).toEqual(new Set(["Gemi"]));
    act(() => option("Clear")!.props.clear());
    expect(drawn.at(-1)).toBe("");
  });
});

describe("an inline sheet on a settings page", () => {
  it("draws over the page, not inside its scrolling list", () => {
    act(() => void (renderer = create(createElement(Page))));
    for (const { label } of CHOICES) {
      let node: ReactTestInstance | null = option(label) ?? null;
      expect(node, label).not.toBeNull();
      while (node !== null) {
        expect(node.type as unknown, `${label} is inside the page's list`).not.toBe("ScrollView");
        node = node.parent;
      }
    }
  });

  it("takes Back and closes alone, then the page gets the next Back", () => {
    act(() => void (renderer = create(createElement(Page))));
    expect(back.blocked).toBe(true);
    pressBack();
    expect(option("Immediately")).toBeUndefined();
    expect(leavePage).not.toHaveBeenCalled();
    expect(back.blocked).toBe(false);
    pressBack();
    expect(leavePage).toHaveBeenCalledTimes(1);
  });

  it("leaves Back to the lock screen while the app is locked", () => {
    act(() => void (renderer = create(createElement(Page))));
    act(() => renderer.update(createElement(Page, { covered: true })));
    pressBack();
    expect(leavePage).toHaveBeenCalledTimes(1);
    expect(option("Immediately")).toBeDefined();
  });
});
