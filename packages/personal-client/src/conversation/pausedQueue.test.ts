import type { OrchestrationV2Run } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { pausedQueueLabel, pausedQueueMessageIds } from "./pausedQueue.ts";

const run = (id: string, status: string, queueHeld?: boolean) =>
  ({ id, status, userMessageId: `m-${id}`, queueHeld }) as unknown as OrchestrationV2Run;
const heldIds = (...runs: ReadonlyArray<OrchestrationV2Run>) => {
  const held = pausedQueueMessageIds({ runs });
  return held === null ? null : [...held];
};

describe("pausedQueueMessageIds", () => {
  it("lists the messages held behind a stopped turn", () => {
    expect(
      heldIds(run("1", "interrupted"), run("2", "queued", true), run("3", "queued", true)),
    ).toEqual(["m-2", "m-3"]);
  });

  it.each(["preparing", "starting", "running", "waiting", "queued"])(
    "is not paused while another run is %s",
    (status) => {
      expect(heldIds(run("1", "queued", true), run("2", status))).toBeNull();
    },
  );

  it("is not paused without a held message", () => {
    expect(heldIds(run("1", "completed"), run("2", "cancelled", true))).toBeNull();
    expect(heldIds()).toBeNull();
  });
});

describe("pausedQueueLabel", () => {
  it("counts the waiting messages", () => {
    expect(pausedQueueLabel(1)).toBe("Paused · 1 message waiting");
    expect(pausedQueueLabel(2)).toBe("Paused · 2 messages waiting");
  });
});
