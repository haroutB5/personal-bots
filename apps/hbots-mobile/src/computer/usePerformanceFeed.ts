// @effect-diagnostics globalTimers:off -- the reconnect wait is a plain timer the hook clears.
import { useEffect, useState } from "react";

import {
  EMPTY_FEED,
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
}

/**
 * Keeps one stream open until stopped: frames fold into the feed, and a
 * refused, failed or ended stream marks it down and tries again after a
 * growing wait. Returns the stop function, which also aborts the request.
 */
export function runPerformanceFeed(deps: FeedRunnerDeps): () => void {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer =
    deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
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
      const response = await deps.open(current.signal);
      if (!response.ok || response.body === null) throw new Error("refused");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        sse.push(decoder.decode(value, { stream: true }));
      }
    } catch {
      // Refused, dropped or aborted: the same retry, unless stopped.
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
