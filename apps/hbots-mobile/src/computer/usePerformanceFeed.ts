// @effect-diagnostics globalTimers:off -- the reconnect wait is a plain timer the hook clears.
import { useEffect, useState } from "react";

import {
  EMPTY_FEED,
  FEED_CONNECT_TIMEOUT_MS,
  FEED_STALL_MS,
  applyPerformanceEvent,
  createSseReader,
  feedDown,
  feedRetryDelayMs,
  parsePerformanceEvent,
  type PerformanceFeed,
} from "./performanceFeed";

/** What the stream request answers: expo/fetch's response, as far as the feed reads it. */
export interface FeedResponse {
  readonly ok: boolean;
  readonly body: ReadableStream<Uint8Array> | null;
}

export type OpenPerformanceStream = (signal: AbortSignal) => Promise<FeedResponse>;

export interface FeedRunnerDeps {
  readonly open: OpenPerformanceStream;
  readonly update: (step: (feed: PerformanceFeed) => PerformanceFeed) => void;
  readonly now?: () => number;
  readonly setTimer?: (run: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  /** The connect and stall deadlines' timers (default: the same as the retry timer's). */
  readonly setDeadline?: (run: () => void, ms: number) => unknown;
  readonly clearDeadline?: (handle: unknown) => void;
}

class FeedDeadline extends Error {}

/**
 * Keeps one stream open until stopped; a refused, failed, timed out or stalled
 * stream is marked down and tried again after a growing wait. Returns the stop
 * function, which also aborts the request.
 */
export function runPerformanceFeed(deps: FeedRunnerDeps): () => void {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer =
    deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const setDeadline = deps.setDeadline ?? setTimer;
  const clearDeadline = deps.clearDeadline ?? clearTimer;
  /** The connect or stall deadline now running, cleared on stop. */
  let deadline: unknown = null;
  const disarm = (handle: unknown) => {
    clearDeadline(handle);
    if (deadline === handle) deadline = null;
  };
  /**
   * `promise`, or a FeedDeadline after `ms`: then `expire` runs (it aborts the
   * request), so a fetch or a read that ignores its abort cannot hold the feed.
   */
  const within = <T>(promise: Promise<T>, ms: number, expire: () => void): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const handle = setDeadline(() => {
        if (deadline === handle) deadline = null;
        expire();
        reject(new FeedDeadline());
      }, ms);
      deadline = handle;
      promise.then(
        (value) => {
          disarm(handle);
          resolve(value);
        },
        (error: unknown) => {
          disarm(handle);
          reject(error);
        },
      );
    });
  let stopped = false;
  let failures = 0;
  let controller: AbortController | null = null;
  let timer: unknown = null;

  const retry = () => {
    if (stopped) return;
    deps.update(feedDown);
    timer = setTimer(() => {
      timer = null;
      void connect();
    }, feedRetryDelayMs(failures));
    failures += 1;
  };

  const connect = async () => {
    if (stopped) return;
    const current = new AbortController();
    controller = current;
    const sse = createSseReader((data) => {
      const event = parsePerformanceEvent(data);
      if (event === null) return;
      failures = 0;
      deps.update((feed) => applyPerformanceEvent(feed, event, now()));
    });
    try {
      const response = await within(deps.open(current.signal), FEED_CONNECT_TIMEOUT_MS, () =>
        current.abort(),
      );
      if (!response.ok || response.body === null) throw new Error("refused");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const stalled = () => {
        current.abort();
        reader.cancel().catch(() => undefined);
      };
      for (;;) {
        const { done, value } = await within(reader.read(), FEED_STALL_MS, stalled);
        if (done) break;
        sse.push(decoder.decode(value, { stream: true }));
      }
    } catch {
      // Refused, dropped, timed out, stalled or aborted: the same retry, unless stopped.
    }
    if (controller === current) controller = null;
    retry();
  };

  void connect();
  return () => {
    stopped = true;
    controller?.abort();
    controller = null;
    if (timer !== null) clearTimer(timer);
    timer = null;
    if (deadline !== null) disarm(deadline);
  };
}

/**
 * The laptop's live performance feed while `enabled` (the Stats tab shows
 * this laptop, on screen, in the open app). Closed otherwise, so the server's
 * sampler stops about ten seconds later; the last numbers stay for a return.
 */
export function usePerformanceFeed(open: OpenPerformanceStream, enabled: boolean): PerformanceFeed {
  const [feed, setFeed] = useState<PerformanceFeed>(EMPTY_FEED);
  useEffect(() => {
    if (!enabled) return;
    return runPerformanceFeed({ open, update: (step) => setFeed(step) });
  }, [open, enabled]);
  return feed;
}
