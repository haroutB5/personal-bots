import { OrchestrationV2ThreadBoundedSnapshot, ThreadId } from "@t3tools/contracts";
import { withOrchestrationProtocolHeader } from "@t3tools/client-runtime/state/environmentHttpAuth";
import {
  ThreadSnapshotLoader,
  type ThreadSnapshotLoadResult,
} from "@t3tools/client-runtime/state/threads";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { authorizationHeaders, authorizedFetch } from "../authorizedRequest";
import { androidPerfOptimizationOn } from "../perfFlags";
import type { StoredSession } from "../session";
import { noteRequestDone, noteRequestStart } from "./chatOpenPerf";
import { getWithStallTimeout, type StallResponse } from "./stallRequest";

const decodeBoundedSnapshot = Schema.decodeUnknownSync(OrchestrationV2ThreadBoundedSnapshot);

/** The opt-ins the web loader sends (boundedThreadSnapshotHttp.ts): the body is about 58% smaller. */
const COMPACT_QUERY =
  "compactTurnItems=1&dedupeBodies=1&compactIds=1&pruneOffWindowMessages=1&deferWork=1";

/** A request started at the press is handed to the open that follows it within this time. */
export const PREFETCH_MAX_AGE_MS = 5_000;
/**
 * The open stops waiting when nothing of the snapshot has arrived for this long (no headers,
 * no new bytes) and goes on over the socket, which sends the same snapshot, so a stuck request
 * never leaves a chat loading. A big thread that is still arriving on 3G keeps going: a cap on
 * the total re-downloaded it from the start over the socket (1.67.71 review).
 */
export const SNAPSHOT_STALL_MS = 15_000;
/** Even bytes that keep trickling in stop here: 120 s carries about 6 MB at 400 kbps. */
export const SNAPSHOT_MAX_MS = 120_000;
/**
 * With android-snapshot-stall-timeout off, the old deadline on the whole request instead
 * (headers and body: the phone's fetch buffers the whole body).
 */
export const SNAPSHOT_TIMEOUT_MS = 20_000;

interface Prefetch {
  readonly stored: StoredSession;
  readonly startedAt: number;
  /** Cancels the request when the open that took it is left before it answered. */
  readonly abort: AbortController;
  readonly result: Promise<ThreadSnapshotLoadResult>;
  /** The press's request stalled or ran out of time: asking again would wait out a second deadline. */
  timedOut: boolean;
}

const prefetched = new Map<string, Prefetch>();
let session: StoredSession | null = null;

/** The environment of the running session, for the saved-copy check at the press. */
export function snapshotSessionEnvironmentId(): string | null {
  return session?.environmentId ?? null;
}

/**
 * Starts the snapshot request of a chat the user just pressed. The open that mounts next takes
 * this request instead of sending its own. Does nothing before a session or while one is in flight.
 */
export function prefetchThreadSnapshot(threadId: string): void {
  const stored = session;
  if (stored === null) return;
  const now = performance.now();
  for (const [id, entry] of prefetched) {
    if (now - entry.startedAt > PREFETCH_MAX_AGE_MS) prefetched.delete(id);
  }
  if (prefetched.has(threadId)) return;
  const id = ThreadId.make(threadId);
  const abort = new AbortController();
  const entry: Prefetch = {
    stored,
    startedAt: now,
    abort,
    timedOut: false,
    result: fetchThreadSnapshot(
      stored,
      id,
      now,
      true,
      () => {
        entry.timedOut = true;
      },
      abort.signal,
    ),
  };
  prefetched.set(threadId, entry);
}

/**
 * The open's snapshot. `signal` aborts when the open is left (its fiber interrupted): the
 * request it started, or the press's request it took, is cancelled so a big body stops
 * using the link at once.
 */
export async function loadThreadSnapshot(
  stored: StoredSession,
  threadId: ThreadId,
  signal?: AbortSignal,
): Promise<ThreadSnapshotLoadResult> {
  const early = prefetched.get(threadId);
  prefetched.delete(threadId);
  if (
    early !== undefined &&
    early.stored === stored &&
    performance.now() - early.startedAt <= PREFETCH_MAX_AGE_MS
  ) {
    const cancelEarly = () => early.abort.abort();
    if (signal?.aborted === true) cancelEarly();
    signal?.addEventListener("abort", cancelEarly);
    const result = await early.result.finally(() =>
      signal?.removeEventListener("abort", cancelEarly),
    );
    if (result._tag === "present" || early.timedOut) return result;
  }
  if (signal?.aborted === true) return { _tag: "unavailable" };
  return fetchThreadSnapshot(stored, threadId, performance.now(), false, undefined, signal);
}

