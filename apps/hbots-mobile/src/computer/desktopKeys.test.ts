import { PersonalDesktopViewInput } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  DESKTOP_MORE_KEYS,
  comboString,
  createSoftEnterFilter,
  desktopKey,
  desktopTextInputs,
  softKeyName,
  superKeyLabel,
  toggleSticky,
} from "./desktopKeys";

// The same encoder the live view sends with (liveView.ts needs the native view).
const encode = Schema.encodeSync(Schema.fromJsonString(PersonalDesktopViewInput));
const decode = Schema.decodeUnknownSync(PersonalDesktopViewInput);
const roundTrip = (message: PersonalDesktopViewInput) => decode(JSON.parse(encode(message)));

describe("desktop keys", () => {
  it("orders modifiers the way the server parses them", () => {
    expect(comboString(new Set(["shift", "ctrl"] as const), "left")).toBe("ctrl+shift+left");
    expect(comboString(new Set(["win"] as const), null)).toBe("win");
    expect(comboString(new Set(), "+")).toBe("plus");
  });

  it("uses up the armed modifiers on the next key", () => {
    expect(desktopKey("tab", new Set(["alt"] as const))).toEqual({ _tag: "Keys", keys: "alt+tab" });
    expect(desktopKey("esc")).toEqual({ _tag: "Keys", keys: "esc" });
  });

  it("types text as text, and makes Ctrl then c a combination", () => {
    expect(desktopTextInputs("hello")).toEqual([{ _tag: "Text", text: "hello" }]);
    expect(desktopTextInputs("c", new Set(["ctrl"] as const))).toEqual([
      { _tag: "Keys", keys: "ctrl+c" },
    ]);
    expect(desktopTextInputs("Ab", new Set(["ctrl"] as const))).toEqual([
      { _tag: "Keys", keys: "ctrl+shift+a" },
      { _tag: "Text", text: "b" },
    ]);
    expect(desktopTextInputs("")).toEqual([]);
  });

  it("splits long pasted text into chunks the server accepts", () => {
    const inputs = desktopTextInputs("x".repeat(1_201));
    expect(inputs.map((input) => (input._tag === "Text" ? input.text.length : 0))).toEqual([
      500, 500, 201,
    ]);
  });

  it("names the phone keyboard's non-text keys", () => {
    expect(softKeyName("Backspace")).toBe("backspace");
    expect(softKeyName("Enter")).toBe("enter");
    expect(softKeyName("Escape")).toBe("esc");
    expect(softKeyName("a")).toBeNull();
  });

  it("sends one Enter when Android reports a press as both a key press and a submit", () => {
    let clock = 1_000;
    const passes = createSoftEnterFilter(() => clock);
    expect(passes("keyPress")).toBe(true);
    clock += 20;
    expect(passes("submit")).toBe(false);
    // The pair is spent: the next press is a new Enter, from either source.
    clock += 20;
    expect(passes("submit")).toBe(true);
    clock += 400;
    expect(passes("keyPress")).toBe(true);
  });

  it("keeps two quick Enters from the same source, and a late twin", () => {
    let clock = 0;
    const passes = createSoftEnterFilter(() => clock);
    expect(passes("submit")).toBe(true);
    clock += 30;
    expect(passes("submit")).toBe(true);
    clock += 200;
    expect(passes("keyPress")).toBe(true);
  });

  it("arms and disarms one modifier at a time", () => {
    const once = toggleSticky(new Set(), "ctrl");
    expect([...once]).toEqual(["ctrl"]);
    expect([...toggleSticky(once, "ctrl")]).toEqual([]);
  });

  it("calls the Windows key Super on Linux", () => {
    expect(superKeyLabel("Super+Shift+F12")).toBe("Super");
    expect(superKeyLabel("Esc")).toBe("Win");
    expect(superKeyLabel(undefined)).toBe("Win");
  });

  it("sends only messages the contract accepts", () => {
    const messages: PersonalDesktopViewInput[] = [
      desktopKey("left", new Set(["shift"] as const)),
      ...desktopTextInputs("Ab\nc", new Set(["ctrl"] as const)),
      ...DESKTOP_MORE_KEYS.map((item) => ({ _tag: "Keys" as const, keys: item.keys })),
      { _tag: "Control" as const, on: true },
      {
        _tag: "Pointer" as const,
        action: "click" as const,
        x: 10,
        y: 10,
        frameWidth: 1312,
        frameHeight: 820,
        button: "right" as const,
        modifiers: ["ctrl" as const],
        seq: 3,
      },
      {
        _tag: "Scroll" as const,
        x: 10,
        y: 10,
        frameWidth: 1312,
        frameHeight: 820,
        deltaX: 0,
        deltaY: -240,
      },
    ];
    for (const message of messages) {
      expect(() => roundTrip(message)).not.toThrow();
    }
  });
});
