import { describe, expect, it } from "vite-plus/test";

import { isRateLimitStale } from "./botSummaries.ts";
import type { EnvironmentThreadShell } from "./threadShell.ts";

// 1.67.92: two Google accounts are two Antigravity instances with the same driver.
// A limit on one account must not pin a bot that now runs on the other, and a reply
// on the other account must not clear the first account's limit.

const limited = (instanceId: string) =>
  ({
    id: `limited-${instanceId}`,
    latestTurn: null,
    session: {
      status: "error",
      providerInstanceId: instanceId,
      providerName: "antigravity",
      providerRetry: { provider: "antigravity", observedAt: "2026-12-01T10:00:00.000Z" },
      updatedAt: "2026-12-01T10:00:00.000Z",
    },
  }) as unknown as EnvironmentThreadShell;

const replied = (instanceId: string) =>
  ({
    id: `replied-${instanceId}`,
    latestTurn: { state: "completed", completedAt: "2026-12-01T10:05:00.000Z" },
    session: {
      status: "ready",
      providerInstanceId: instanceId,
      providerName: "antigravity",
      updatedAt: "2026-12-01T10:05:00.000Z",
    },
  }) as unknown as EnvironmentThreadShell;

const names = (instanceId: string) => new Set([instanceId, "antigravity"]);

describe("rate limits across two accounts of one provider", () => {
  it("lets go of a limit on the account the bot no longer uses", () => {
    const shell = limited("antigravity");
    expect(
      isRateLimitStale(shell, [], undefined, names("antigravity-work"), "antigravity-work"),
    ).toBe(true);
    expect(isRateLimitStale(shell, [], undefined, names("antigravity"), "antigravity")).toBe(false);
  });

  it("keeps a limit when only the other account replied since", () => {
    const shell = limited("antigravity");
    expect(
      isRateLimitStale(
        shell,
        [replied("antigravity-work")],
        undefined,
        names("antigravity"),
        "antigravity",
      ),
    ).toBe(false);
    expect(
      isRateLimitStale(
        shell,
        [replied("antigravity")],
        undefined,
        names("antigravity"),
        "antigravity",
      ),
    ).toBe(true);
  });
});
