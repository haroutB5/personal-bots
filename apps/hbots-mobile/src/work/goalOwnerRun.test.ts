import * as NodeFS from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  GOAL_OWNER_ACTION_DEADLINE_MS,
  GOAL_OWNER_ACTION_FAILED,
  GOAL_OWNER_ACTION_LATE,
  makeOwnerActionGate,
  settleGoalOwnerAction,
} from "./goalOwnerRun";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

const never = () => new Promise<never>(() => undefined);

describe("settleGoalOwnerAction", () => {
  it("passes the server's answer through", async () => {
    await expect(settleGoalOwnerAction(Promise.resolve("ok"), () => null)).resolves.toBeNull();
    await expect(
      settleGoalOwnerAction(Promise.resolve("refused"), (outcome) => `said ${outcome}`),
    ).resolves.toBe("said refused");
  });

  it("gives the button back with a message after 30 s with no answer", async () => {
    let settled: string | null | undefined;
    void settleGoalOwnerAction(never(), () => null).then((message) => {
      settled = message;
    });
    await vi.advanceTimersByTimeAsync(GOAL_OWNER_ACTION_DEADLINE_MS - 1);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(GOAL_OWNER_ACTION_LATE);
    expect(GOAL_OWNER_ACTION_DEADLINE_MS).toBe(30_000);
  });

  it("a send that throws reads as a failure, not a hang", async () => {
    await expect(
      settleGoalOwnerAction(Promise.reject(new Error("socket closed")), () => null),
    ).resolves.toBe(GOAL_OWNER_ACTION_FAILED);
  });
});

describe("makeOwnerActionGate", () => {
  it("ignores a second tap on the same goal while the first is out", async () => {
    const gate = makeOwnerActionGate();
    let release: () => void = () => undefined;
    const sends: Array<string> = [];
    const first = gate.run("g1", async () => {
      sends.push("first");
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    // Same frame: taken synchronously, so the second never starts.
    const second = gate.run("g1", async () => {
      sends.push("second");
    });
    await expect(second).resolves.toBe(false);
    // Another goal is not held up.
    await expect(gate.run("g2", async () => void sends.push("other"))).resolves.toBe(true);
    release();
    await expect(first).resolves.toBe(true);
    expect(sends).toEqual(["first", "other"]);
    // Free again once it settled.
    await expect(gate.run("g1", async () => void sends.push("third"))).resolves.toBe(true);
    expect(sends).toEqual(["first", "other", "third"]);
  });

  it("is released when the work throws", async () => {
    const gate = makeOwnerActionGate();
    await expect(
      gate.run("g1", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(gate.run("g1", async () => undefined)).resolves.toBe(true);
  });
});

describe("the goal sheet's owner actions", () => {
  const sheet = NodeFS.readFileSync(new URL("./ProjectSheet.tsx", import.meta.url), "utf8");
  const hook = NodeFS.readFileSync(new URL("./useGoalOwnerAction.ts", import.meta.url), "utf8");

  it("go through the gate, send the step the owner saw, and close only that goal's sheet", () => {
    expect(sheet).toContain("gate.run(projectId,");
    expect(sheet).toContain("onOwnerAction(projectId, option.action, stepLabel)");
    expect(sheet).toContain("else if (shownProjectId.current === projectId) onClose();");
    expect(hook).toContain("settleGoalOwnerAction(");
    expect(hook).toContain("{ stepLabel }");
  });
});
