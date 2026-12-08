import {
  INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
  transitionThreadHistoryAutoLoad,
  type ThreadHistoryAutoLoadBoundary,
  type ThreadHistoryAutoLoadState,
  type ThreadHistoryAutoLoadViewport,
} from "@t3tools/client-runtime/state/threads";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

/**
 * The shared auto-load state machine measures from the oldest end; the chat list is inverted,
 * so its offset counts from the newest end. A page added at the top leaves that offset alone,
 * so what is on screen stays put.
 */
export interface InvertedListMetrics {
  /** `contentOffset.y` of the inverted list: 0 shows the newest message. */
  readonly offsetFromNewest: number;
  readonly viewportSize: number;
  readonly contentSize: number;
}

export function invertedHistoryViewport(
  metrics: InvertedListMetrics,
  timestampMs: number,
  suppressed: boolean,
): ThreadHistoryAutoLoadViewport {
  const maxOffset = Math.max(0, metrics.contentSize - metrics.viewportSize);
  const fromNewest = Math.max(0, Math.min(maxOffset, metrics.offsetFromNewest));
  return {
    scrollOffset: maxOffset - fromNewest,
    viewportSize: metrics.viewportSize,
    contentSize: metrics.contentSize,
    timestampMs,
    suppressed,
  };
}

/** The whole loaded chat fits on screen: no scroll can ask for more, so the open asks once. */
export function historyFitsOnScreen(metrics: InvertedListMetrics): boolean {
  return (
    metrics.viewportSize > 0 &&
    metrics.contentSize > 0 &&
    metrics.contentSize <= metrics.viewportSize + 1
  );
}

export interface HistoryAutoLoadInput {
  readonly threadId: string;
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  /** The oldest loaded item: it changes when a page arrives, not when a reply streams in. */
  readonly leadingItemId: string | null;
  /** True while the chat is still opening or a card is being brought into view. */
  readonly suppressed: boolean;
  readonly onLoadEarlier: (() => void) | null;
}

export interface HistoryAutoLoadHandlers {
  readonly onScroll: (metrics: InvertedListMetrics) => void;
  readonly onContentSize: (contentSize: number) => void;
  readonly onViewportSize: (viewportSize: number) => void;
  /** FlatList's onEndReached: on an inverted list, the oldest message came into reach. */
  readonly onReachedOldest: () => void;
}

const now = () => performance.now();

function boundaryOf(
  input: Pick<
    HistoryAutoLoadInput,
    "hasMoreHistory" | "loading" | "error" | "leadingItemId" | "onLoadEarlier"
  >,
): ThreadHistoryAutoLoadBoundary {
  return {
    hasMoreHistory: input.hasMoreHistory && input.onLoadEarlier !== null,
    loading: input.loading,
    error: input.error,
    leadingItemId: input.leadingItemId,
    gaps: [],
  };
}

export function useHistoryAutoLoad(input: HistoryAutoLoadInput): HistoryAutoLoadHandlers {
  const state = useRef<ThreadHistoryAutoLoadState>(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE);
  const metrics = useRef<InvertedListMetrics>({
    offsetFromNewest: 0,
    viewportSize: 0,
    contentSize: 0,
  });
  const latest = useRef(input);
  useLayoutEffect(() => {
    latest.current = input;
  });
  const settleFrame = useRef<number | null>(null);
  const threadId = useRef(input.threadId);

  const dispatch = useCallback(
    (
      type: "scroll" | "intent-up" | "sync" | "layout-settled",
      boundary: ThreadHistoryAutoLoadBoundary = boundaryOf(latest.current),
    ) => {
      const current = latest.current;
      if (current.onLoadEarlier === null && state.current.phase === "idle" && !current.loading) {
        return;
      }
      const next = transitionThreadHistoryAutoLoad(state.current, {
        type,
        viewport: invertedHistoryViewport(metrics.current, now(), current.suppressed),
        boundary,
      });
      state.current = next.state;
      if (next.effect?.type === "load" && next.effect.target.kind === "top") {
        current.onLoadEarlier?.();
      }
    },
    [],
  );

  const scheduleSettle = useCallback(() => {
    if (state.current.phase !== "settling") return;
    if (settleFrame.current !== null) cancelAnimationFrame(settleFrame.current);
    settleFrame.current = requestAnimationFrame(() => {
      settleFrame.current = null;
      if (state.current.phase === "settling") dispatch("layout-settled");
    });
  }, [dispatch]);

  // A load that settles, a new chat, or the open finishing: tell the state machine, and ask once
  // when the whole chat fits on screen (nothing to scroll means no scroll will ever ask).
  const { hasMoreHistory, loading, error, leadingItemId, suppressed } = input;
  useEffect(() => {
    if (threadId.current !== input.threadId) {
      threadId.current = input.threadId;
      if (settleFrame.current !== null) cancelAnimationFrame(settleFrame.current);
      settleFrame.current = null;
      state.current = transitionThreadHistoryAutoLoad(state.current, { type: "reset" }).state;
    }
    dispatch(
      "sync",
      boundaryOf({
        hasMoreHistory,
        loading,
        error,
        leadingItemId,
        onLoadEarlier: latest.current.onLoadEarlier,
      }),
    );
    if (state.current.phase === "settling") {
      scheduleSettle();
    } else if (
      state.current.phase === "idle" &&
      !suppressed &&
      hasMoreHistory &&
      !loading &&
      error === null &&
      historyFitsOnScreen(metrics.current)
    ) {
      dispatch("intent-up");
    }
  }, [
    dispatch,
    scheduleSettle,
    input.threadId,
    hasMoreHistory,
    loading,
    error,
    leadingItemId,
    suppressed,
  ]);

  useEffect(
    () => () => {
      if (settleFrame.current !== null) cancelAnimationFrame(settleFrame.current);
    },
    [],
  );

  return {
    onScroll: (next) => {
      metrics.current = next;
      dispatch("scroll");
    },
    onContentSize: (contentSize) => {
      metrics.current = { ...metrics.current, contentSize };
      scheduleSettle();
    },
    onViewportSize: (viewportSize) => {
      metrics.current = { ...metrics.current, viewportSize };
    },
    onReachedOldest: () => {
      if (metrics.current.viewportSize > 0) dispatch("intent-up");
    },
  };
}
