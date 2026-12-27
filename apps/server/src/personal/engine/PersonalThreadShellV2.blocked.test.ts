/**
 * Upstream nightly 6859: a Claude turn that ends on an action Claude blocked is still a completed run,
 * marked `latestRunPermissionDenied`, which T3's own lists show as "Needs you" until it is opened.
 *
 * Harout's phone gets the personal shell, which has no such mark. The chat must read as finished with a
 * reply to look at: a turn that still counts as running would show Working for good.
 */
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { toV1ThreadShell } from "./PersonalThreadShellV2.ts";

const at = DateTime.makeUnsafe("2026-12-27T10:00:00.000Z");

const shell = (status: "completed" | "running") =>
  ({
    id: "thread-blocked",
    projectId: "project",
    title: "Blocked",
    status,
    latestRunId: "run-1",
    activeRunId: status === "running" ? "run-1" : null,
    latestRunRequestedAt: at,
    latestRunStartedAt: at,
    latestRunCompletedAt: status === "running" ? null : at,
    latestRunPermissionDenied: status === "completed",
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    lastError: null,
    archivedAt: null,
    settledAt: null,
    latestUserMessageAt: at,
    createdAt: at,
    updatedAt: at,
  }) as unknown as OrchestrationV2ThreadShell;

const personal = (status: "completed" | "running") =>
  toV1ThreadShell(shell(status), {
    titleState: null,
    providerRetry: null,
    providerName: "claudeAgent",
  } as unknown as Parameters<typeof toV1ThreadShell>[1]);

describe("a chat Claude stopped on a blocked action", () => {
  it("reaches the phone as a finished chat, not as one still working", () => {
    const blocked = personal("completed");
    expect(blocked.latestTurn).toMatchObject({
      state: "completed",
      completedAt: "2026-12-27T10:00:00.000Z",
    });
    expect(blocked.session).toMatchObject({ status: "ready", activeTurnId: null, lastError: null });
    expect(blocked.backgroundLiveness).toBeNull();
    // Nothing to approve or answer: the ask is in the bot's reply.
    expect(blocked.hasPendingApprovals || blocked.hasPendingUserInput).toBe(false);
    expect(personal("running").session?.status).toBe("running");
  });
});
