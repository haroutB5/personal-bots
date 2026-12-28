import {
  DEFAULT_RUNTIME_MODE,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { runMigrations } from "../../persistence/Migrations.ts";
import { ProjectService } from "../../project/ProjectService.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { PersonalEngine } from "./PersonalEngine.ts";
import { PersonalEngineV2Live } from "./PersonalEngineV2Live.ts";

const MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-test",
};
const AT = DateTime.makeUnsafe("2026-11-06T12:00:00.000Z");

const shellFor = (
  threadId: string,
  options: {
    latestRunId?: string | null;
    status?: OrchestrationV2ThreadShell["status"];
  } = {},
) =>
  ({
    createdBy: "server",
    creationSource: "server",
    id: ThreadId.make(threadId),
    projectId: ProjectId.make("project-1"),
    title: "Researcher",
    providerInstanceId: MODEL.instanceId,
    modelSelection: MODEL,
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make(threadId),
    },
    forkedFrom: null,
    latestRunId: options.latestRunId ?? null,
    latestRunRequestedAt: options.latestRunId === undefined ? null : AT,
    latestRunStartedAt: null,
    latestRunCompletedAt: options.latestRunId === undefined ? null : AT,
    activeRunId: null,
    status: options.status ?? (options.latestRunId === undefined ? "idle" : "completed"),
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  }) as unknown as OrchestrationV2ThreadShell;

const messagePayload = (input: {
  messageId: string;
  threadId: string;
  role: "user" | "assistant" | "system";
  text: string;
  at: string;
  runId?: string | null;
  streaming?: boolean;
}) =>
  JSON.stringify({
    createdBy: "server",
    creationSource: "server",
    id: input.messageId,
    threadId: input.threadId,
    runId: input.runId ?? null,
    nodeId: null,
    role: input.role,
    text: input.text,
    attachments: [],
    streaming: input.streaming ?? false,
    createdAt: input.at,
    updatedAt: input.at,
  });

const insertMessage = (input: Parameters<typeof messagePayload>[0]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at,
          payload_json)
      VALUES (
        ${input.messageId}, ${input.threadId}, ${input.runId ?? null}, NULL, ${input.role},
        ${input.streaming === true ? 1 : 0}, ${input.at}, ${input.at}, ${messagePayload(input)}
      )
    `;
  });

const insertItem = (input: {
  id: string;
  threadId: string;
  ordinal: number;
  type: string;
  status?: string;
  at: string;
  payload: unknown;
  runId?: string | null;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json)
      VALUES (
        ${input.id}, ${input.threadId}, ${input.runId ?? null}, NULL, NULL, NULL, NULL,
        ${input.ordinal}, ${input.type}, ${input.status ?? "completed"}, ${input.at},
        ${JSON.stringify({ type: input.type, ...(input.payload as object) })}
      )
    `;
  });

const insertThread = (input: { threadId: string; latestUserMessageAt?: string | null }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
          interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at,
          deleted_at, payload_json)
      VALUES (
        ${input.threadId}, 'project-1', 'Researcher', ${MODEL.instanceId},
        ${MODEL.instanceId}, ${DEFAULT_RUNTIME_MODE}, 'default', NULL,
        '2026-11-06T10:00:00.000Z', '2026-11-06T12:00:00.000Z', NULL, NULL,
        ${JSON.stringify({ latestUserMessageAt: input.latestUserMessageAt ?? null })}
      )
    `;
  });

const insertRun = (input: {
  threadId: string;
  runId: string;
  ordinal: number;
  status: string;
  requestedAt: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id, status,
          requested_at, completed_at, payload_json)
      VALUES (
        ${input.runId}, ${input.threadId}, ${input.ordinal}, ${MODEL.instanceId},
        ${MODEL.instanceId}, NULL, ${input.status}, ${input.requestedAt}, NULL, '{}'
      )
    `;
  });

const makeLayer = (shells: Map<string, OrchestrationV2ThreadShell>) => {
  const threadsApi = {
    getThreadShell: (threadId: ThreadId) => Effect.succeed(shells.get(threadId) ?? null),
    getShellSnapshot: (options?: { unsettledOnly?: boolean }) =>
      Effect.succeed({
        schemaVersion: 1,
        snapshotSequence: 1,
        threads: options?.unsettledOnly === true ? [] : [...shells.values()],
        archivedThreads: [],
      }),
    streamDomainEvents: Stream.empty,
  };
  const projectsApi = {
    create: () => Effect.die("unused"),
    getShell: () => Effect.succeed(Option.none()),
    listShells: () => Effect.succeed([]),
  };
  const eventSink = { write: () => Effect.succeed([]) };
  return PersonalEngineV2Live.pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ThreadManagementService.ThreadManagementService, threadsApi as never),
        Layer.succeed(ProjectService, projectsApi as never),
        Layer.succeed(EventSinkV2, eventSink as never),
      ),
    ),
  );
};

