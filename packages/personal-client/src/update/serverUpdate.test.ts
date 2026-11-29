import { describe, expect, it } from "vite-plus/test";

import {
  laptopHealthLines,
  newestLaptopHealth,
  parseLaptopHealth,
  parseLaptopHealthCheck,
  parseServerUpdate,
  serverUpdatePollMs,
  visibleServerUpdate,
  type ServerUpdate,
} from "./serverUpdate.ts";

const NOW = Date.parse("2026-11-12T23:30:00.000Z");
const THREAD = "e5c358fe-c812-4726-ab78-4a66a2303b56";

const answer = (phase: string, extra: Record<string, unknown> = {}): ServerUpdate => {
  const parsed = parseServerUpdate({
    phase,
    version: "1.67.14",
    previousVersion: "1.67.13",
    updatedAt: "2026-11-12T23:29:50.000Z",
    waiting: null,
    ...extra,
  });
  if (parsed === null) throw new Error("not an answer");
  return parsed;
};

const shown = (update: ServerUpdate, reachable = true, answeredAtMs = NOW) =>
  visibleServerUpdate({
    update,
    answeredAtMs,
    reachable,
    nowMs: NOW,
    nameOfThread: (threadId) => (threadId === THREAD ? "Poteto in Hbots" : null),
  });

describe("the server update status", () => {
  it("names who the update waits for and for how long", () => {
    const waiting = {
      since: "2026-11-12T23:26:00.000Z",
      busyThreadIds: [THREAD, "not-a-thread"],
      buildRunning: false,
      quietLooks: 0,
    };
    expect(shown(answer("waiting_for_idle", { waiting }))).toEqual({
      title: "Update 1.67.14 is waiting for the bots to finish",
      detail: "Busy now: Poteto in Hbots. Waiting 4 min.",
      tone: "notice",
    });
  });

  it("says a build holds it, or that the restart is close, when no chat is busy", () => {
    const base = { since: "2026-11-12T23:29:30.000Z", busyThreadIds: [], quietLooks: 0 };
    expect(
      shown(answer("waiting_for_idle", { waiting: { ...base, buildRunning: true } }))?.detail,
    ).toBe("A build is running. Waiting under 1 min.");
    expect(
      shown(
        answer("waiting_for_idle", { waiting: { ...base, buildRunning: false, quietLooks: 2 } }),
      )?.detail,
    ).toBe("All quiet. Restarting shortly. Waiting under 1 min.");
  });

  it("does not name a chat it cannot resolve", () => {
    const waiting = {
      since: null,
      busyThreadIds: ["11111111-1111-1111-1111-111111111111"],
      buildRunning: false,
      quietLooks: 0,
    };
    expect(shown(answer("waiting_for_idle", { waiting }))?.detail).toBe("A bot is still working.");
  });

  it("says restarting while the server is away after a phase that leads to a restart", () => {
    const lines = shown(answer("waiting_for_idle"), false);
    expect(lines?.title).toBe("Restarting the server for the update");
    expect(shown(answer("activating"))?.detail).toBe("Back in about a minute.");
    // Away for longer than a restart takes: the calm line goes.
    expect(shown(answer("waiting_for_idle"), false, NOW - 6 * 60_000)).toBeNull();
    // No update was under way: being away is not a restart.
    expect(shown(answer("live_verified"), false)).toBeNull();
  });

  it("says checking, then updated for ten seconds on this device, then nothing", () => {
    expect(shown(answer("smoking"))?.title).toBe("Checking update 1.67.14");
    const updated = (updatedFirstShownMs: number | null) =>
      visibleServerUpdate({
        update: answer("live_verified"),
        answeredAtMs: NOW,
        reachable: true,
        nowMs: NOW,
        updatedFirstShownMs,
      });
    expect(updated(null)?.title).toBe("Updated to 1.67.14");
    expect(updated(NOW - 9_000)?.title).toBe("Updated to 1.67.14");
    expect(updated(NOW - 10_000)).toBeNull();
  });

  it("names the version still running after a rollback", () => {
    expect(shown(answer("rolled_back"))).toEqual({
      title: "Update failed, still on 1.67.13",
      detail: null,
      tone: "problem",
    });
  });

  it("asks often during an update and rarely otherwise", () => {
    expect(serverUpdatePollMs(answer("waiting_for_idle"), true)).toBe(10_000);
    expect(serverUpdatePollMs(answer("live_verified"), true)).toBe(60_000);
    expect(serverUpdatePollMs(null, true)).toBe(60_000);
    expect(serverUpdatePollMs(answer("activating"), false)).toBe(5_000);
  });
});

const CRASH = {
  id: "service_manager",
  label: "Service manager",
  summary: "The laptop's system service manager is crashing (systemctl). Restart the laptop.",
};

