import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import type { PersonalThreadEvent } from "../engine/PersonalEngine.ts";
import { keepRunning, turnEndedThread } from "./PersonalDeviceAutoCloseReactor.ts";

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

describe("PersonalDeviceAutoCloseReactor watch loops (1.67.81)", () => {
  it.effect("restart after a defect or an end, and stop with the layer", () =>
    Effect.gen(function* () {
      let runs = 0;
      // First run dies, second ends, third keeps watching.
      const loop = Effect.suspend(() => {
        runs += 1;
        return runs === 1
          ? Effect.die(new Error("stream defect"))
          : runs === 2
            ? Effect.void
            : Effect.never;
      });
      const fiber = yield* Effect.forkChild(
        Effect.scoped(Effect.andThen(keepRunning(loop, "test watch"), Effect.never)),
      );
      yield* TestClock.adjust("1 second");
      expect(runs).toBe(1);
      yield* TestClock.adjust("5 seconds");
      expect(runs).toBe(2);
      yield* TestClock.adjust("5 seconds");
      expect(runs).toBe(3);
      yield* TestClock.adjust("1 minute");
      expect(runs).toBe(3);
      yield* Fiber.interrupt(fiber);
    }),
  );
});
