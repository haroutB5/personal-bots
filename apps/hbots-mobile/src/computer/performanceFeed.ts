/**
 * The laptop's live performance feed for the Stats tab: the server's
 * `/api/personal/performance/stream` server-sent events, framed, decoded
 * against the contract and folded into one state. Pure, so it is tested
 * without a socket; usePerformanceFeed.ts owns the connection.
 */
import {
  PerformanceStreamEvent,
  type PerformanceGroups,
  type PerformanceSample,
  type PerformanceSlow,
  type PerformanceStatics,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const PERFORMANCE_STREAM_URL = "/api/personal/performance/stream";
/** CPU history for the strip: three minutes at one sample every 2 s. */
export const FEED_HISTORY_SAMPLES = 90;
/**
 * The stream as the phone asks for it: `hello` with only the samples the strip
 * draws, not the server's whole 15 minute ring (a server from before 1.67.71
 * ignores the query and sends the ring, which the feed trims as before).
 */
export const PERFORMANCE_STREAM_REQUEST = `${PERFORMANCE_STREAM_URL}?history=${FEED_HISTORY_SAMPLES}`;
/** No sample for this long: the numbers on screen are old. */
export const FEED_STALE_MS = 8_000;
/** The stream's answer (its headers) must come within this, or the try is given up. */
export const FEED_CONNECT_TIMEOUT_MS = 15_000;
/**
 * Nothing at all on an open stream for this long (the server sends a sample
 * every 2 s): the link is stuck, so the stream is dropped and opened again.
 */
export const FEED_STALL_MS = 10_000;

export interface PerformanceFeed {
  /** "connecting" until the first frame, "down" after the stream failed. */
  readonly status: "connecting" | "live" | "down";
  readonly latest: PerformanceSample | null;
  /** Whole-machine CPU percent, oldest first; a sample with no reading is left out. */
  readonly cpuHistory: ReadonlyArray<number>;
  readonly groups: PerformanceGroups | null;
  readonly slow: PerformanceSlow | null;
  readonly statics: PerformanceStatics | null;
  /** Phone clock when the newest sample arrived. */
  readonly lastSampleAt: number | null;
}

export const EMPTY_FEED: PerformanceFeed = {
  status: "connecting",
  latest: null,
  cpuHistory: [],
  groups: null,
  slow: null,
  statics: null,
  lastSampleAt: null,
};

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(PerformanceStreamEvent));

/** One `data:` payload to an event, or null when it is not one this build knows. */
export function parsePerformanceEvent(data: string): PerformanceStreamEvent | null {
  return Option.getOrNull(decodeEvent(data));
}

const cpuOf = (samples: ReadonlyArray<PerformanceSample>): number[] =>
  samples.flatMap((sample) => (sample.cpuPct === null ? [] : [sample.cpuPct]));

export function applyPerformanceEvent(
  feed: PerformanceFeed,
  event: PerformanceStreamEvent,
  now: number,
): PerformanceFeed {
  switch (event.kind) {
    case "hello": {
      const latest = event.history.at(-1) ?? null;
      return {
        status: "live",
        latest: latest ?? feed.latest,
        cpuHistory: cpuOf(event.history).slice(-FEED_HISTORY_SAMPLES),
        groups: feed.groups,
        slow: event.slow,
        statics: event.statics,
        lastSampleAt: latest === null ? feed.lastSampleAt : now,
      };
    }
    case "sample":
      return {
        ...feed,
        status: "live",
        latest: event.sample,
        cpuHistory:
          event.sample.cpuPct === null
            ? feed.cpuHistory
            : [...feed.cpuHistory, event.sample.cpuPct].slice(-FEED_HISTORY_SAMPLES),
        lastSampleAt: now,
      };
    case "groups":
      return { ...feed, status: "live", groups: event.groups };
    case "slow":
      return { ...feed, status: "live", slow: event.slow };
    case "statics":
      return { ...feed, status: "live", statics: event.statics };
  }
}

/** The stream dropped: keep the last numbers on screen, marked as not live. */
export function feedDown(feed: PerformanceFeed): PerformanceFeed {
  return { ...feed, status: "down" };
}

/** Whether the numbers shown are current. */
export function feedIsFresh(feed: PerformanceFeed, now: number): boolean {
  return (
    feed.status === "live" && feed.lastSampleAt !== null && now - feed.lastSampleAt < FEED_STALE_MS
  );
}

/** A line longer than this is not one of ours (hello carries the ring: a few hundred kB); dropped rather than kept growing. */
export const SSE_FRAME_MAX_CHARS = 4 * 1024 * 1024;

/**
 * Server-sent events framing: `data:` lines up to a blank line make one
 * payload. Comments (`:`), other fields and CR line ends are handled; text may
 * arrive split anywhere.
 */
export function createSseReader(onData: (data: string) => void): {
  readonly push: (text: string) => void;
  readonly reset: () => void;
} {
  let pending = "";
  let data: string[] = [];
  const line = (raw: string) => {
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (text === "") {
      if (data.length > 0) onData(data.join("\n"));
      data = [];
      return;
    }
    if (text.startsWith(":")) return;
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    if (field !== "data") return;
    const value = colon === -1 ? "" : text.slice(colon + 1);
    data.push(value.startsWith(" ") ? value.slice(1) : value);
  };
  return {
    push: (text) => {
      pending += text;
      let end = pending.indexOf("\n");
      while (end !== -1) {
        line(pending.slice(0, end));
        pending = pending.slice(end + 1);
        end = pending.indexOf("\n");
      }
      if (pending.length > SSE_FRAME_MAX_CHARS) {
        pending = "";
        data = [];
      }
    },
    reset: () => {
      pending = "";
      data = [];
    },
  };
}

/** Wait before reconnecting after the stream's `attempt`-th failure in a row. */
export function feedRetryDelayMs(attempt: number): number {
  return [2_000, 5_000, 10_000, 30_000][Math.min(Math.max(attempt, 0), 3)]!;
}
