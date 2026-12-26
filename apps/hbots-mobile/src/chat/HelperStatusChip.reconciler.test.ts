// The helper status under the chat header: one ellipsised line while helpers run, a list on tap,
// and the list closes itself once the last helper finishes (Harout, 5 Dec 2026).
import type { HelperStatus } from "@hbots/personal-client/conversation/helperStatus";
import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { tokens } from "../shell/tokens";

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

vi.mock("../sheets/SheetShell", async () => {
  const { createElement: h } = await import("react");
  return {
    SheetShell: ({
      visible,
      title,
      children,
    }: {
      visible: boolean;
      title: string;
      children?: unknown;
    }) => (visible ? h("Sheet", { title }, children as never) : null),
  };
});

const { HelperStatusChip, HelperStatusSheet } = await import("./HelperStatusChip");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let tree: ReactTestRenderer | null = null;

afterEach(() => {
  act(() => tree?.unmount());
  tree = null;
});

const NOW = Date.UTC(2026, 11, 5, 19, 30, 0);

const STATUS: HelperStatus = {
  helpers: [
    {
      id: "a",
      title: "Fix the remote",
      modelLabel: "Sonnet 5.5 · M",
      wideLabel: "Sonnet 5.5 · Medium effort",
      startedAtMs: NOW - 5 * 60_000,
    },
    {
      id: "b",
      title: null,
      modelLabel: "Opus 5.5 · H",
      wideLabel: "Opus 5.5 · High effort",
      startedAtMs: null,
    },
  ],
  chipText: "2 helpers · Sonnet 5.5 M, Opus 5.5 H",
  accessibilityLabel: "2 helpers running: …. Shows the list.",
};

describe("helper status chip", () => {
  it("is one line with the count, models and efforts, and opens the list on tap", () => {
    const onPress = vi.fn();
    act(() => {
      tree = create(createElement(HelperStatusChip, { status: STATUS, live: true, onPress }));
    });
    const chip = tree!.root.findByProps({ testID: "helper-status-chip" });
    expect(chip.props.accessibilityLabel).toBe(STATUS.accessibilityLabel);
    const text = tree!.root.findAll((node) => (node.type as unknown) === "Text")[0]!;
    expect(text.props.numberOfLines).toBe(1);
    expect(text.props.children).toBe("2 helpers · Sonnet 5.5 M, Opus 5.5 H");
    act(() => chip.props.onPress());
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("keeps its place in a saved copy, but grey, still and with nothing to open", () => {
    const boxOf = (live: boolean) => {
      act(() => {
        tree = create(createElement(HelperStatusChip, { status: STATUS, live, onPress: vi.fn() }));
      });
      const chip = tree!.root.findByProps({ testID: "helper-status-chip" });
      const dot = Object.assign({}, ...chip.findByType("View" as never).props.style) as {
        readonly backgroundColor: string;
      };
      const seen = {
        box: chip.props.style({ pressed: false }) as unknown,
        disabled: chip.props.disabled as boolean,
        label: chip.props.accessibilityLabel as string,
        dot: dot.backgroundColor,
      };
      act(() => tree?.unmount());
      return seen;
    };
    const live = boxOf(true);
    const stale = boxOf(false);
    expect(stale.box).toEqual(live.box);
    expect(live).toMatchObject({ disabled: false, dot: tokens.working });
    expect(stale).toMatchObject({
      disabled: true,
      dot: tokens.textTertiary,
      label: "Last seen: 2 helpers · Sonnet 5.5 M, Opus 5.5 H",
    });
  });
});

describe("helper status sheet", () => {
  it("lists each helper with its model, effort in words and running time", () => {
    act(() => {
      tree = create(
        createElement(HelperStatusSheet, {
          visible: true,
          status: STATUS,
          nowMs: NOW,
          onClose: () => {},
        }),
      );
    });
    expect(tree!.root.findByType("Sheet" as never).props.title).toBe("2 helpers running");
    const rows = tree!.root.findAll(
      (node) => (node.type as unknown) === "View" && node.props.testID === "helper-status-row",
    );
    const texts = rows.map((row) =>
      row.findAll((node) => (node.type as unknown) === "Text").map((node) => node.props.children),
    );
    expect(texts).toEqual([
      ["Fix the remote", "Sonnet 5.5 · Medium effort · running 5 min"],
      ["Helper", "Opus 5.5 · High effort"],
    ]);
  });

  it("closes itself when the last helper finishes", () => {
    const onClose = vi.fn();
    act(() => {
      tree = create(
        createElement(HelperStatusSheet, { visible: true, status: STATUS, nowMs: NOW, onClose }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();
    act(() => {
      tree!.update(
        createElement(HelperStatusSheet, { visible: true, status: null, nowMs: NOW, onClose }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(tree!.root.findAllByType("Sheet" as never)).toHaveLength(0);
  });
});