describe("the laptop health banner", () => {
  it("rides the update status answer, absent from older servers", () => {
    const idle = parseServerUpdate({
      phase: null,
      version: null,
      previousVersion: null,
      updatedAt: null,
      waiting: null,
      health: { checkedAt: "2026-11-23T09:00:00.000Z", failing: [CRASH] },
    });
    expect(idle?.health).toEqual({
      checkedAtMs: Date.parse("2026-11-23T09:00:00.000Z"),
      failing: [CRASH],
    });
    // No update is running, so the update banner says nothing; the laptop banner still can.
    expect(
      visibleServerUpdate({ update: idle, answeredAtMs: NOW, reachable: true, nowMs: NOW }),
    ).toBeNull();
    expect(answer("live_verified").health).toBeNull();
  });

  it("keeps only well-formed problems, each at most once, and bounds every field", () => {
    const parsed = parseLaptopHealth({
      checkedAt: "not a time",
      failing: [
        CRASH,
        { ...CRASH, summary: "again" },
        { id: "Disk Space", label: "Disk space", summary: "Full." },
        { id: "disk_space", label: "", summary: "Full." },
        { id: "crashes", label: "Crashes", summary: 42 },
        "nonsense",
        null,
        { id: "failed_units", label: "x".repeat(90), summary: ` ${"y".repeat(500)} ` },
      ],
    });
    expect(parsed?.checkedAtMs).toBeNull();
    expect(parsed?.failing.map((problem) => problem.id)).toEqual([
      "service_manager",
      "failed_units",
    ]);
    expect(parsed?.failing[1]?.label).toHaveLength(40);
    expect(parsed?.failing[1]?.summary).toHaveLength(300);
    const many = parseLaptopHealth({
      failing: Array.from({ length: 30 }, (_, index) => ({
        id: `check_${String.fromCharCode(97 + (index % 26))}${index >= 26 ? "x" : ""}`,
        label: "L",
        summary: "S",
      })),
    });
    expect(many?.failing).toHaveLength(5);
    for (const damaged of [null, "x", [], { failing: "no" }, {}]) {
      expect(parseLaptopHealth(damaged)).toBeNull();
    }
  });

  it("reads the check-again answer down to its failing checks", () => {
    expect(
      parseLaptopHealthCheck({
        report: {
          checkedAt: "2026-11-23T09:05:00.000Z",
          status: "fail",
          durationMs: 40,
          checks: [
            { ...CRASH, status: "fail", fingerprint: "crash" },
            {
              id: "disk_space",
              label: "Disk space",
              summary: "Low.",
              status: "warn",
              fingerprint: "",
            },
          ],
        },
      }),
    ).toEqual({ checkedAtMs: Date.parse("2026-11-23T09:05:00.000Z"), failing: [CRASH] });
    expect(
      parseLaptopHealthCheck({ report: { checkedAt: "2026-11-23T09:05:00.000Z", checks: [] } })
        ?.failing,
    ).toEqual([]);
    // The server could not finish a check: not "healthy".
    expect(parseLaptopHealthCheck({ report: null })).toBeNull();
    expect(parseLaptopHealthCheck("oops")).toBeNull();
  });

  it("shows a fresh check at once, and a later poll after it", () => {
    const polled = { checkedAtMs: 1_000, failing: [CRASH] };
    const checked = { checkedAtMs: 2_000, failing: [] };
    expect(newestLaptopHealth(polled, checked)).toBe(checked);
    expect(newestLaptopHealth({ checkedAtMs: 3_000, failing: [CRASH] }, checked)?.failing).toEqual([
      CRASH,
    ]);
    expect(newestLaptopHealth(polled, null)).toBe(polled);
    expect(newestLaptopHealth(undefined, checked)).toBe(checked);
    expect(newestLaptopHealth(null, null)).toBeNull();
  });

  it("says what broke and what to do, and counts the rest", () => {
    expect(laptopHealthLines({ checkedAtMs: null, failing: [CRASH] })).toEqual({
      title: "Laptop problem",
      detail: CRASH.summary,
      key: `service_manager:${CRASH.summary}`,
    });
    const two = laptopHealthLines({
      checkedAtMs: null,
      failing: [CRASH, { id: "disk_space", label: "Disk space", summary: "Full." }],
    });
    expect(two?.title).toBe("2 laptop problems");
    expect(two?.detail).toBe(`${CRASH.summary} Also: disk space.`);
    expect(laptopHealthLines({ checkedAtMs: null, failing: [] })).toBeNull();
    expect(laptopHealthLines(null)).toBeNull();
    expect(laptopHealthLines(undefined)).toBeNull();
  });

  it("keeps a hidden banner hidden while only a number in the same problem changes", () => {
    const space = (summary: string) =>
      laptopHealthLines({
        checkedAtMs: null,
        failing: [{ id: "disk_space", label: "Disk space", summary }],
      })?.key;
    expect(space("Only 3.2 GB free (2% of 512 GB).")).toBe(
      space("Only 1,9 GB free (1% of 512 GB)."),
    );
    expect(space("Only 3.2 GB free.")).not.toBe(space("The data drive is read-only."));
    const crash = (summary: string) =>
      laptopHealthLines({
        checkedAtMs: null,
        failing: [{ id: "crashes", label: "Crashes", summary }],
      })?.key;
    expect(crash("systemctl crashed 2 times in the last hour.")).toBe(
      crash("systemctl crashed 5 times in the last hour."),
    );
    expect(crash("systemctl crashed 2 times in the last hour.")).not.toBe(
      crash("node crashed 2 times in the last hour."),
    );
  });
});