function fetchThreadSnapshot(
  stored: StoredSession,
  threadId: ThreadId,
  startedAt: number,
  prefetch: boolean,
  onTimeout?: () => void,
  signal?: AbortSignal,
): Promise<ThreadSnapshotLoadResult> {
  noteRequestStart(threadId, startedAt, prefetch);
  if (androidPerfOptimizationOn("android-snapshot-stall-timeout")) {
    return requestWithStallTimeout(stored, threadId, startedAt, onTimeout, signal);
  }
  const controller = new AbortController();
  const forward = () => controller.abort();
  if (signal?.aborted === true) forward();
  signal?.addEventListener("abort", forward);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The deadline answers by itself, so it holds even for a fetch that ignores the abort.
  const deadline = new Promise<ThreadSnapshotLoadResult>((resolve) => {
    timer = setTimeout(() => {
      onTimeout?.();
      controller.abort();
      resolve({ _tag: "unavailable" });
    }, SNAPSHOT_TIMEOUT_MS);
  });
  const request = requestThreadSnapshot(stored, threadId, startedAt, controller.signal);
  return Promise.race([request, deadline]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", forward);
  });
}

const snapshotUrl = (stored: StoredSession, threadId: ThreadId): URL =>
  new URL(
    `/api/orchestration/threads/${encodeURIComponent(threadId)}/bounded?${COMPACT_QUERY}`,
    stored.httpBaseUrl,
  );

const protocolHeaders = (): Record<string, string> =>
  ({ ...withOrchestrationProtocolHeader({}) }) as Record<string, string>;

async function requestWithStallTimeout(
  stored: StoredSession,
  threadId: ThreadId,
  startedAt: number,
  onTimeout?: () => void,
  signal?: AbortSignal,
): Promise<ThreadSnapshotLoadResult> {
  try {
    const url = snapshotUrl(stored, threadId).toString();
    const headers = { ...protocolHeaders(), ...(await authorizationHeaders(stored, "GET", url)) };
    const outcome = await getWithStallTimeout(url, {
      headers,
      stallMs: SNAPSHOT_STALL_MS,
      maxMs: SNAPSHOT_MAX_MS,
      ...(signal === undefined ? {} : { signal }),
    });
    if (outcome._tag === "stalled") onTimeout?.();
    if (outcome._tag !== "response") return { _tag: "unavailable" };
    // Counts and times only (chatOpenPerf.ts): shows the stall timer sees the body arrive.
    console.info(
      `[perf] snapshot-http status ${outcome.response.status} ms ${Math.round(
        performance.now() - startedAt,
      )} progress-events ${outcome.progressEvents}`,
    );
    return await readSnapshot(threadId, startedAt, outcome.response);
  } catch {
    return { _tag: "unavailable" };
  }
}

async function requestThreadSnapshot(
  stored: StoredSession,
  threadId: ThreadId,
  startedAt: number,
  signal: AbortSignal,
): Promise<ThreadSnapshotLoadResult> {
  try {
    const response = await authorizedFetch(stored, snapshotUrl(stored, threadId), {
      cache: "no-store",
      headers: protocolHeaders(),
      signal,
    });
    return await readSnapshot(threadId, startedAt, response);
  } catch {
    return { _tag: "unavailable" };
  }
}

async function readSnapshot(
  threadId: ThreadId,
  startedAt: number,
  response: StallResponse,
): Promise<ThreadSnapshotLoadResult> {
  const respondedAt = performance.now();
  if (response.status === 404) return { _tag: "missing" };
  if (!response.ok) return { _tag: "unavailable" };
  const {
    turnItemsOmitLocalVisible,
    idTable: _idTable,
    ...bounded
  } = decodeBoundedSnapshot((await response.json()) as unknown);
  const projection = boundedSnapshotProjection({ ...bounded, turnItemsOmitLocalVisible });
  noteRequestDone(threadId, startedAt, {
    responseMs: respondedAt - startedAt,
    decodeMs: performance.now() - respondedAt,
  });
  return {
    _tag: "present",
    snapshot: {
      ...bounded,
      projection,
    },
    history: {
      historyCursor: bounded.historyCursor,
      hasMoreHistory: bounded.hasMoreHistory,
      latestLocalTurnOrdinal: bounded.latestLocalTurnOrdinal,
    },
  };
}

export const threadSnapshotLoader = (stored: StoredSession): ThreadSnapshotLoader["Service"] => {
  session = stored;
  prefetched.clear();
  return ThreadSnapshotLoader.of({
    load: (_prepared, threadId) =>
      Effect.promise((signal) => loadThreadSnapshot(stored, threadId, signal)),
  });
};
