// hbots: personal tests for packages/client-runtime/src/state/threads-sync.test.ts, moved out of upstream's file (phase 3 step 2).
import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient } from "effect/http";

import type { WsRpcProtocolClient } from "../../rpc/protocol.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../../connection/model.ts";
import * as ConnectionWakeups from "../../connection/wakeups.ts";
import * as ReplyDelivery from "../../connection/replyDelivery.ts";
import * as EnvironmentSupervisor from "../../connection/supervisor.ts";
import * as Persistence from "../../platform/persistence.ts";
import * as RpcSession from "../../rpc/session.ts";
import { v2Projection, v2ThreadId } from "../../state/orchestrationV2TestFixtures.ts";
import * as ThreadHistoryController from "../../state/threadHistoryController.ts";
import { makeEnvironmentThreadState } from "../../state/environmentThreads.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  type ThreadSnapshotLoadResult,
} from "../../state/threads.ts";
import * as ThreadSnapshotLoader from "../../state/threadSnapshotHttp.ts";
import {
  ThreadHistoryPageLoader,
  ThreadHistoryPageLoadError,
  type ThreadHistoryPageRequest,
} from "../../state/threadHistoryHttp.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const THREAD_ID = v2ThreadId;
const CACHED_SNAPSHOT_SEQUENCE = 7;
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};
const BASE_PROJECTION: OrchestrationV2ThreadProjection = {
  ...v2Projection,
  thread: { ...v2Projection.thread, title: "Cached thread" },
};

const TEST_DEFECT = { defect: "Malformed snapshot" } as const;

type TestThreadInput = OrchestrationV2ThreadStreamItem | Error | typeof TEST_DEFECT;

