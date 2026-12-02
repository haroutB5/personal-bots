import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { PersonalThreadEvent } from "../engine/PersonalEngine.ts";
import { turnEndedThread } from "./PersonalDeviceAutoCloseReactor.ts";

const thread = ThreadId.make("thread-child");
const event = (fields: Record<string, unknown>) =>
  ({ threadId: thread, session: {}, ...fields }) as unknown as PersonalThreadEvent;

describe("PersonalDeviceAutoCloseReactor turn trigger (1.67.81)", () => {
  it("fires once per finished turn, whatever its outcome", () => {
    for (const outcome of [
      { _tag: "Completed" },
      { _tag: "Interrupted" },
      { _tag: "Failed", failure: { message: "boom", providerRetry: null } },
    ])
      expect(turnEndedThread(event({ _tag: "TurnEnded", outcome }))).toBe(thread);
  });

  it("waits out a failed turn the provider will retry", () => {
    expect(
      turnEndedThread(
        event({
          _tag: "TurnEnded",
          outcome: {
            _tag: "Failed",
            failure: { message: null, providerRetry: { kind: "rate_limited", retryAt: null } },
          },
        }),
      ),
    ).toBeNull();
  });

  it("ignores status changes: a completed chat turn settles in waiting, not idle", () => {
    for (const status of ["waiting", "idle", "error", "interrupted"])
      expect(turnEndedThread(event({ _tag: "StatusChanged", status }))).toBeNull();
  });
});
