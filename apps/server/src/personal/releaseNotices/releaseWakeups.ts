/**
 * Wakes the chats that were refused a heavy job or a wait while an hbots
 * release was armed (releaseWaiters.ts), once no release unit is active any
 * more. Runs inside the release notice sweep, around its inbox pass:
 *
 *   look    who waits, and is a release armed right now?
 *   (inbox) a final release notice takes its own chat's registrations with it
 *   finish  armed: stop counting waits that already run as work
 *           over:  one message per chat
 *
 * The unit is asked before the inbox is read. The runner writes its notice
 * first and ends after it, so once the unit is gone the notice is there and the
 * chat that asked for the release is never woken a second time.
 *
 * Exactly one message: a registration moves to `claimed/`, is sent under a
 * message id made from its content, then moves to `done/`. A server that dies
 * in between sends the same id again, which the engine ignores.
 */
import * as NodeCrypto from "node:crypto";

import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { type PersonalTask, ProviderDriverKind, type ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { resolveDeliveryThread } from "../automaticDelivery.ts";
import * as PersonalEngine from "../engine/PersonalEngine.ts";
import * as PersonalBotRepository from "../PersonalBotRepository.ts";
import * as PersonalTaskRepository from "../tasks/PersonalTaskRepository.ts";
import { releaseWaitKind } from "./releaseWaitCommand.ts";
import {
  listActiveReleaseUnits,
  listReleaseWaiters,
  moveReleaseWaiter,
  readReleaseOutcome,
  registerReleaseWaiter,
  releaseWakeLines,
  releaseWakeText,
  RELEASE_WAKE_QUEUE_LINE,
  type ReleaseWaiter,
  type ReleaseWakeItem,
} from "./releaseWaiters.ts";

/** A registration nobody could deliver for this long is dropped; a release is armed 48 h at most. */
const GIVE_UP_MS = 72 * 60 * 60_000;
/** A failed send is tried again after this long, not on every 5 s sweep. */
const RETRY_MS = 60_000;
/** A wait that ran in this server ends by itself and wakes its bot; it gets this long to do so. */
const OWN_WAKE_MS = 60_000;
const MAX_TASK_DEPTH = 32;

/** The active release units; tests replace it. */
export const ReleaseUnitsLook = Context.Reference<
  (baseDir: string) => Promise<ReadonlyArray<string> | null>
>("t3/personal/releaseNotices/releaseWakeups/ReleaseUnitsLook", {
  defaultValue: () => listActiveReleaseUnits,
});

interface RunningWait {
  readonly threadId: ThreadId;
  readonly taskId: string;
}

export interface ReleaseLook {
  readonly at: number;
  /** Null when nobody waits (systemd was not asked) or systemd did not answer. */
  readonly units: ReadonlyArray<string> | null;
  readonly runningWaits: ReadonlyArray<RunningWait>;
}

type WakeTarget =
  | { readonly kind: "chat"; readonly threadId: ThreadId; readonly task: ReleaseWakeItem["task"] }
  | { readonly kind: "drop"; readonly reason: string };

interface AwaitedCommandRow {
  readonly threadId: ThreadId;
  readonly driver: string;
  readonly taskId: string;
  readonly command: string | null;
  readonly itemId: string | null;
  readonly nativeItemId: string | null;
}

export const makeReleaseWakeups = Effect.gen(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* PersonalEngine.PersonalEngine;
  const bots = yield* PersonalBotRepository.PersonalBotRepository;
  const tasks = yield* PersonalTaskRepository.PersonalTaskRepository;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const lookAtUnits = yield* ReleaseUnitsLook;

  const waitByTask = new Map<string, boolean>();
  const notBefore = new Map<string, number>();
  const freeSince = new Map<string, number>();

  /** Shell commands and monitors a bot declared it waits for, with the text they were started with. */
  const awaitedCommands = Effect.gen(function* () {
    const rows = yield* sql<AwaitedCommandRow>`
      SELECT provider_thread.thread_id AS "threadId",
        COALESCE(provider_thread.driver, provider_thread.provider) AS "driver",
        json_extract(task.value, '$.taskId') AS "taskId",
        json_extract(task.value, '$.command') AS "command",
        json_extract(task.value, '$.itemId') AS "itemId",
        json_extract(task.value, '$.nativeItemId') AS "nativeItemId"
      FROM orchestration_v2_projection_provider_threads AS provider_thread
        INDEXED BY orchestration_v2_projection_provider_threads_pending_tasks_idx
      JOIN json_each(
        CASE WHEN json_valid(provider_thread.payload_json)
        THEN provider_thread.payload_json ELSE '{}' END,
        '$.pendingBackgroundTasks'
      ) AS task
      WHERE (CASE WHEN json_valid(provider_thread.payload_json)
             THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
             ELSE 0 END)
        AND provider_thread.thread_id IS NOT NULL
        AND json_extract(task.value, '$.awaited') = 1
        AND json_extract(task.value, '$.kind') IN ('command', 'monitor')
    `;
    return rows;
  });

  const commandOf = (row: AwaitedCommandRow) =>
    Effect.gen(function* () {
      if (row.command !== null) return row.command;
      const itemId =
        row.itemId ??
        (row.nativeItemId === null
          ? null
          : derive.turnItemFromProviderItem({
              driver: ProviderDriverKind.make(row.driver),
              nativeItemId: row.nativeItemId,
            }));
      if (itemId === null) return null;
      const items = yield* sql<{ readonly command: string | null }>`
        SELECT CASE WHEN json_valid(payload_json) THEN COALESCE(
          json_extract(payload_json, '$.input.command'),
          json_extract(payload_json, '$.input')
        ) END AS "command"
        FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${itemId}
      `;
      return typeof items[0]?.command === "string" ? items[0].command : null;
    });

  const findRunningWaits = Effect.gen(function* () {
    const waits: Array<RunningWait> = [];
    const current = new Set<string>();
    for (const row of yield* awaitedCommands) {
      const key = `${row.threadId} ${row.taskId}`;
      current.add(key);
      let isWait = waitByTask.get(key);
      if (isWait === undefined) {
        const command = yield* commandOf(row);
        if (command === null) continue;
        // Only the wait itself: a retry loop may be running a real job right now.
        isWait = releaseWaitKind(command) === "release";
        waitByTask.set(key, isWait);
      }
      if (isWait) waits.push({ threadId: row.threadId, taskId: row.taskId });
    }
    for (const key of waitByTask.keys()) if (!current.has(key)) waitByTask.delete(key);
    return waits;
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("release waits could not be read", { cause: Cause.pretty(cause) }).pipe(
            Effect.as([] as ReadonlyArray<RunningWait>),
          ),
    ),
  );

  const registrations = Effect.promise(async () => ({
    waiting: await listReleaseWaiters(baseDir, "waiting"),
    claimed: await listReleaseWaiters(baseDir, "claimed"),
  }));

  const look: Effect.Effect<ReleaseLook> = Effect.gen(function* () {
    const runningWaits = yield* findRunningWaits;
    const { waiting, claimed } = yield* registrations;
    const at = yield* Clock.currentTimeMillis;
    const units =
      waiting.length + claimed.length + runningWaits.length === 0
        ? null
        : yield* Effect.promise(() => lookAtUnits(baseDir));
    return { at, units, runningWaits };
  });

  /**
   * The chat that hears about a refusal. Work inside a delegated task belongs to
   * whoever handed it out, so the message goes to the chat at the top of the
   * task's chain (a bot chat, or the routine's own chat) and never into a task
   * chat behind its lead's back. A cancelled task wakes nobody.
   */
  const targetOf = (waiter: ReleaseWaiter) =>
    Effect.gen(function* () {
      const chat = (threadId: ThreadId, task: ReleaseWakeItem["task"]) =>
        Effect.gen(function* () {
          const target = yield* resolveDeliveryThread(
            { repository: bots, threads: engine },
            threadId,
          );
          if (target.kind === "redirect") {
            return { kind: "chat", threadId: target.threadId, task } satisfies WakeTarget;
          }
          const drop = (reason: string) => ({ kind: "drop", reason }) satisfies WakeTarget;
          if (target.kind === "new-chat") return drop("its bot has no open chat");
          if (target.kind === "unknown") return drop("not a bot chat");
          return Option.isSome(yield* engine.getThread(threadId))
            ? ({ kind: "chat", threadId, task } satisfies WakeTarget)
            : drop("the chat no longer exists");
        });
      if (yield* bots.isGroupRelay({ threadId: waiter.threadId })) {
        return { kind: "drop", reason: "a group round" } satisfies WakeTarget;
      }
      const latest = yield* tasks.latestTaskForThread(waiter.threadId);
      const refusedAt = Date.parse(waiter.at);
      const inTask =
        Option.isSome(latest) &&
        DateTime.toEpochMillis(latest.value.createdAt) <= refusedAt &&
        (latest.value.completedAt === null ||
          DateTime.toEpochMillis(latest.value.completedAt) >= refusedAt);
      if (!inTask) return yield* chat(waiter.threadId, null);
      const task = latest.value;
      let top: PersonalTask = task;
      for (let depth = 0; depth < MAX_TASK_DEPTH; depth += 1) {
        if (top.status === "cancelled") {
          return { kind: "drop", reason: `task ${top.taskId} was cancelled` } satisfies WakeTarget;
        }
        if (top.source !== "delegation" || top.parentTaskId === null) break;
        const parent = yield* tasks.getTask(top.parentTaskId);
        if (Option.isNone(parent)) break;
        top = parent.value;
      }
      if (top.taskId === task.taskId) return yield* chat(waiter.threadId, null);
      if (top.threadId === null) {
        return { kind: "drop", reason: "the task has no chat above it" } satisfies WakeTarget;
      }
      return yield* chat(top.threadId, { taskId: task.taskId, title: task.title });
    });

  const settle = (waiter: ReleaseWaiter, from: "waiting" | "claimed") =>
    Effect.promise(() => moveReleaseWaiter(baseDir, waiter.threadId, from, "done")).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          notBefore.delete(waiter.threadId);
          freeSince.delete(waiter.threadId);
        }),
      ),
    );

  const drop = (waiter: ReleaseWaiter, from: "waiting" | "claimed", reason: string) =>
    settle(waiter, from).pipe(
      Effect.andThen(
        Effect.logInfo("chat not woken after the release", { threadId: waiter.threadId, reason }),
      ),
    );

  /** Its command ended with the release and already gave the bot a turn. */
  const wokeItself = (waiter: ReleaseWaiter, since: number) =>
    sql<{ readonly one: number }>`
      SELECT 1 AS "one" FROM orchestration_v2_projection_runs
      WHERE thread_id = ${waiter.threadId}
        AND requested_at >= ${DateTime.formatIso(DateTime.makeUnsafe(since))}
      LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0));

  const compose = (
    target: ThreadId,
    group: ReadonlyArray<{ readonly waiter: ReleaseWaiter; readonly item: ReleaseWakeItem }>,
  ) =>
    Effect.gen(function* () {
      const outcome = yield* Effect.promise(() =>
        readReleaseOutcome(baseDir, group.at(-1)!.waiter),
      );
      const id = NodeCrypto.createHash("sha256")
        .update(
          [target, ...group.map(({ waiter }) => `${waiter.threadId}@${waiter.at}`)].join("\n"),
        )
        .digest("hex")
        .slice(0, 24);
      return {
        id,
        outcome,
        text: releaseWakeText(
          outcome,
          group.map(({ item }) => item),
        ),
      };
    });

  const wakeAll = (now: number, post: PostNotice) =>
    Effect.gen(function* () {
      for (const waiter of (yield* registrations).waiting) {
        // Written after the look: it may be about the next release.
        if (Date.parse(waiter.at) >= now) continue;
        if (waiter.by === "wait" && waiter.serverPid === process.pid) {
          const since = freeSince.get(waiter.threadId) ?? now;
          freeSince.set(waiter.threadId, since);
          if (yield* wokeItself(waiter, since)) {
            yield* drop(waiter, "waiting", "its own wait ended and woke it");
            continue;
          }
          if (now - since < OWN_WAKE_MS) continue;
        }
        yield* Effect.promise(() =>
          moveReleaseWaiter(baseDir, waiter.threadId, "waiting", "claimed"),
        );
      }
      const groups = new Map<
        ThreadId,
        Array<{ readonly waiter: ReleaseWaiter; readonly item: ReleaseWakeItem }>
      >();
      for (const waiter of (yield* registrations).claimed) {
        const at = Date.parse(waiter.at);
        if (at >= now || (notBefore.get(waiter.threadId) ?? 0) > now) continue;
        if (now - at > GIVE_UP_MS) {
          yield* drop(waiter, "claimed", "nobody could be told for 72 hours");
          continue;
        }
        const target = yield* targetOf(waiter).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("release wake-up target not read; will retry", {
                  threadId: waiter.threadId,
                  cause: Cause.pretty(cause),
                }).pipe(Effect.as(null)),
          ),
        );
        if (target === null) {
          notBefore.set(waiter.threadId, now + RETRY_MS);
          continue;
        }
        if (target.kind === "drop") {
          yield* drop(waiter, "claimed", target.reason);
          continue;
        }
        const group = groups.get(target.threadId) ?? [];
        group.push({ waiter, item: { label: waiter.label, task: target.task } });
        groups.set(target.threadId, group);
      }
      const woken: Array<ThreadId> = [];
      for (const [threadId, group] of groups) {
        const notice = yield* compose(threadId, group);
        // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- any engine error only means: retry later.
        const posted = yield* post({ threadId, id: notice.id, text: notice.text }).pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("release wake-up not sent; will retry", {
                  threadId,
                  cause: Cause.pretty(cause),
                }).pipe(Effect.as(false)),
          ),
        );
        for (const { waiter } of group) {
          if (posted) yield* settle(waiter, "claimed");
          else notBefore.set(waiter.threadId, now + RETRY_MS);
        }
        if (!posted) continue;
        woken.push(threadId);
        yield* Effect.logInfo("chat woken after the release", {
          threadId,
          version: notice.outcome.version,
          outcome: notice.outcome.how,
          waiters: group.map(({ waiter }) => `${waiter.by}:${waiter.threadId}`),
        });
      }
      return woken;
    });

  /** A wait that already runs would hold the release: it stops counting as work and its chat is noted. */
  const letGo = (waits: ReadonlyArray<RunningWait>, unit: string, now: number) =>
    Effect.gen(function* () {
      const noted = new Set((yield* registrations).waiting.map((waiter) => waiter.threadId));
      for (const { threadId, taskId } of waits) {
        const key = `wait ${threadId} ${taskId}`;
        if ((notBefore.get(key) ?? 0) > now) continue;
        notBefore.set(key, now + RETRY_MS);
        if (!noted.has(threadId)) {
          noted.add(threadId);
          yield* Effect.promise(() =>
            registerReleaseWaiter(baseDir, { threadId, by: "wait", unit }),
          );
        }
        yield* threads.awaitBackgroundTasks({ threadId, taskIds: [taskId], awaited: false }).pipe(
          Effect.andThen(
            Effect.logInfo("a wait for the release no longer counts as work", { threadId, taskId }),
          ),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("a wait for the release still counts as work; will retry", {
                  threadId,
                  taskId,
                  cause: Cause.pretty(cause),
                }),
          ),
        );
      }
    });

  const finish = (seen: ReleaseLook, post: PostNotice): Effect.Effect<ReadonlyArray<ThreadId>> =>
    Effect.gen(function* () {
      if (seen.units === null) return [];
      const unit = seen.units[0];
      if (unit === undefined) return yield* wakeAll(seen.at, post);
      freeSince.clear();
      yield* letGo(seen.runningWaits, unit, seen.at);
      return [];
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("release wake-ups failed; will retry", {
              cause: Cause.pretty(cause),
            }).pipe(Effect.as([])),
      ),
    );

  /**
   * What the final notice of a release adds for the chat it goes to: the lines a
   * wake-up would have said. `settle` marks those registrations done and runs
   * after the notice went out.
   */
  const takeFor = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const { waiting, claimed } = yield* registrations;
      const mine: Array<{ waiter: ReleaseWaiter; from: "waiting" | "claimed" }> = [];
      const items: Array<ReleaseWakeItem> = [];
      for (const [from, list] of [
        ["claimed", claimed],
        ["waiting", waiting],
      ] as const) {
        for (const waiter of list) {
          const target = yield* targetOf(waiter);
          if (target.kind !== "chat" || target.threadId !== threadId) continue;
          mine.push({ waiter, from });
          items.push({ label: waiter.label, task: target.task });
        }
      }
      return {
        lines: items.length === 0 ? [] : [RELEASE_WAKE_QUEUE_LINE, ...releaseWakeLines(items)],
        settle: Effect.forEach(mine, ({ waiter, from }) => settle(waiter, from), { discard: true }),
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("release waiters not read for the notice", {
              cause: Cause.pretty(cause),
            }).pipe(Effect.as({ lines: [] as ReadonlyArray<string>, settle: Effect.void })),
      ),
    );

  return { look, finish, takeFor };
});

/** Starts one turn with the notice in a chat that is known to be open. */
export type PostNotice = (input: {
  readonly threadId: ThreadId;
  readonly id: string;
  readonly text: string;
}) => Effect.Effect<void, unknown>;