function testSession(
  client: WsRpcProtocolClient,
  initialConfig: Effect.Effect<object> = Effect.succeed({}),
): RpcSession.RpcSession {
  return {
    client,
    initialConfig: initialConfig as never,
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

function awaitThreadState(
  observed: Queue.Queue<EnvironmentThreadState>,
  predicate: (state: EnvironmentThreadState) => boolean,
) {
  return Queue.take(observed).pipe(
    Effect.repeat({
      until: predicate,
    }),
  );
}

const makeHarness = Effect.fn("TestEnvironmentThreads.makeHarness")(function* (options?: {
  readonly cached?: OrchestrationV2ThreadProjection;
  readonly cachedHistory?: {
    readonly historyCursor: string | null;
    readonly hasMoreHistory: boolean;
    readonly latestLocalTurnOrdinal?: number | null;
  };
  readonly httpSnapshot?: ThreadSnapshotLoadResult;
  /** Answers per load call; the last one repeats. Overrides `httpSnapshot`. */
  readonly httpSnapshots?: readonly ThreadSnapshotLoadResult[];
  /** The test sends the completion marker itself instead of the fake server sending it first. */
  readonly completionMarker?: boolean;
  readonly resumeCache?: NonNullable<Parameters<typeof makeEnvironmentThreadState>[1]>;
  readonly loadCached?: ReturnType<Persistence.EnvironmentCacheStore["Service"]["loadThread"]>;
  readonly saveThread?: Persistence.EnvironmentCacheStore["Service"]["saveThread"];
  readonly historyPaging?: "enabled" | "no-http" | "no-controller";
  readonly socketSnapshots?: true;
  /** The phone's reply setting: true shows replies once written. Absent: a web client. */
  readonly settledTextOnly?: {
    readonly value: Ref.Ref<boolean>;
    readonly changes: Queue.Queue<boolean>;
  };
  readonly initialConfig?: Effect.Effect<object>;
  readonly historyHttpClient?: HttpClient.HttpClient;
  /** The phone's own page loader (1.67.90): used in place of the Effect HttpClient. */
  readonly historyPageLoader?: ThreadHistoryPageLoader["Service"];
  readonly getTurnItem?: (input: {
    readonly itemId: TurnItemId;
  }) => Effect.Effect<{ readonly item: OrchestrationV2TurnItem | null }>;
  readonly streamFor?: (
    subscription: number,
  ) => Stream.Stream<OrchestrationV2ThreadStreamItem> | undefined;
}) {
  const inputs = yield* Queue.unbounded<TestThreadInput>();
  const observed = yield* Queue.unbounded<EnvironmentThreadState>();
  const latest = yield* Ref.make<EnvironmentThreadState>(EMPTY_ENVIRONMENT_THREAD_STATE);
  const retryCount = yield* Ref.make(0);
  const subscriptionCount = yield* SubscriptionRef.make(0);
  const loaderCalls = yield* Ref.make(0);
  const lastSubscribeAfterSequence = yield* Ref.make<number | undefined>(undefined);
  const lastRequestCompletionMarker = yield* Ref.make(false);
  const lastAcceptBoundedSnapshot = yield* Ref.make<true | undefined>(undefined);
  const lastAcceptCompactTurnItems = yield* Ref.make<true | undefined>(undefined);
  const lastSettledTextOnly = yield* Ref.make<true | undefined>(undefined);
  const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
  const savedThreads = yield* Ref.make<ReadonlyArray<OrchestrationV2ThreadDetailSnapshot>>([]);
  const removedThreads = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
  const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>(
    AVAILABLE_CONNECTION_STATE,
  );
  const streamFrom = (queue: Queue.Queue<TestThreadInput>) =>
    Stream.fromQueue(queue).pipe(
      Stream.mapEffect((input) =>
        input === TEST_DEFECT
          ? Effect.die(input)
          : input instanceof Error
            ? Effect.fail(input)
            : Effect.succeed(input),
      ),
    );
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: {
      readonly afterSequence?: number;
      readonly requestCompletionMarker?: true;
      readonly acceptBoundedSnapshot?: true;
      readonly acceptCompactTurnItems?: true;
      readonly settledTextOnly?: true;
    }) =>
      Stream.unwrap(
        Effect.all([
          Ref.set(lastSubscribeAfterSequence, input.afterSequence),
          Ref.set(lastRequestCompletionMarker, input.requestCompletionMarker === true),
          Ref.set(lastAcceptBoundedSnapshot, input.acceptBoundedSnapshot),
          Ref.set(lastAcceptCompactTurnItems, input.acceptCompactTurnItems),
          Ref.set(lastSettledTextOnly, input.settledTextOnly),
        ]).pipe(
          Effect.andThen(SubscriptionRef.updateAndGet(subscriptionCount, (count) => count + 1)),
          Effect.map(
            (count) =>
              options?.streamFor?.(count) ??
              (options?.completionMarker === true
                ? streamFrom(inputs)
                : Stream.concat(Stream.make(synchronized()), streamFrom(inputs))),
          ),
        ),
      ),
    [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: (input: { readonly itemId: TurnItemId }) =>
      options?.getTurnItem?.(input) ?? Effect.die("Unexpected getTurnItem request"),
  } as unknown as WsRpcProtocolClient;
  const sessionConfig =
    options?.initialConfig ??
    Effect.succeed(options?.socketSnapshots ? { threadSnapshotPagination: true } : {});
  const supervisorSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
    Option.some(testSession(client, sessionConfig)),
  );
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
    Option.some(PREPARED),
  );
  const snapshotLoader = ThreadSnapshotLoader.ThreadSnapshotLoader.of({
    load: (_prepared, threadId) =>
      Ref.updateAndGet(loaderCalls, (count) => count + 1).pipe(
        Effect.map((count) =>
          threadId === THREAD_ID
            ? (options?.httpSnapshots?.[Math.min(count, options.httpSnapshots.length) - 1] ??
              options?.httpSnapshot ??
              ({ _tag: "unavailable" } satisfies ThreadSnapshotLoadResult))
            : ({ _tag: "unavailable" } satisfies ThreadSnapshotLoadResult),
        ),
      ),
  });
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: supervisorState,
    session: supervisorSession,
    prepared,
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Ref.update(retryCount, (count) => count + 1),
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const cache = Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    loadThread: (_environmentId, threadId) =>
      options?.loadCached ??
      Effect.succeed(
        threadId === THREAD_ID && options?.cached !== undefined
          ? Option.some({
              snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
              projection: options.cached,
              ...(options.cachedHistory === undefined
                ? {}
                : {
                    historyCursor: options.cachedHistory.historyCursor,
                    hasMoreHistory: options.cachedHistory.hasMoreHistory,
                    ...(options.cachedHistory.latestLocalTurnOrdinal === undefined
                      ? {}
                      : {
                          latestLocalTurnOrdinal: options.cachedHistory.latestLocalTurnOrdinal,
                        }),
                  }),
            })
          : Option.none(),
      ),
    saveThread: (environmentId, thread) =>
      Ref.update(savedThreads, (current) => [...current, thread]).pipe(
        Effect.andThen(options?.saveThread?.(environmentId, thread) ?? Effect.void),
      ),
    removeThread: (_environmentId, threadId) =>
      Ref.update(removedThreads, (current) => [...current, threadId]),
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
  });
  let makeThreadState = makeEnvironmentThreadState(THREAD_ID, options?.resumeCache).pipe(
    Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    Effect.provideService(Persistence.EnvironmentCacheStore, cache),
    Effect.provideService(ThreadSnapshotLoader.ThreadSnapshotLoader, snapshotLoader),
    Effect.provideService(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
    ),
  );
  const settled = options?.settledTextOnly;
  if (settled !== undefined) {
    makeThreadState = makeThreadState.pipe(
      Effect.provideService(
        ReplyDelivery.ReplyDelivery,
        ReplyDelivery.ReplyDelivery.of({
          settledTextOnly: Ref.get(settled.value),
          changes: Stream.fromQueue(settled.changes),
        }),
      ),
    );
  }
  if (options?.historyPaging !== "no-http") {
    makeThreadState = makeThreadState.pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        options?.historyHttpClient ??
          HttpClient.make(() => Effect.die("Unexpected history HTTP request")),
      ),
    );
  }
  const pageLoader = options?.historyPageLoader;
  if (pageLoader !== undefined) {
    makeThreadState = makeThreadState.pipe(
      Effect.provideService(ThreadHistoryPageLoader, pageLoader),
    );
  }
  const historyController = yield* ThreadHistoryController.ThreadHistoryController.pipe(
    Effect.provide(ThreadHistoryController.layer),
  );
  if (options?.historyPaging !== "no-controller") {
    makeThreadState = makeThreadState.pipe(
      Effect.provideService(ThreadHistoryController.ThreadHistoryController, historyController),
    );
  }
  const threadState = yield* makeThreadState;
  yield* SubscriptionRef.changes(threadState).pipe(
    Stream.runForEach((state) =>
      Ref.set(latest, state).pipe(Effect.andThen(Queue.offer(observed, state))),
    ),
    Effect.forkScoped,
  );

  return {
    threadState,
    loadWork: (anchorId: string) =>
      historyController.loadEarlier(TARGET.environmentId, THREAD_ID, undefined, anchorId),
    loadEarlier: (
      throughEntryId?: string,
      range?: ThreadHistoryController.ThreadHistoryRangeRequest,
    ) =>
      historyController.loadEarlier(
        TARGET.environmentId,
        THREAD_ID,
        throughEntryId,
        undefined,
        range,
      ),
    reconcilePendingWork: historyController.reconcilePendingWork(TARGET.environmentId, THREAD_ID),
    inputs,
    observed,
    latest,
    retryCount,
    subscriptionCount,
    loaderCalls,
    lastSubscribeAfterSequence,
    lastRequestCompletionMarker,
    lastAcceptBoundedSnapshot,
    lastAcceptCompactTurnItems,
    lastSettledTextOnly,
    supervisorState,
    supervisorSession,
    savedThreads,
    removedThreads,
    wakeups,
    replaceSession: SubscriptionRef.set(
      supervisorSession,
      Option.some(testSession(client, sessionConfig)),
    ),
  };
});

