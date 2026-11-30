import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vite-plus/test";
import { PersonalMemoryId, type PersonalMemoryRulesUsage } from "@t3tools/contracts";
import type { KeyValueStore } from "@hbots/personal-client/ports/keyValueStore";

vi.mock("react-native", async () => {
  const { createElement: h } = await import("react");
  const host = (name: string) => (props: Record<string, unknown>) =>
    h(name, props, props.children as never);
  return {
    View: host("View"),
    Text: host("Text"),
    Pressable: host("Pressable"),
    StyleSheet: { create: <T>(styles: T) => styles, hairlineWidth: 1 },
  };
});

vi.mock("../../ui/icons", async () => {
  const { createElement: h } = await import("react");
  return { IconX: (props: Record<string, unknown>) => h("IconX", props) };
});

import { RulesUsageCard } from "./RulesUsageCard";

const usage = (
  level: PersonalMemoryRulesUsage["level"],
  leftOut: ReadonlyArray<string> = [],
): PersonalMemoryRulesUsage => ({
  maxEntries: 60,
  maxChars: 24_000,
  warnShare: 0.8,
  level,
  scoping: true,
  rows: [
    {
      botId: "bot-a",
      botName: "pstack (12 bots)",
      entries: 50,
      chars: 20_000,
      globalRules: 30,
      appRules: 20,
      entryShare: 50 / 60,
      charShare: 20_000 / 24_000,
      share: 50 / 60,
      leftOut: leftOut.map((id) => ({ memoryId: PersonalMemoryId.make(id), content: id })),
    },
  ],
});

const memoryKv = (): KeyValueStore => {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
    subscribe: () => () => undefined,
  };
};

function render(value: PersonalMemoryRulesUsage, kv: KeyValueStore, onOpenMemory = vi.fn()) {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(
      createElement(RulesUsageCard, { usage: value, threadId: "thread-1", kv, onOpenMemory }),
    );
  });
  return renderer;
}

const text = (renderer: ReactTestRenderer) =>
  renderer.root
    .findAllByType("Text" as never)
    .map((node) => node.props.children)
    .flat()
    .filter((part) => typeof part === "string")
    .join("");

describe("RulesUsageCard in a chat (1.67.76)", () => {
  it("shows nothing at the near level: that warning stays on the Memory screen", () => {
    expect(render(usage("near"), memoryKv()).toJSON()).toBeNull();
    expect(render(usage("ok"), memoryKv()).toJSON()).toBeNull();
  });

  it("shows one line when rules are left out, and View opens the Memory screen", () => {
    const onOpenMemory = vi.fn();
    const renderer = render(usage("over", ["rule-1", "rule-2"]), memoryKv(), onOpenMemory);
    expect(renderer.root.findAllByType("View" as never)).toHaveLength(1);
    expect(text(renderer)).toBe("2 rules are over the limit, left out of some chats · View");
    const [open] = renderer.root.findAllByType("Pressable" as never);
    act(() => open!.props.onPress());
    expect(onOpenMemory).toHaveBeenCalledOnce();
  });

  it("dismiss hides it in this chat until the left-out set changes", () => {
    const kv = memoryKv();
    const first = render(usage("over", ["rule-2", "rule-1"]), kv);
    const dismiss = first.root.findByProps({ accessibilityLabel: "Dismiss" });
    act(() => dismiss.props.onPress());
    expect(first.toJSON()).toBeNull();
    // Reopening the chat with the same rules left out (in any order): still hidden.
    expect(render(usage("over", ["rule-1", "rule-2"]), kv).toJSON()).toBeNull();
    // Another rule left out: it shows again.
    const changed = render(usage("over", ["rule-1", "rule-2", "rule-3"]), kv);
    expect(text(changed)).toContain("3 rules are over the limit");
  });
});
