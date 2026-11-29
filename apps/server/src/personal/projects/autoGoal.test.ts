import { describe, expect, it } from "vite-plus/test";

import { autoGoalOf, clipped } from "./autoGoal.ts";

describe("clipped", () => {
  it("keeps short text on one line", () => {
    expect(clipped("  Build\n the   APK ", 48, "x")).toBe("Build the APK");
    expect(clipped("a".repeat(48), 48, "x")).toBe("a".repeat(48));
  });

  it("cuts long text at a word near the end, marked with an ellipsis", () => {
    const title = "Port the CalTrack settings screen to Android and verify it on the emulator";
    const name = clipped(title, 48, "x");
    expect(name).toBe("Port the CalTrack settings screen to Android…");
    expect(name.length).toBeLessThanOrEqual(48);
  });

  it("cuts mid-word when no space is near the end, and never returns nothing", () => {
    expect(clipped("x".repeat(60), 40, "x")).toBe(`${"x".repeat(39)}…`);
    expect(clipped("   ", 40, "Delegated task")).toBe("Delegated task");
  });
});

describe("autoGoalOf", () => {
  it("names the goal after the task and ties its one step to the request", () => {
    expect(autoGoalOf("Build the 1.67.70 APK", "task-root")).toEqual({
      name: "Build the 1.67.70 APK",
      steps: [{ label: "Build the 1.67.70 APK", state: "doing", taskId: "task-root" }],
    });
    const long = autoGoalOf(
      "Investigate why the phone drops pushes after the app updates itself",
      "t",
    );
    expect(long.name.length).toBeLessThanOrEqual(48);
    expect(long.steps[0]!.label.length).toBeLessThanOrEqual(40);
  });
});