const synchronized = (): OrchestrationV2ThreadStreamItem => ({ kind: "synchronized" });

describe("EnvironmentThreads", () => {
  it.effect("loads the server thread when the cache read never finishes", () =>
    Effect.gen(function* () {
      const fiber = yield* makeHarness({
        loadCached: Effect.never,
        httpSnapshot: {
          _tag: "present",
          snapshot: { snapshotSequence: 7, projection: BASE_PROJECTION },
        },
      }).pipe(Effect.forkScoped);
      yield* TestClock.adjust("450 millis");
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("50 millis");
      const h = yield* Fiber.join(fiber);

      const state = yield* awaitThreadState(h.observed, (value) => value.status === "live");
      expect(Option.getOrThrow(state.data)).toEqual(BASE_PROJECTION);
      expect(yield* Ref.get(h.loaderCalls)).toBe(1);
      expect(yield* SubscriptionRef.get(h.subscriptionCount)).toBe(1);
    }),
  );

  describe("cached work (#18188)", () => {
    const at = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
    const command = (
      id: string,
      status: "running" | "completed",
      exitCode?: number,
      ordinal = id === "older-command" ? 1 : 2,
    ): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> => ({
      id: TurnItemId.make(id),
      threadId: THREAD_ID,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status,
      title: null,
      startedAt: at,
      completedAt: status === "completed" ? at : null,
      updatedAt: at,
      type: "command_execution",
      input: `run ${id}`,
      output: "",
      ...(exitCode === undefined ? {} : { exitCode }),
    });
    const localRow = (item: OrchestrationV2TurnItem, position: number) => ({
      position,
      visibility: "local" as const,
      sourceThreadId: THREAD_ID,
      sourceItemId: item.id,
      item,
    });
    const cachedItem = (item: OrchestrationV2TurnItem) => ({
      ...BASE_PROJECTION,
      turnItems: [item],
      visibleTurnItems: [localRow(item, 0)],
    });
    it.effect("loads older pages through a provided page loader when there is no HttpClient", () =>
      Effect.gen(function* () {
        const older = Array.from({ length: 4 }, (_, index) =>
          command(`older-${index}`, "completed", 0, index),
        );
        const tail = command("tail", "completed", 0, 4);
        const requests: ThreadHistoryPageRequest[] = [];
        let fail = true;
        const harness = yield* makeHarness({
          historyPaging: "no-http",
          cached: cachedItem(tail),
          cachedHistory: { historyCursor: "4", hasMoreHistory: true },
          historyPageLoader: ThreadHistoryPageLoader.of({
            load: (_prepared, request) => {
              requests.push(request);
              if (fail) {
                fail = false;
                return Effect.fail(
                  new ThreadHistoryPageLoadError({
                    detail: "Couldn't load earlier messages (503).",
                  }),
                );
              }
              return Effect.succeed({
                snapshotSequence: CACHED_SNAPSHOT_SEQUENCE,
                items: older.map(localRow),
                nextCursor: null,
                hasMoreHistory: false,
              } as never);
            },
          }),
        });
        expect(yield* harness.loadEarlier()).toEqual({
          _tag: "error",
          message: "Couldn't load earlier messages (503).",
        });
        expect((yield* SubscriptionRef.get(harness.threadState)).history).toMatchObject({
          loading: false,
          error: "Couldn't load earlier messages (503).",
          historyCursor: "4",
        });
        expect(yield* harness.loadEarlier()).toEqual({ _tag: "loaded" });
        const state = yield* SubscriptionRef.get(harness.threadState);
        expect(
          Option.getOrThrow(state.data).visibleTurnItems.map((row) => row.sourceItemId),
        ).toEqual([...older, tail].map((item) => item.id));
        expect(state.history).toMatchObject({ hasMoreHistory: false, loading: false, error: null });
        expect(requests.map(({ cursor, throughEntryId }) => ({ cursor, throughEntryId }))).toEqual([
          { cursor: "4", throughEntryId: undefined },
          { cursor: "4", throughEntryId: undefined },
        ]);
      }),
    );
  });

  it.effect(
    "a phone showing replies once written subscribes for settled text, and resubscribes when the setting changes (1.67.73)",
    () =>
      Effect.gen(function* () {
        const setting = {
          value: yield* Ref.make(true),
          changes: yield* Queue.unbounded<boolean>(),
        };
        const harness = yield* makeHarness({
          httpSnapshot: { _tag: "unavailable" },
          settledTextOnly: setting,
        });
        yield* SubscriptionRef.changes(harness.subscriptionCount).pipe(
          Stream.filter((count) => count >= 1),
          Stream.runHead,
        );
        expect(yield* Ref.get(harness.lastSettledTextOnly)).toBe(true);

        // "Show replies as they're written" turned on: the open chat streams again at once.
        yield* Ref.set(setting.value, false);
        yield* Queue.offer(setting.changes, false);
        yield* SubscriptionRef.changes(harness.subscriptionCount).pipe(
          Stream.filter((count) => count >= 2),
          Stream.runHead,
        );
        expect(yield* Ref.get(harness.lastSettledTextOnly)).toBeUndefined();
      }),
  );

  it.effect("a client without the reply setting (the web) never asks for settled text", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ httpSnapshot: { _tag: "unavailable" } });
      yield* SubscriptionRef.changes(harness.subscriptionCount).pipe(
        Stream.filter((count) => count >= 1),
        Stream.runHead,
      );
      expect(yield* Ref.get(harness.lastSettledTextOnly)).toBeUndefined();
    }),
  );
});