const withEngine = <A, E>(
  shells: Map<string, OrchestrationV2ThreadShell>,
  program: (engine: PersonalEngine["Service"]) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive: 142 });
    const engine = yield* PersonalEngine;
    return yield* program(engine);
  }).pipe(Effect.provide(makeLayer(shells)));

describe("PersonalEngineV2 reads", () => {
  it.effect("listMessages returns the last limit before the cursor", () => {
    const shells = new Map<string, OrchestrationV2ThreadShell>();
    return withEngine(shells, (engine) =>
      Effect.gen(function* () {
        yield* insertMessage({
          messageId: "m1",
          threadId: "thread-1",
          role: "user",
          text: "m1",
          at: "2026-11-06T10:00:00.000Z",
        });
        yield* insertMessage({
          messageId: "m2",
          threadId: "thread-1",
          role: "assistant",
          text: "m2",
          at: "2026-11-06T11:00:00.000Z",
        });
        yield* insertMessage({
          messageId: "m3",
          threadId: "thread-1",
          role: "user",
          text: "m3",
          at: "2026-11-06T12:00:00.000Z",
        });
        yield* insertMessage({
          messageId: "other",
          threadId: "thread-2",
          role: "user",
          text: "other",
          at: "2026-11-06T12:30:00.000Z",
        });

        const lastTwo = yield* engine.listMessages({
          threadId: ThreadId.make("thread-1"),
          limit: 2,
        });
        expect(lastTwo.map((message) => message.text)).toEqual(["m2", "m3"]);

        const before = yield* engine.listMessages({
          threadId: ThreadId.make("thread-1"),
          limit: 5,
          before: DateTime.makeUnsafe("2026-11-06T11:30:00.000Z"),
        });
        expect(before.map((message) => message.text)).toEqual(["m1", "m2"]);

        const none = yield* engine.listMessages({
          threadId: ThreadId.make("thread-1"),
          limit: 0,
        });
        expect(none).toEqual([]);
      }),
    );
  });

  it.effect("latestAssistantMessage honours after, message tie-break and turn", () => {
    const shells = new Map<string, OrchestrationV2ThreadShell>();
    return withEngine(shells, (engine) =>
      Effect.gen(function* () {
        yield* insertMessage({
          messageId: "user-1",
          threadId: "thread-1",
          role: "user",
          text: "question",
          at: "2026-11-06T10:00:00.000Z",
        });
        yield* insertMessage({
          messageId: "assistant-1",
          threadId: "thread-1",
          role: "assistant",
          text: "first",
          at: "2026-11-06T10:01:00.000Z",
          runId: "run-1",
        });
        yield* insertMessage({
          messageId: "assistant-2",
          threadId: "thread-1",
          role: "assistant",
          text: "second",
          at: "2026-11-06T10:02:00.000Z",
          runId: "run-2",
        });

        const latest = yield* engine.latestAssistantMessage({
          threadId: ThreadId.make("thread-1"),
        });
        expect(Option.getOrThrow(latest).text).toBe("second");

        const after = yield* engine.latestAssistantMessage({
          threadId: ThreadId.make("thread-1"),
          after: DateTime.makeUnsafe("2026-11-06T10:01:00.000Z"),
          afterMessageId: MessageId.make("assistant-1"),
        });
        expect(Option.getOrThrow(after).text).toBe("second");

        const turn = yield* engine.latestAssistantMessage({
          threadId: ThreadId.make("thread-1"),
          turnId: TurnId.make("run-1"),
        });
        expect(Option.getOrThrow(turn).text).toBe("first");

        const none = yield* engine.latestAssistantMessage({
          threadId: ThreadId.make("thread-1"),
          after: DateTime.makeUnsafe("2026-11-06T10:02:00.000Z"),
        });
        expect(Option.isNone(none)).toBe(true);
      }),
    );
  });

  it.effect("latestUserMessage skips the server's generated prefix", () => {
    const shells = new Map<string, OrchestrationV2ThreadShell>();
    return withEngine(shells, (engine) =>
      Effect.gen(function* () {
        yield* insertMessage({
          messageId: "owner-1",
          threadId: "thread-1",
          role: "user",
          text: "owner",
          at: "2026-11-06T10:00:00.000Z",
        });
        yield* insertMessage({
          messageId: "task-2",
          threadId: "thread-1",
          role: "user",
          text: "task",
          at: "2026-11-06T11:00:00.000Z",
        });
        const owner = yield* engine.latestUserMessage({
          threadId: ThreadId.make("thread-1"),
          excludeIdPrefix: "task-",
        });
        expect(Option.getOrThrow(owner).text).toBe("owner");
      }),
    );
  });

  it.effect(
    "owesMidTurnReply counts the owner's messages in the turn against the bot's answers",
    () => {
      const shells = new Map([["thread-1", shellFor("thread-1")]]);
      return withEngine(shells, (engine) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const threadId = ThreadId.make("thread-1");
          const owes = engine.owesMidTurnReply({ threadId, turnId: "run-1" });
          const say = (messageId: string, minute: number, runId: string | null = "run-1") =>
            insertMessage({
              messageId,
              threadId,
              role: runId === null ? "assistant" : "user",
              text: messageId,
              at: `2026-11-06T10:0${minute}:00.000Z`,
              runId,
            });
          yield* insertRun({
            threadId,
            runId: "run-1",
            ordinal: 2,
            status: "running",
            requestedAt: "2026-11-06T10:00:00.000Z",
          });
          yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET payload_json = '{"userMessageId":"done","startedAt":"2026-11-06T10:02:00.000Z"}'
        `;

          // Nobody waits for an answer to an app-written message.
          yield* say("personal-steer-1", 0);
          expect(yield* owes).toBe(false);

          // "Done?" starts a turn that works on: it gets one answer now. What the bot sent in the
          // turn before, while this one was queued, is no answer to it.
          yield* say("done", 0);
          yield* say("personal-sent-0", 1, null);
          expect(yield* owes).toBe(true);
          yield* say("personal-sent-1", 3, null);
          expect(yield* owes).toBe(false);

          yield* say("update-me", 4);
          expect(yield* owes).toBe(true);
          yield* say("personal-sent-2", 5, null);
          expect(yield* owes).toBe(false);
          expect(yield* engine.owesMidTurnReply({ threadId, turnId: "run-2" })).toBe(false);
        }),
      );
    },
  );

  it.effect("messageById and messagesByIds read named rows only", () => {
    const shells = new Map<string, OrchestrationV2ThreadShell>();
    return withEngine(shells, (engine) =>
      Effect.gen(function* () {
        yield* insertMessage({
          messageId: "m1",
          threadId: "thread-1",
          role: "user",
          text: "one",
          at: "2026-11-06T10:00:00.000Z",
        });
        yield* insertMessage({
          messageId: "m2",
          threadId: "thread-1",
          role: "assistant",
          text: "two",
          at: "2026-11-06T11:00:00.000Z",
        });
        yield* insertMessage({
          messageId: "m3",
          threadId: "thread-2",
          role: "user",
          text: "other",
          at: "2026-11-06T12:00:00.000Z",
        });

        const found = yield* engine.messageById(MessageId.make("m2"));
        expect(Option.getOrThrow(found)).toMatchObject({ text: "two", role: "assistant" });
        expect(Option.isNone(yield* engine.messageById(MessageId.make("missing")))).toBe(true);

        const named = yield* engine.messagesByIds({
          threadId: ThreadId.make("thread-1"),
          messageIds: [MessageId.make("m2"), MessageId.make("m1"), MessageId.make("m3")],
        });
        expect(named.map((message) => message.text)).toEqual(["one", "two"]);
      }),
    );
  });

  it.effect("activity reads come from turn items", () => {
    const shells = new Map<string, OrchestrationV2ThreadShell>();
    return withEngine(shells, (engine) =>
      Effect.gen(function* () {
        yield* insertItem({
          id: "item-1",
          threadId: "thread-1",
          ordinal: 1,
          type: "command_execution",
          at: "2026-11-06T10:00:00.000Z",
          payload: { title: "Command run", input: "curl https://example.com" },
        });
        yield* insertItem({
          id: "item-2",
          threadId: "thread-1",
          ordinal: 2,
          type: "web_search",
          at: "2026-11-06T10:01:00.000Z",
          payload: { patterns: ["bots"] },
        });
        yield* insertItem({
          id: "item-3",
          threadId: "thread-1",
          ordinal: 3,
          type: "compaction",
          at: "2026-11-06T10:02:00.000Z",
          payload: { driver: "claudeAgent" },
        });

        const used = yield* engine.threadUsedWeb({
          threadId: ThreadId.make("thread-1"),
          needles: ["example.com"],
        });
        expect(used).toBe(true);
        const notUsed = yield* engine.threadUsedWeb({
          threadId: ThreadId.make("thread-2"),
          needles: ["unrelated"],
        });
        expect(notUsed).toBe(false);

        const steps = yield* engine.toolStepsSince({
          threadId: ThreadId.make("thread-1"),
          since: "2026-11-06T09:00:00.000Z",
          limit: 10,
        });
        expect(steps.map((step) => [step.id, step.itemType])).toEqual([
          ["item-2", "web_search"],
          ["item-1", "command_execution"],
        ]);

        const compacted = yield* engine.compactedSince({
          threadId: ThreadId.make("thread-1"),
          since: "2026-11-06T09:00:00.000Z",
        });
        expect(compacted).toBe(true);

        // A rollback takes turns, and what they were sent, out of the conversation too.
        const sql = yield* SqlClient.SqlClient;
        const lostSince = (since: string) =>
          engine.compactedSince({ threadId: ThreadId.make("thread-2"), since });
        expect(yield* lostSince("2026-11-06T09:00:00.000Z")).toBe(false);
        yield* insertRun({
          threadId: "thread-2",
          runId: "run-undone",
          ordinal: 1,
          status: "rolled_back",
          requestedAt: "2026-11-06T09:30:00.000Z",
        });
        yield* sql`
          UPDATE orchestration_v2_projection_runs SET completed_at = '2026-11-06T10:00:00.000Z'
          WHERE run_id = 'run-undone'
        `;
        expect(yield* lostSince("2026-11-06T09:00:00.000Z")).toBe(true);
        expect(yield* lostSince("2026-11-06T11:00:00.000Z")).toBe(false);

        const byId = yield* engine.activitiesByIds({
          threadId: ThreadId.make("thread-1"),
          ids: ["item-1", "missing"],
        });
        expect(byId).toHaveLength(1);
        expect(byId[0]).toMatchObject({ id: "item-1", kind: "command_execution" });
      }),
    );
  });

  it.effect("latestContextTokens reads the newest provider turn", () => {
    const shells = new Map<string, OrchestrationV2ThreadShell>();
    return withEngine(shells, (engine) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns
            (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
              status, started_at, completed_at, payload_json)
          VALUES
            ('turn-1', 'thread-1', 'provider-thread-1', 'node-1', NULL, 1, 'completed',
              '2026-11-06T10:00:00.000Z', '2026-11-06T10:01:00.000Z',
              '{"tokenUsage":{"usedTokens":100}}'),
            ('turn-2', 'thread-1', 'provider-thread-1', 'node-1', NULL, 2, 'completed',
              '2026-11-06T11:00:00.000Z', '2026-11-06T11:01:00.000Z',
              '{"tokenUsage":{"usedTokens":4200}}')
        `;
        const tokens = yield* engine.latestContextTokens(ThreadId.make("thread-1"));
        expect(tokens).toBe(4200);
      }),
    );
  });

  it.effect("latestRunInterruptReason reads the interrupt result of the newest run only", () => {
    const shells = new Map<string, OrchestrationV2ThreadShell>();
    return withEngine(shells, (engine) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const thread = ThreadId.make("thread-1");
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at,
              completed_at, payload_json)
          VALUES
            ('run-1', 'thread-1', 1, 'opencode', 'provider-thread-1', 'interrupted',
              '2026-11-06T10:00:00.000Z', '2026-11-06T10:01:00.000Z', '{}'),
            ('run-2', 'thread-1', 2, 'opencode', 'provider-thread-1', 'completed',
              '2026-11-06T11:00:00.000Z', '2026-11-06T11:01:00.000Z', '{}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items
            (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
              parent_item_id, ordinal, type, status, updated_at, payload_json)
          VALUES
            ('item-1', 'thread-1', 'run-1', NULL, NULL, NULL, NULL, 1, 'run_interrupt_result',
              'completed', '2026-11-06T10:01:00.000Z', '{"message":"provider-server-lost"}')
        `;
        expect(yield* engine.latestRunInterruptReason(thread)).toBeNull();
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at,
              completed_at, payload_json)
          VALUES ('run-3', 'thread-1', 3, 'opencode', 'provider-thread-1', 'interrupted',
            '2026-11-06T12:00:00.000Z', '2026-11-06T12:01:00.000Z', '{}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items
            (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
              parent_item_id, ordinal, type, status, updated_at, payload_json)
          VALUES
            ('item-3', 'thread-1', 'run-3', NULL, NULL, NULL, NULL, 2, 'run_interrupt_result',
              'completed', '2026-11-06T12:01:00.000Z', '{"message":"provider-server-lost"}')
        `;
        expect(yield* engine.latestRunInterruptReason(thread)).toBe("provider-server-lost");
        expect(yield* engine.latestRunInterruptReason(ThreadId.make("thread-2"))).toBeNull();
      }),
    );
  });

  it.effect("continuationTurn follows runs that continue a turn up to the loop-guard depth", () => {
    const shells = new Map<string, OrchestrationV2ThreadShell>();
    return withEngine(shells, (engine) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const thread = ThreadId.make("thread-1");
        const insertRun = (
          id: string,
          ordinal: number,
          continues?: string,
          threadId = "thread-1",
        ) =>
          sql`
            INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at,
                completed_at, payload_json)
            VALUES (${id}, ${threadId}, ${ordinal}, 'opencode', 'provider-thread-1', 'interrupted',
              '2026-11-06T10:00:00.000Z', '2026-11-06T10:01:00.000Z',
              ${continues === undefined ? "{}" : JSON.stringify({ restartContinuationOfRunId: continues })})
          `;
        const continuationOf = (runId: string) =>
          engine.continuationTurn({ threadId: thread, turnId: TurnId.make(runId) });

        yield* insertRun("run-1", 1);
        expect(yield* continuationOf("run-1")).toBeNull();

        yield* insertRun("run-2", 2, "run-1");
        expect(yield* continuationOf("run-1")).toBe("run-2");
        expect(yield* continuationOf("run-2")).toBeNull();

        yield* insertRun("run-3", 3, "run-2");
        expect(yield* continuationOf("run-1")).toBe("run-3");
        expect(yield* continuationOf("run-2")).toBe("run-3");

        yield* insertRun("run-4", 4, "run-3");
        yield* insertRun("run-5", 5, "run-4");
        expect(yield* continuationOf("run-1")).toBe("run-4");
        expect(yield* continuationOf("run-4")).toBe("run-5");

        yield* insertRun("run-x", 1, undefined, "thread-2");
        yield* insertRun("run-y", 2, "run-x", "thread-2");
        expect(yield* continuationOf("run-x")).toBeNull();
      }),
    );
  });

  it.effect("shellSnapshot maps every v2 shell, archived included", () => {
    const shells = new Map<string, OrchestrationV2ThreadShell>([
      ["thread-1", shellFor("thread-1", { latestRunId: "run-1" })],
      ["thread-2", shellFor("thread-2")],
    ]);
    return withEngine(shells, (engine) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_threads
            (provider_thread_id, thread_id, owner_node_id, provider, driver, provider_instance_id,
              provider_session_id, status, first_run_ordinal, last_run_ordinal, updated_at,
              payload_json)
          VALUES
            ('provider-thread-1', 'thread-1', NULL, ${MODEL.instanceId}, 'claudeAgent',
              ${MODEL.instanceId}, NULL, 'ready', 1, 1, '2026-11-06T12:00:00.000Z',
              '{}')
        `;
        const mapped = yield* engine.shellSnapshot({ unsettledOnly: false });
        expect(mapped.map((shell) => shell.id)).toEqual(["thread-1", "thread-2"]);
        expect(mapped[0]?.session).toMatchObject({
          providerName: "claudeAgent",
          providerInstanceId: MODEL.instanceId,
        });
        expect(mapped[1]?.session).toBeNull();
        expect(mapped[0]?.latestTurn).toMatchObject({
          turnId: "run-1",
          state: "completed",
        });
      }),
    );
  });

  it.effect(
    "activitySignals reads each chat's newest output, its background files and its waits",
    () => {
      const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "activity-signals-"));
      const previous = process.env.CLAUDE_CODE_TMPDIR;
      process.env.CLAUDE_CODE_TMPDIR = tmp;
      const tasks = NodePath.join(tmp, `claude-${process.getuid?.() ?? 0}`, "-proj", "s1", "tasks");
      NodeFS.mkdirSync(tasks, { recursive: true });
      const output = NodePath.join(tasks, "bg-1.output");
      NodeFS.writeFileSync(output, "still printing\n");
      const printedAt = Date.parse("2026-11-06T11:50:00.000Z") / 1000;
      NodeFS.utimesSync(output, printedAt, printedAt);
      const shells = new Map<string, OrchestrationV2ThreadShell>([
        [
          "thread-1",
          {
            ...shellFor("thread-1"),
            pendingRuntimeRequest: { id: "req-1", kind: "approval", createdAt: AT, blocking: true },
            pendingBackgroundTasks: [{ kind: "command", taskId: "bg-1" }],
          } as unknown as OrchestrationV2ThreadShell,
        ],
        [
          "thread-2",
          {
            ...shellFor("thread-2"),
            latestRunRequestedAt: DateTime.makeUnsafe("2026-11-06T08:00:00.000Z"),
            blockedOnThreadWait: true,
            pendingRuntimeRequest: {
              id: "req-2",
              kind: "user_input",
              createdAt: AT,
              blocking: false,
            },
            pendingBackgroundTasks: [
              { kind: "subagent", taskId: "sub-1", childThreadId: ThreadId.make("thread-5") },
            ],
          } as unknown as OrchestrationV2ThreadShell,
        ],
        [
          "thread-3",
          { ...shellFor("thread-3"), deletedAt: AT } as unknown as OrchestrationV2ThreadShell,
        ],
      ]);
      return withEngine(shells, (engine) =>
        Effect.gen(function* () {
          // Thirty items: only the newest 25 by ordinal are read, so an old
          // item rewritten later (ordinal 2) does not count as new output.
          for (let ordinal = 1; ordinal <= 30; ordinal += 1) {
            yield* insertItem({
              id: `t1-${ordinal}`,
              threadId: "thread-1",
              ordinal,
              type: "command_execution",
              at:
                ordinal === 2
                  ? "2026-11-06T13:00:00.000Z"
                  : ordinal === 30
                    ? "2026-11-06T10:30:00.000Z"
                    : "2026-11-06T10:00:00.000Z",
              payload: { title: "Step" },
            });
          }
          yield* insertItem({
            id: "t5-1",
            threadId: "thread-5",
            ordinal: 1,
            type: "reasoning",
            at: "2026-11-06T11:45:00.000Z",
            payload: { text: "subagent thinking" },
          });
          yield* insertItem({
            id: "t2-1",
            threadId: "thread-2",
            ordinal: 1,
            type: "command_execution",
            at: "2026-11-06T09:00:00.000Z",
            payload: { title: "Step" },
          });

          const rows = yield* engine.activitySignals([
            ThreadId.make("thread-1"),
            ThreadId.make("thread-2"),
            ThreadId.make("thread-3"),
            ThreadId.make("thread-4"),
            ThreadId.make("thread-1"),
          ]);
          expect(rows).toEqual([
            {
              threadId: "thread-1",
              // The background command's file, newer than any turn item.
              lastOutputAt: "2026-11-06T11:50:00.000Z",
              waitingOnOwner: true,
              waitingOnChat: false,
              providerRetryUntil: null,
            },
            {
              threadId: "thread-2",
              // The background subagent's own chat.
              lastOutputAt: "2026-11-06T11:45:00.000Z",
              waitingOnOwner: false,
              waitingOnChat: true,
              providerRetryUntil: null,
            },
          ]);
          expect(yield* engine.activitySignals([])).toEqual([]);
        }),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (previous === undefined) delete process.env.CLAUDE_CODE_TMPDIR;
            else process.env.CLAUDE_CODE_TMPDIR = previous;
            NodeFS.rmSync(tmp, { recursive: true, force: true });
          }),
        ),
      );
    },
  );

  it.effect(
    "activitySignals reports a provider retry on the live run, until it should have resumed",
    () => {
      const live = (threadId: string) =>
        ({ ...shellFor(threadId), activeRunId: `${threadId}-run` }) as OrchestrationV2ThreadShell;
      const shells = new Map<string, OrchestrationV2ThreadShell>([
        ["retrying", live("retrying")],
        ["no-delay", live("no-delay")],
        ["recovered", live("recovered")],
        ["old-run", live("old-run")],
        ["idle", shellFor("idle")],
      ]);
      const retryItem = (input: {
        threadId: string;
        runId: string;
        status: string;
        at: string;
        retryDelayMs: number | null;
      }) =>
        insertItem({
          id: `${input.threadId}-retry`,
          threadId: input.threadId,
          runId: input.runId,
          ordinal: 1,
          type: "error",
          status: input.status,
          at: input.at,
          payload: {
            failure: { message: "Overloaded", code: null, retryable: true },
            retry: { attempt: 2, maxAttempts: 10, retryDelayMs: input.retryDelayMs },
          },
        });
      return withEngine(shells, (engine) =>
        Effect.gen(function* () {
          const at = "2026-11-06T10:00:00.000Z";
          yield* retryItem({
            threadId: "retrying",
            runId: "retrying-run",
            status: "running",
            at,
            retryDelayMs: 10 * 60_000,
          });
          yield* retryItem({
            threadId: "no-delay",
            runId: "no-delay-run",
            status: "running",
            at,
            retryDelayMs: null,
          });
          // The retry ended (the provider answered), so the chat is no longer waiting.
          yield* retryItem({
            threadId: "recovered",
            runId: "recovered-run",
            status: "completed",
            at,
            retryDelayMs: 10 * 60_000,
          });
          // A retry left running on an earlier run says nothing about the live one.
          yield* retryItem({
            threadId: "old-run",
            runId: "earlier-run",
            status: "running",
            at,
            retryDelayMs: 10 * 60_000,
          });
          yield* retryItem({
            threadId: "idle",
            runId: "idle-run",
            status: "running",
            at,
            retryDelayMs: 10 * 60_000,
          });
          const rows = yield* engine.activitySignals(
            ["retrying", "no-delay", "recovered", "old-run", "idle"].map((id) => ThreadId.make(id)),
          );
          expect(
            Object.fromEntries(rows.map((row) => [row.threadId, row.providerRetryUntil])),
          ).toEqual({
            // Its last report, plus the 10 minutes it announced, plus the 15-minute stall window.
            retrying: "2026-11-06T10:25:00.000Z",
            "no-delay": "2026-11-06T10:15:00.000Z",
            recovered: null,
            "old-run": null,
            idle: null,
          });
        }),
      );
    },
  );

  it.effect("workingSnapshot reads the live reasoning and tool step", () => {
    const shells = new Map<string, OrchestrationV2ThreadShell>();
    return withEngine(shells, (engine) =>
      Effect.gen(function* () {
        yield* insertThread({
          threadId: "thread-1",
          latestUserMessageAt: "2026-11-06T10:00:00.000Z",
        });
        yield* insertRun({
          threadId: "thread-1",
          runId: "run-1",
          ordinal: 1,
          status: "running",
          requestedAt: "2026-11-06T09:00:00.000Z",
        });
        yield* insertItem({
          id: "reason-1",
          threadId: "thread-1",
          ordinal: 1,
          type: "reasoning",
          at: "2026-11-06T10:01:00.000Z",
          payload: { text: "thinking about it", streaming: true },
        });
        yield* insertItem({
          id: "tool-1",
          threadId: "thread-1",
          ordinal: 2,
          type: "command_execution",
          at: "2026-11-06T10:02:00.000Z",
          payload: { title: "Run tests", input: "vp test" },
        });

        const rows = yield* engine.workingSnapshot([ThreadId.make("thread-1")]);
        expect(rows).toEqual([
          {
            threadId: "thread-1",
            turnId: "run-1",
            reasoningText: "thinking about it",
            reasoningAt: "2026-11-06T10:01:00.000Z",
            toolTitle: "Run tests",
            toolSummary: "Run tests",
            toolAt: "2026-11-06T10:02:00.000Z",
          },
        ]);
      }),
    );
  });

  it.effect("liveToolSteps reads the newest unfinished step of each chat's live run", () => {
    const shells = new Map<string, OrchestrationV2ThreadShell>();
    return withEngine(shells, (engine) =>
      Effect.gen(function* () {
        for (const threadId of ["thread-1", "thread-2", "thread-3", "thread-4"]) {
          yield* insertThread({ threadId });
        }
        // thread-1: a finished step, the live step, and a newer background monitor.
        yield* insertRun({
          threadId: "thread-1",
          runId: "run-1",
          ordinal: 1,
          status: "running",
          requestedAt: "2026-11-06T09:00:00.000Z",
        });
        yield* insertItem({
          id: "t1-done",
          threadId: "thread-1",
          runId: "run-1",
          ordinal: 1,
          type: "command_execution",
          at: "2026-11-06T10:00:00.000Z",
          payload: { input: "git status", description: "Check the tree" },
        });
        yield* insertItem({
          id: "t1-live",
          threadId: "thread-1",
          runId: "run-1",
          ordinal: 2,
          type: "command_execution",
          status: "running",
          at: "2026-11-06T10:01:00.000Z",
          payload: { input: "TOKEN=abc ./gradlew assembleRelease", description: "build APK" },
        });
        yield* insertItem({
          id: "t1-monitor",
          threadId: "thread-1",
          runId: "run-1",
          ordinal: 3,
          type: "command_execution",
          status: "running",
          at: "2026-11-06T10:02:00.000Z",
          payload: { input: "tail -f log", description: "Watch the log", monitor: true },
        });
        // thread-2: an older run's step is still open, but the latest run is not live.
        yield* insertRun({
          threadId: "thread-2",
          runId: "run-2a",
          ordinal: 1,
          status: "running",
          requestedAt: "2026-11-06T09:00:00.000Z",
        });
        yield* insertRun({
          threadId: "thread-2",
          runId: "run-2b",
          ordinal: 2,
          status: "completed",
          requestedAt: "2026-11-06T09:30:00.000Z",
        });
        yield* insertItem({
          id: "t2-stale",
          threadId: "thread-2",
          runId: "run-2a",
          ordinal: 1,
          type: "dynamic_tool",
          status: "running",
          at: "2026-11-06T10:00:00.000Z",
          payload: { title: "Old step", toolName: "Read" },
        });
        // thread-3: live, between steps (its only step finished).
        yield* insertRun({
          threadId: "thread-3",
          runId: "run-3",
          ordinal: 1,
          status: "running",
          requestedAt: "2026-11-06T09:00:00.000Z",
        });
        yield* insertItem({
          id: "t3-done",
          threadId: "thread-3",
          runId: "run-3",
          ordinal: 1,
          type: "dynamic_tool",
          at: "2026-11-06T10:00:00.000Z",
          payload: { title: "Done step", toolName: "Read" },
        });
        // thread-4: waiting on the owner's answer.
        yield* insertRun({
          threadId: "thread-4",
          runId: "run-4",
          ordinal: 1,
          status: "starting",
          requestedAt: "2026-11-06T09:00:00.000Z",
        });
        yield* insertItem({
          id: "t4-ask",
          threadId: "thread-4",
          runId: "run-4",
          ordinal: 1,
          type: "user_input_request",
          status: "waiting",
          at: "2026-11-06T10:00:00.000Z",
          payload: { title: null, requestId: "request-1", questions: [] },
        });

        const rows = yield* engine.liveToolSteps(
          ["thread-1", "thread-2", "thread-3", "thread-4", "thread-9"].map((id) =>
            ThreadId.make(id),
          ),
        );
        expect(rows.toSorted((a, b) => a.threadId.localeCompare(b.threadId))).toEqual([
          {
            threadId: "thread-1",
            type: "command_execution",
            title: null,
            description: "build APK",
            toolName: null,
          },
          {
            threadId: "thread-4",
            type: "user_input_request",
            title: null,
            description: null,
            toolName: null,
          },
        ]);
        // The command itself is never read.
        expect(JSON.stringify(rows)).not.toContain("gradlew");
        expect(yield* engine.liveToolSteps([])).toEqual([]);
      }),
    );
  });

  it.effect(
    "liveReplyTexts reads each live run's newest finished text and whether a tool ended after it",
    () => {
      const shells = new Map<string, OrchestrationV2ThreadShell>();
      return withEngine(shells, (engine) =>
        Effect.gen(function* () {
          for (const threadId of ["thread-1", "thread-2", "thread-3", "thread-4"]) {
            yield* insertThread({ threadId });
          }
          const live = (threadId: string, runId: string, status = "running") =>
            insertRun({
              threadId,
              runId,
              ordinal: 1,
              status,
              requestedAt: "2026-11-06T09:00:00.000Z",
            });
          const said = (
            threadId: string,
            runId: string,
            id: string,
            ordinal: number,
            text: string,
            status = "completed",
          ) =>
            insertItem({
              id,
              threadId,
              runId,
              ordinal,
              type: "assistant_message",
              status,
              at: "2026-11-06T10:00:00.000Z",
              payload: { messageId: `${id}-message`, text, streaming: status !== "completed" },
            });
          const tool = (
            threadId: string,
            runId: string,
            id: string,
            ordinal: number,
            status: string,
          ) =>
            insertItem({
              id,
              threadId,
              runId,
              ordinal,
              type: "command_execution",
              status,
              at: "2026-11-06T10:00:00.000Z",
              payload: { input: "ls", description: "List" },
            });
          // thread-1: an older line, a finished tool, the newest line, its tool still running,
          // and the answer still streaming (not finished, so not read).
          yield* live("thread-1", "run-1");
          yield* said("thread-1", "run-1", "t1-a", 1, "First I look around.");
          yield* tool("thread-1", "run-1", "t1-ls", 2, "completed");
          yield* said("thread-1", "run-1", "t1-b", 3, "Let me check the logs.");
          yield* tool("thread-1", "run-1", "t1-log", 4, "running");
          yield* said("thread-1", "run-1", "t1-c", 5, "The answer so", "running");
          // thread-2: said something, then a tool after it finished.
          yield* live("thread-2", "run-2", "starting");
          // Its item's text was left out; the message holds it.
          yield* said("thread-2", "run-2", "t2-a", 1, "");
          yield* insertMessage({
            messageId: "t2-a-message",
            threadId: "thread-2",
            runId: "run-2",
            role: "assistant",
            text: "Checking.",
            at: "2026-11-06T10:00:00.000Z",
          });
          yield* tool("thread-2", "run-2", "t2-ls", 2, "completed");
          // thread-3: live, nothing said yet.
          yield* live("thread-3", "run-3");
          // thread-4: not live.
          yield* live("thread-4", "run-4", "completed");
          yield* said("thread-4", "run-4", "t4-a", 1, "Done.");

          const rows = yield* engine.liveReplyTexts(
            ["thread-1", "thread-2", "thread-3", "thread-4", "thread-9"].map((id) =>
              ThreadId.make(id),
            ),
          );
          expect(rows.toSorted((a, b) => a.threadId.localeCompare(b.threadId))).toEqual([
            { threadId: "thread-1", text: "Let me check the logs.", toolSettledAfterText: false },
            { threadId: "thread-2", text: "Checking.", toolSettledAfterText: true },
            { threadId: "thread-3", text: null, toolSettledAfterText: false },
          ]);
          expect(yield* engine.liveReplyTexts([])).toEqual([]);
        }),
      );
    },
  );

  it.effect("workingSnapshot picks the waiting question over the tool that asked it", () => {
    const shells = new Map<string, OrchestrationV2ThreadShell>();
    return withEngine(shells, (engine) =>
      Effect.gen(function* () {
        yield* insertThread({
          threadId: "thread-1",
          latestUserMessageAt: "2026-11-06T10:00:00.000Z",
        });
        yield* insertRun({
          threadId: "thread-1",
          runId: "run-1",
          ordinal: 1,
          status: "running",
          requestedAt: "2026-11-06T09:00:00.000Z",
        });
        yield* insertItem({
          id: "tool-1",
          threadId: "thread-1",
          ordinal: 1,
          type: "dynamic_tool",
          at: "2026-11-06T10:02:00.000Z",
          payload: { title: null, toolName: "AskUserQuestion" },
        });
        yield* insertItem({
          id: "ask-1",
          threadId: "thread-1",
          ordinal: 2,
          type: "user_input_request",
          status: "waiting",
          at: "2026-11-06T10:03:00.000Z",
          payload: { title: null, requestId: "request-1", questions: [] },
        });

        const rows = yield* engine.workingSnapshot([ThreadId.make("thread-1")]);
        expect(rows).toEqual([
          {
            threadId: "thread-1",
            turnId: "run-1",
            reasoningText: null,
            reasoningAt: null,
            toolTitle: null,
            toolSummary: "user_input_request",
            toolAt: "2026-11-06T10:03:00.000Z",
          },
        ]);
      }),
    );
  });
});
