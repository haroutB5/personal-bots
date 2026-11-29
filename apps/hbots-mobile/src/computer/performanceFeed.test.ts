import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_FEED,
  FEED_CONNECT_TIMEOUT_MS,
  FEED_HISTORY_SAMPLES,
  FEED_STALE_MS,
  FEED_STALL_MS,
  PERFORMANCE_STREAM_REQUEST,
  SSE_FRAME_MAX_CHARS,
  applyPerformanceEvent,
  createSseReader,
  feedDown,
  feedIsFresh,
  feedRetryDelayMs,
  parsePerformanceEvent,
  type PerformanceFeed,
} from "./performanceFeed";
import { SLOW, STATICS, group, sample } from "./performanceFixtures";
import { runPerformanceFeed, type FeedResponse } from "./usePerformanceFeed";

const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;

describe("createSseReader", () => {
  it("frames data lines split anywhere, with CR line ends and comments", () => {
    const got: string[] = [];
    const reader = createSseReader((data) => got.push(data));
    reader.push(': keepalive\r\n\r\ndata: {"a"');
    reader.push(":1}\r\n");
    reader.push("\r\ndata:x\ndata: y\n\nevent: other\nid: 3\n\n");
    expect(got).toEqual(['{"a":1}', "x\ny"]);
  });

  it("drops a frame that grows past the limit instead of keeping it", () => {
    const got: string[] = [];
    const reader = createSseReader((data) => got.push(data));
    reader.push(`data: ${"x".repeat(SSE_FRAME_MAX_CHARS + 1)}`);
    reader.push("\n\ndata: ok\n\n");
    expect(got).toEqual(["ok"]);
  });
});

describe("the feed", () => {
  const hello = {
    kind: "hello",
    statics: STATICS,
    slow: SLOW,
    history: [sample({ cpuPct: 5 }), sample({ cpuPct: null }), sample({ cpuPct: 7 })],
  };

  it("decodes only events of the contract", () => {
    expect(parsePerformanceEvent(JSON.stringify(hello))?.kind).toBe("hello");
    expect(parsePerformanceEvent(JSON.stringify({ kind: "sample", sample: { t: 1 } }))).toBeNull();
    expect(parsePerformanceEvent("not json")).toBeNull();
  });

  it("starts from the hello history and adds samples, groups and slow facts", () => {
    let feed = applyPerformanceEvent(
      EMPTY_FEED,
      parsePerformanceEvent(JSON.stringify(hello))!,
      100,
    );
    expect(feed).toMatchObject({ status: "live", cpuHistory: [5, 7], lastSampleAt: 100 });
    expect(feed.latest?.cpuPct).toBe(7);
    feed = applyPerformanceEvent(feed, { kind: "sample", sample: sample({ cpuPct: 40 }) }, 2_100);
    expect(feed.cpuHistory).toEqual([5, 7, 40]);
    expect(feed.lastSampleAt).toBe(2_100);
    feed = applyPerformanceEvent(
      feed,
      {
        kind: "groups",
        groups: {
          t: 2,
          cpu: [group()],
          mem: [group()],
          hbots: { server: group(), bots: group(), browser: group(), total: group() },
        },
      },
      2_200,
    );
    expect(feed.groups?.cpu).toHaveLength(1);
    feed = applyPerformanceEvent(feed, { kind: "slow", slow: { ...SLOW, batteryPct: 80 } }, 2_300);
    expect(feed.slow?.batteryPct).toBe(80);
  });

  it("keeps a bounded history", () => {
    let feed: PerformanceFeed = EMPTY_FEED;
    for (let i = 0; i < FEED_HISTORY_SAMPLES + 10; i += 1) {
      feed = applyPerformanceEvent(feed, { kind: "sample", sample: sample({ cpuPct: i }) }, i);
    }
    expect(feed.cpuHistory).toHaveLength(FEED_HISTORY_SAMPLES);
    expect(feed.cpuHistory.at(-1)).toBe(FEED_HISTORY_SAMPLES + 9);
  });

  it("is fresh only while samples keep coming on a live stream", () => {
    const feed = applyPerformanceEvent(EMPTY_FEED, { kind: "sample", sample: sample() }, 1_000);
    expect(feedIsFresh(feed, 1_000 + FEED_STALE_MS - 1)).toBe(true);
    expect(feedIsFresh(feed, 1_000 + FEED_STALE_MS)).toBe(false);
    expect(feedIsFresh(feedDown(feed), 1_001)).toBe(false);
    expect(feedIsFresh(EMPTY_FEED, 0)).toBe(false);
  });

  it("waits longer after each failure, up to 30 s", () => {
    expect([0, 1, 2, 3, 9].map(feedRetryDelayMs)).toEqual([2_000, 5_000, 10_000, 30_000, 30_000]);
  });
});

