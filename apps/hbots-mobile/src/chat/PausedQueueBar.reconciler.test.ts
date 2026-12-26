// The bar over the composer while the server holds the queue after Stop (26 Dec 2026).
import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", async () => {
  const { createElement: h } = await import("react");
  const component =
    (name: string) =>
    ({ children, ...props }: { children?: unknown; [key: string]: unknown }) =>
      h(name, props, children as never);
  return {
    Text: component("Text"),
    View: component("View"),
    Pressable: component("Pressable"),
    StyleSheet: { create: <T>(styles: T): T => styles, hairlineWidth: 1 },
  };
});
vi.mock("../ui/icons", () => ({ IconPlayerPlayFilled: () => null }));

const { PausedQueueBar } = await import("./PausedQueueBar");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let tree: ReactTestRenderer | null = null;
afterEach(() => {
  act(() => tree?.unmount());
  tree = null;
});

describe("PausedQueueBar", () => {
  it("resumes once per tap and can be tried again after the server refuses", async () => {
    let settle: () => void = () => undefined;
    const onResume = vi.fn(() => new Promise<void>((resolve) => (settle = resolve)));
    act(() => {
      tree = create(createElement(PausedQueueBar, { count: 2, onResume }));
    });
    const button = () => tree!.root.findByProps({ accessibilityLabel: "Resume" });
    expect(JSON.stringify(tree!.toJSON())).toContain("Paused · 2 messages waiting");

    act(() => button().props.onPress());
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(button().props.disabled).toBe(true);

    await act(async () => settle());
    expect(button().props.disabled).toBe(false);
  });
});
