import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadHistoryPage } from "@t3tools/contracts/orchestrationV2";
import { restoreHistoryPageBodies } from "@t3tools/shared/orchestrationV2DedupedBodies";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { RemoteEnvironmentAuthorization } from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  executeAuthenticatedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "./environmentHttpAuth.ts";

// The deadline covers the body download, and a page of a long thread over a slow
// Tailscale or relay link can take far longer than the server needs to build it.
const DEFAULT_THREAD_HISTORY_TIMEOUT_MS = 60_000;

export const fetchEnvironmentThreadHistoryPage = Effect.fn(
  "clientRuntime.state.fetchEnvironmentThreadHistoryPage",
)(function* (input: {
  readonly prepared: PreparedConnection;
  readonly threadId: ThreadId;
  readonly cursor: string;
  readonly throughEntryId?: string | undefined;
  readonly throughStart?: boolean | undefined;
  readonly view?: "work" | undefined;
  readonly detach?: boolean | undefined;
  readonly deferTurns?: boolean | undefined;
  readonly signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization?: Option.Option<RemoteEnvironmentAuthorization["Service"]>;
  readonly timeoutMs?: number;
}) {
  const endpoint = {
    params: { threadId: input.threadId },
    query: {
      cursor: input.cursor,
      dedupeBodies: "1",
      compactIds: "1",
      compactItemBodies: "1",
      ...(input.view === undefined
        ? { deferWork: "1", ...(input.deferTurns === false ? {} : { deferTurns: "1" }) }
        : {}),
      ...(input.detach === true ? { detach: "1" } : {}),
      ...(input.view === undefined ? {} : { view: input.view }),
      ...(input.throughEntryId === undefined ? {} : { throughEntryId: input.throughEntryId }),
      ...(input.throughStart === true ? { throughStart: "1" as const } : {}),
    },
  };
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    ...input,
    group: "orchestration",
    method: "GET",
    url: (urls) => urls.threadHistoryPage(endpoint),
    timeoutMs: input.timeoutMs ?? DEFAULT_THREAD_HISTORY_TIMEOUT_MS,
    request: ({ client, headers }) =>
      client.threadHistoryPage({ ...endpoint, headers: withOrchestrationProtocolHeader(headers) }),
  }).pipe(Effect.map(restoreHistoryPageBodies));
});

/** A page of older history that a `ThreadHistoryPageLoader` could not load; `detail` is shown. */
export class ThreadHistoryPageLoadError extends Schema.TaggedError<ThreadHistoryPageLoadError>()(
  "ThreadHistoryPageLoadError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/** One older-history page request, as `loadEarlier` asks for it. */
export interface ThreadHistoryPageRequest {
  readonly threadId: ThreadId;
  readonly cursor: string;
  readonly throughEntryId?: string | undefined;
  readonly view?: "conversation" | "activity" | "work" | undefined;
  readonly throughStart?: boolean | undefined;
  readonly detach?: boolean | undefined;
  readonly deferTurns?: boolean | undefined;
}

/**
 * A client that fetches history pages itself (the hbots phone, which signs its own requests and
 * has no Effect HttpClient) provides this; `loadEarlier` then uses it instead of the HTTP API client.
 * It also lets that client opt in to smaller pages (`compactItemBodies`) that only it can read.
 */
export class ThreadHistoryPageLoader extends Context.Service<
  ThreadHistoryPageLoader,
  {
    readonly load: (
      prepared: PreparedConnection,
      request: ThreadHistoryPageRequest,
    ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, ThreadHistoryPageLoadError>;
  }
>()("@t3tools/client-runtime/state/threadHistoryHttp/ThreadHistoryPageLoader") {}
