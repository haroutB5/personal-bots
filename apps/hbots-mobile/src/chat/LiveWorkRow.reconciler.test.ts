// The work row keeps one height from working to settled: it is the newest row of an inverted
// list, so any change in its height moves the whole chat (1.67.74: 22 dp working, 24 settled).
import { act, createElement } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { tokens } from "../shell/tokens";

vi.mock("react-native", async () => {
  const { createElement: h } = await import("react");
  const component =
    (name: string) =>
    ({ children, ...props }: { children?: unknown; [key: string]: unknown }) =>
      h(name, props, children as never);
  return {
    View: component("View"),
    Text: component("Text"),
    Pressable: component("Pressable"),
    StyleSheet: { create: <T>(styles: T): T => styles },
  };
});
vi.mock("../motion/PulseDot", async () => {
  const { createElement: h } = await import("react");
  return { PulseDot: () => h("PulseDot", null) };
});
vi.mock("../motion/TurnIcon", async () => {
  const { createElement: h } = await import("react");
  return { TurnIcon: () => h("TurnIcon", null) };
});
vi.mock("../ui/icons", () => ({ IconChevronRight: () => null }));

const { LiveWorkRow } = await import("./LiveWorkRow");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let tree: ReactTestRenderer | null = null;
afterEach(() => {
  act(() => tree?.unmount());
  tree = null;
});

interface BoxStyle {
  readonly minHeight?: number;
  readonly paddingVertical?: number;
  readonly lineHeight?: number;
}

/** The height Yoga gives a one-line row: its min height, or its text line plus padding. */
function rowHeight(row: ReactTestInstance): number {
  const style = row.props.style as BoxStyle;
  const text = row.findAll((node) => (node.type as unknown) === "Text")[0]!;
  const line = ([text.props.style].flat() as BoxStyle[]).find((s) => s?.lineHeight)!.lineHeight!;
  return Math.max(style.minHeight ?? 0, line + 2 * (style.paddingVertical ?? 0));
}

function render(work: unknown): ReactTestInstance {
  act(() => {
    tree = create(createElement(LiveWorkRow, { work: work as never }));
  });
  return tree!.root;
}

describe("live work row height", () => {
  it("is the same working and settled", () => {
    const working = render({
      phase: "working",
      runId: "r1",
      waitingOnBackground: false,
      current: null,
    });
    const workingHeight = rowHeight(working.findByProps({ accessibilityRole: "progressbar" }));
    act(() => tree?.unmount());

    const settled = render({
      phase: "settled",
      runId: "r1",
      durationMs: 125_000,
      summary: { count: 5, hasFailure: false },
      steps: [],
      deferredCount: 0,
    });
    const settledHeight = rowHeight(settled.findByProps({ accessibilityRole: "button" }));

    expect(workingHeight).toBe(24);
    expect(settledHeight).toBe(workingHeight);
  });

  it("stays the same in a saved copy, with a still grey dot instead of the live one", () => {
    const work = { phase: "working", runId: "r1", waitingOnBackground: false, current: null };
    act(() => {
      tree = create(createElement(LiveWorkRow, { work: work as never, live: false }));
    });
    const root = tree!.root;
    expect(root.findAllByType("PulseDot" as never)).toHaveLength(0);
    expect(root.findAllByProps({ accessibilityRole: "progressbar" })).toHaveLength(0);
    const row = root.findByProps({ accessibilityLabel: "Last seen working: Starting…" });
    expect(rowHeight(row)).toBe(24);
    const dot = row.findAll((node) => (node.type as unknown) === "View" && node !== row).at(-1)!;
    expect(Object.assign({}, ...dot.props.style)).toMatchObject({
      backgroundColor: tokens.textTertiary,
    });
  });
});