describe("runPerformanceFeed", () => {
  const encoder = new TextEncoder();
  const streamOf = (chunks: string[]): FeedResponse => ({
    ok: true,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
  });

  /** A request that never answers and ignores its abort, as a stuck 3G link can. */
  const NEVER = Symbol("never");

  const harness = (responses: Array<FeedResponse | Error | typeof NEVER>) => {
    let feed: PerformanceFeed = EMPTY_FEED;
    const timers: Array<{ run: () => void; ms: number }> = [];
    const deadlines: Array<{ run: () => void; ms: number; cleared: boolean }> = [];
    const signals: AbortSignal[] = [];
    const opened: Array<Promise<FeedResponse>> = [];
    // Resolves the wait for the n-th retry timer once the runner sets it.
    const timerWaits = new Map<number, () => void>();
    const deadlineWaits = new Map<number, () => void>();
    const stop = runPerformanceFeed({
      open: (signal) => {
        signals.push(signal);
        const next = responses.shift() ?? new Error("no more");
        const response =
          next === NEVER
            ? new Promise<FeedResponse>(() => undefined)
            : next instanceof Error
              ? Promise.reject(next)
              : Promise.resolve(next);
        opened.push(response);
        return response;
      },
      setDeadline: (run, ms) => {
        deadlines.push({ run, ms, cleared: false });
        deadlineWaits.get(deadlines.length)?.();
        return deadlines.length - 1;
      },
      clearDeadline: (handle) => {
        deadlines[handle as number]!.cleared = true;
      },
      update: (step) => {
        feed = step(feed);
      },
      now: () => 500,
      setTimer: (run, ms) => {
        timers.push({ run, ms });
        timerWaits.get(timers.length)?.();
        return timers.length;
      },
      clearTimer: () => undefined,
    });
    const timerSet = (count: number) =>
      timers.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => timerWaits.set(count, resolve));
    const deadlineSet = (count: number) =>
      deadlines.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => deadlineWaits.set(count, resolve));
    return { feed: () => feed, timers, deadlines, signals, opened, timerSet, deadlineSet, stop };
  };

  /** A stream that sends `chunks` and then stays open with nothing more, until cancelled. */
  const quietAfter = (chunks: string[]) => {
    const cancelled = { value: false };
    const response: FeedResponse = {
      ok: true,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        },
        cancel() {
          cancelled.value = true;
        },
      }),
    };
    return { response, cancelled };
  };

  it("folds the stream's frames into the feed, then reconnects when it ends", async () => {
    const text = frame({ kind: "sample", sample: sample({ cpuPct: 33 }) });
    const h = harness([streamOf([text.slice(0, 20), text.slice(20)])]);
    await h.timerSet(1);
    expect(h.feed().latest?.cpuPct).toBe(33);
    expect(h.feed().status).toBe("down");
    expect(h.timers.map((timer) => timer.ms)).toEqual([2_000]);
  });

  it("backs off while the server refuses, and resets once frames arrive", async () => {
    const h = harness([
      { ok: false, body: null },
      new Error("offline"),
      streamOf([frame({ kind: "slow", slow: SLOW })]),
      new Error("offline"),
    ]);
    await h.timerSet(1);
    h.timers[0]!.run();
    await h.timerSet(2);
    h.timers[1]!.run();
    await h.timerSet(3);
    h.timers[2]!.run();
    await h.timerSet(4);
    expect(h.timers.map((timer) => timer.ms)).toEqual([2_000, 5_000, 2_000, 5_000]);
    expect(h.feed().slow?.batteryPct).toBe(84);
  });

  it("asks for only the history the strip draws", () => {
    expect(PERFORMANCE_STREAM_REQUEST).toBe(
      `/api/personal/performance/stream?history=${FEED_HISTORY_SAMPLES}`,
    );
  });

  it("gives up a request that never answers, and tries again", async () => {
    const h = harness([NEVER, streamOf([frame({ kind: "slow", slow: SLOW })])]);
    await h.deadlineSet(1);
    expect(h.deadlines[0]!.ms).toBe(FEED_CONNECT_TIMEOUT_MS);
    expect(h.timers).toEqual([]);
    h.deadlines[0]!.run();
    await h.timerSet(1);
    expect(h.signals[0]!.aborted).toBe(true);
    expect(h.feed().status).toBe("down");
    expect(h.timers.map((timer) => timer.ms)).toEqual([2_000]);
    h.timers[0]!.run();
    await h.timerSet(2);
    expect(h.signals).toHaveLength(2);
    expect(h.feed().slow?.batteryPct).toBe(84);
    h.stop();
  });

  it("drops a stream that goes quiet, and opens it again soon", async () => {
    const quiet = quietAfter([frame({ kind: "sample", sample: sample({ cpuPct: 41 }) })]);
    const h = harness([quiet.response, NEVER]);
    // The connect deadline, then one stall deadline per read: the frame's, then the quiet one's.
    await h.deadlineSet(3);
    expect(h.deadlines.map((deadline) => [deadline.ms, deadline.cleared])).toEqual([
      [FEED_CONNECT_TIMEOUT_MS, true],
      [FEED_STALL_MS, true],
      [FEED_STALL_MS, false],
    ]);
    expect(h.feed().latest?.cpuPct).toBe(41);
    expect(h.feed().status).toBe("live");
    h.deadlines[2]!.run();
    await h.timerSet(1);
    expect(h.signals[0]!.aborted).toBe(true);
    expect(quiet.cancelled.value).toBe(true);
    expect(h.feed().status).toBe("down");
    // Frames had arrived, so the wait before the next try is the shortest.
    expect(h.timers.map((timer) => timer.ms)).toEqual([2_000]);
    expect(h.feed().latest?.cpuPct).toBe(41);
    h.stop();
  });

  it("clears its deadline when stopped", async () => {
    const h = harness([NEVER]);
    await h.deadlineSet(1);
    h.stop();
    expect(h.signals[0]!.aborted).toBe(true);
    expect(h.deadlines[0]!.cleared).toBe(true);
  });

  it("aborts the request and stops retrying when stopped", async () => {
    const h = harness([new Error("offline")]);
    h.stop();
    expect(h.signals[0]!.aborted).toBe(true);
    // The runner's own wait on this request resumes before ours does.
    await h.opened[0]!.catch(() => undefined);
    expect(h.timers).toEqual([]);
    expect(h.feed()).toBe(EMPTY_FEED);
  });
});
