// The header status stays one line whatever the live line says, so a status flip never changes
// the header's height (1.67.74 wrapped to two lines: the chat jumped 10 dp on every flip).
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
    StyleSheet: { create: <T>(styles: T): T => styles },
  };
});

const { ChatStatusText } = await import("./ChatStatusText");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let tree: ReactTestRenderer | null = null;

afterEach(() => {
  act(() => tree?.unmount());
  tree = null;
});

function render(props: {
  readonly stateLabel: string;
  readonly liveLine: string | null;
  readonly modelLabel: string | null;
}) {
  act(() => {
    tree = create(createElement(ChatStatusText, props));
  });
  return tree!.root;
}

const LONG =
  "Running: Wait for frames through the tube ride and the gate log, then check every frame count";

describe("chat header status", () => {
  it("is one line with an ellipsis for a live line far wider than a phone", () => {
    const root = render({ stateLabel: "Working", liveLine: LONG, modelLabel: "Sonnet 5.5" });
    const outer = root.findAll((node) => (node.type as unknown) === "Text")[0]!;
    expect(outer.props.numberOfLines).toBe(1);
    expect(outer.props.ellipsizeMode).toBe("tail");
    expect(root.findByProps({ testID: "chat-live-status" }).props.children).toBe(` · ${LONG}`);
  });

  it("keeps the same line count for a short status, a long one and the model", () => {
    const lines = [
      { stateLabel: "Working", liveLine: LONG, modelLabel: null },
      { stateLabel: "Working", liveLine: "Writing reply…", modelLabel: null },
      { stateLabel: "Ready", liveLine: null, modelLabel: "Sonnet 5.5 · M" },
    ].map((props) => {
      const root = render(props);
      const outer = root.findAll((node) => (node.type as unknown) === "Text")[0]!;
      const style = outer.props.style as { lineHeight: number };
      const result = { lines: outer.props.numberOfLines, lineHeight: style.lineHeight };
      act(() => tree?.unmount());
      tree = null;
      return result;
    });
    expect(new Set(lines.map((line) => JSON.stringify(line))).size).toBe(1);
    expect(lines[0]).toEqual({ lines: 1, lineHeight: 18 });
  });
});
