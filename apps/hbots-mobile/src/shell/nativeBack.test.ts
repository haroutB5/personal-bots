import { describe, expect, it } from "vite-plus/test";

import { createNativeBackGate } from "./nativeBack";

function recorder() {
  const calls: Array<number | null> = [];
  return { calls, native: { setNativeBack: (tag: number | null) => void calls.push(tag) } };
}

describe("native-first Back gate", () => {
  it("hands the focused chat's view to the native side, and clears it when the chat leaves", () => {
    const { calls, native } = recorder();
    const gate = createNativeBackGate(native);
    const chat = Symbol("chat");
    gate.setTarget(chat, 41);
    gate.setTarget(chat, null);
    expect(calls).toEqual([41, null]);
  });

  it("sends nothing new when nothing changed", () => {
    const { calls, native } = recorder();
    const gate = createNativeBackGate(native);
    const chat = Symbol("chat");
    gate.setTarget(chat, 41);
    gate.setTarget(chat, 41);
    gate.setEnabled(true);
    expect(calls).toEqual([41]);
  });

  it("keeps Back in JS while the lock or call screen is up", () => {
    const { calls, native } = recorder();
    const gate = createNativeBackGate(native);
    const chat = Symbol("chat");
    const lock = Symbol("lock");
    gate.setTarget(chat, 41);
    gate.block(lock, true);
    expect(calls.at(-1)).toBeNull();
    gate.block(lock, false);
    expect(calls.at(-1)).toBe(41);
  });

  it("lets a chat that left clear only its own target (a chip swaps chats)", () => {
    const { calls, native } = recorder();
    const gate = createNativeBackGate(native);
    const first = Symbol("first");
    const second = Symbol("second");
    gate.setTarget(first, 41);
    gate.setTarget(second, 52);
    gate.setTarget(first, null);
    expect(calls).toEqual([41, 52]);
  });

  it("turns off with the kill switch, and does nothing without the native module", () => {
    const { calls, native } = recorder();
    const gate = createNativeBackGate(native);
    gate.setTarget(Symbol("chat"), 41);
    gate.setEnabled(false);
    expect(calls).toEqual([41, null]);
    const none = createNativeBackGate(null);
    expect(() => none.setTarget(Symbol("chat"), 41)).not.toThrow();
  });
});
