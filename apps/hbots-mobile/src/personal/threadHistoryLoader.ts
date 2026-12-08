import { OrchestrationV2ThreadHistoryPage } from "@t3tools/contracts";
import { withOrchestrationProtocolHeader } from "@t3tools/client-runtime/state/environmentHttpAuth";
import {
  ThreadHistoryPageLoader,
  ThreadHistoryPageLoadError,
  type ThreadHistoryPageRequest,
} from "@t3tools/client-runtime/state/threads";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { authorizedFetch } from "../authorizedRequest";
import type { StoredSession } from "../session";

const decodeHistoryPage = Schema.decodeUnknownSync(OrchestrationV2ThreadHistoryPage);

/**
 * A page of older messages gives up after this long. Scrolling up asks again, and a failed
 * page shows the retry button.
 */
export const HISTORY_PAGE_TIMEOUT_MS = 15_000;

/**
 * The query of one older-history page. `compactItemBodies=1` (1.67.90) asks for settled
 * thoughts, subagents and checkpoints as short previews: the phone only ever reads a thought's
 * first line and a subagent's title, and never shows checkpoint files. A server before 1.67.90
 * ignores the key and sends full bodies, which the phone reads the same way.
 */
export function historyPageQuery(request: ThreadHistoryPageRequest): URLSearchParams {
  const query = new URLSearchParams({ cursor: request.cursor, compactIds: "1" });
  query.set("compactItemBodies", "1");
  // The same opt-ins the shared client sends (threadHistoryHttp.ts).
  if (request.throughEntryId === undefined) query.set("deferWork", "1");
  if (request.view !== undefined) query.set("view", request.view);
  if (request.throughEntryId !== undefined) query.set("throughEntryId", request.throughEntryId);
  return query;
}

export function historyPageUrl(stored: StoredSession, request: ThreadHistoryPageRequest): URL {
  return new URL(
    `/api/orchestration/threads/${encodeURIComponent(request.threadId)}/history?${historyPageQuery(
      request,
    ).toString()}`,
    stored.httpBaseUrl,
  );
}

async function requestHistoryPage(
  stored: StoredSession,
  request: ThreadHistoryPageRequest,
  signal: AbortSignal,
): Promise<OrchestrationV2ThreadHistoryPage> {
  const controller = new AbortController();
  const forward = () => controller.abort();
  if (signal.aborted) forward();
  signal.addEventListener("abort", forward);
  const timer = setTimeout(() => controller.abort(), HISTORY_PAGE_TIMEOUT_MS);
  try {
    const response = await authorizedFetch(stored, historyPageUrl(stored, request), {
      cache: "no-store",
      headers: { ...withOrchestrationProtocolHeader({}) } as Record<string, string>,
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Couldn't load earlier messages (${response.status}).`);
    }
    return decodeHistoryPage((await response.json()) as unknown);
  } catch (cause) {
    if (controller.signal.aborted && !signal.aborted) {
      throw new Error("Couldn't load earlier messages: the server took too long.");
    }
    if (cause instanceof Error && cause.message.startsWith("Couldn't load")) throw cause;
    throw new Error("Couldn't load earlier messages.", { cause });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", forward);
  }
}

/** Older history over the phone's own signed requests: the runtime has no Effect HttpClient. */
export const threadHistoryPageLoader = (
  stored: StoredSession,
): ThreadHistoryPageLoader["Service"] =>
  ThreadHistoryPageLoader.of({
    load: (_prepared, request) =>
      Effect.tryPromise({
        try: (signal) => requestHistoryPage(stored, request, signal),
        catch: (cause) =>
          new ThreadHistoryPageLoadError({
            detail:
              cause instanceof Error && cause.message.startsWith("Couldn't load")
                ? cause.message
                : "Couldn't load earlier messages.",
          }),
      }),
  });
