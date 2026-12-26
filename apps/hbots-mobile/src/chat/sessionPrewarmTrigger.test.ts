import { describe, expect, it } from "vite-plus/test";

import { createSessionPrewarmTrigger } from "./sessionPrewarmTrigger";

function setup() {
  let now = 1_000_000;
  const due = createSessionPrewarmTrigger(() => now);
  return {
    due,
    wait: (ms: number) => {
      now += ms;
    },
  };
}

describe("when typing prewarms a chat's session", () => {
  it("fires on the first typed character and not on the next ones", () => {
    const { due } = setup();

    expect([due("chat-1", "h"), due("chat-1", "he"), due("chat-1", "hey")]).toEqual([
      true,
      false,
      false,
    ]);
  });

  it("does not fire for an emptied box", () => {
    const { due } = setup();

    expect(due("chat-1", "")).toBe(false);
    expect(due("chat-1", "  \n")).toBe(false);
    expect(due("chat-1", "h")).toBe(true);
  });

  it("fires again for typing a minute later, when the session may be gone", () => {
    const { due, wait } = setup();
    due("chat-1", "h");

    wait(59_999);
    expect(due("chat-1", "he")).toBe(false);
    wait(1);
    expect(due("chat-1", "hey")).toBe(true);
  });

  it("keeps each chat's own time", () => {
    const { due } = setup();
    due("chat-1", "h");

    expect(due("chat-2", "h")).toBe(true);
  });
});
