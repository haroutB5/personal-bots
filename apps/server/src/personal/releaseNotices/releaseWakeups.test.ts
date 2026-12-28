// oxlint-disable effecttsgo/global-date-in-effect, effecttsgo/global-timers -- fixture files carry wall-clock times, as the runner writes them.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { ThreadId, type OrchestrationV2ServerCommand } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { PersonalProviders } from "../engine/PersonalProviders.ts";
import * as PersonalBotRepository from "../PersonalBotRepository.ts";
import * as PersonalBotService from "../PersonalBotService.ts";
import { withSchedulersEnv } from "../schedulersSwitch.testFixtures.ts";
import * as PersonalTaskRepository from "../tasks/PersonalTaskRepository.ts";
import {
  makePersonalEngineHarness,
  personalEngineTestLayer,
  type PersonalEngineHarness,
} from "../test/personalEngineTestLayer.ts";
import { personalTestDatabase } from "../test/personalReadsTestLayer.ts";
import { seedV2ProviderThread, seedV2Run, seedV2Thread } from "../test/v2ProjectionSeed.ts";
import {
  PersonalReleaseNotices,
  layer as releaseNoticeLayer,
  RELEASE_NOTICE_DIR,
} from "./PersonalReleaseNoticeService.ts";
import { releaseWaitHook } from "./releaseWaitHook.ts";
import { ReleaseUnitsLook } from "./releaseWakeups.ts";
import {
  listReleaseWaiters,
  registerReleaseWaiter,
  releaseUnitPattern,
  releaseUnitVersion,
  releaseWaitersDir,
} from "./releaseWaiters.ts";

const UNIT = "hbots-release-run-9.9.9.service";
const CHAT = "chat-dev";
const LEAD_CHAT = "chat-lead";
const TASK_CHAT = "chat-task";
const CREATED = "2026-10-08T09:00:00.000Z";
const WAIT_COMMAND = `until [ -z "$(systemctl --user list-units --plain 'hbots-release-run-*.service')" ]; do sleep 20; done`;

/** The world outside the server: is a release armed, and how often was systemd asked. */
interface World {
  units: ReadonlyArray<string> | null;
  asked: number;
  readonly harness: PersonalEngineHarness;
  readonly released: Array<{ readonly threadId: string; readonly taskIds: ReadonlyArray<string> }>;
}
const makeWorld = (units: ReadonlyArray<string> | null): World => ({
  units,
  asked: 0,
  harness: makePersonalEngineHarness(),
  released: [],
});

const makeLayer = (world: World) =>
  releaseNoticeLayer.pipe(
    Layer.provideMerge(PersonalBotService.layerRequiringEngine),
    Layer.provideMerge(Layer.mock(PersonalProviders)({ listProviders: () => Effect.succeed([]) })),
    Layer.provideMerge(PersonalBotRepository.layer),
    Layer.provideMerge(PersonalTaskRepository.layer),
    Layer.provideMerge(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        awaitBackgroundTasks: ({ threadId, taskIds, awaited }) =>
          Effect.sync(() => {
            if (!awaited) world.released.push({ threadId, taskIds });
            return { matched: taskIds, unmatched: [] };
          }),
      }),
    ),
    Layer.provideMerge(
      Layer.succeed(ReleaseUnitsLook, () => {
        world.asked += 1;
        return Promise.resolve(world.units);
      }),
    ),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-personal-release-wakeup-test-" }),
    ),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(personalEngineTestLayer(world.harness)),
    Layer.provideMerge(personalTestDatabase),
  );

const messages = (world: World) =>
  world.harness.dispatched.filter(
    (command): command is Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }> =>
      command.type === "message.dispatch",
  );

const seedChat = (threadId: string, options: { readonly archivedAt?: string } = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT OR IGNORE INTO personal_bots (
        bot_id, name, description, instructions, avatar_shape, avatar_color,
        model_selection_json, enabled, sort_order, created_at, updated_at
      )
      VALUES (${`bot-${threadId}`}, ${threadId}, '', '', 'blob', '#1A73E8',
        '{"instanceId":"claudeAgent","model":"claude-sonnet-5-5"}', 1, 0, ${CREATED}, ${CREATED})
    `;
    yield* sql`
      INSERT INTO personal_bot_threads (thread_id, bot_id, created_at, archived_at)
      VALUES (${threadId}, ${`bot-${threadId}`}, ${CREATED}, ${options.archivedAt ?? null})
    `;
    yield* seedV2Thread({
      threadId,
      title: `Title of ${threadId}`,
      instanceId: "claudeAgent",
      model: "claude-sonnet-5-5",
      createdAt: CREATED,
      archivedAt: options.archivedAt ?? null,
      deletedAt: null,
    });
  });

const seedTask = (input: {
  readonly id: string;
  readonly parent?: string;
  readonly source: "user" | "delegation" | "routine";
  readonly threadId: string;
  readonly status?: string | undefined;
  readonly completedAt?: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO personal_tasks (
        task_id, root_task_id, parent_task_id, bot_id, thread_id, title, objective,
        acceptance_criteria, expected_output, status, source, idempotency_key, depth, max_depth,
        max_children, created_at, updated_at, started_at, completed_at
      ) VALUES (
        ${input.id}, ${input.parent ?? input.id}, ${input.parent ?? null}, ${`bot-${input.threadId}`},
        ${input.threadId}, ${`Title of ${input.id}`}, '', '', '', ${input.status ?? "running"},
        ${input.source}, ${`key-${input.id}`}, 0, 3, 5, ${CREATED}, ${CREATED}, ${CREATED},
        ${input.completedAt ?? null}
      )
    `;
  });

const baseDir = Effect.map(ServerConfig.ServerConfig, (config) => config.baseDir);

const refuse = (threadId: string, label = "typecheck") =>
  Effect.gen(function* () {
    const dir = yield* baseDir;
    const ok = yield* Effect.promise(() =>
      registerReleaseWaiter(dir, { threadId, by: "heavy-job", unit: UNIT, label }),
    );
    expect(ok).toBe(true);
    // The next look must come after the refusal, as it does with a 5 s sweep.
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
  });

const writeResult = (body: Record<string, unknown>, version = "9.9.9") =>
  Effect.gen(function* () {
    const run = NodePath.join(yield* baseDir, "run");
    yield* Effect.promise(async () => {
      await NodeFSP.mkdir(run, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(run, `restart-${version}-result.json`),
        `\uFEFF${JSON.stringify({ mode: "run", version, ...body })}`,
      );
    });
  });

const writeReleaseNotice = (threadId: string, outcome: string) =>
  Effect.gen(function* () {
    const inbox = NodePath.join(yield* baseDir, "personal", RELEASE_NOTICE_DIR);
    yield* Effect.promise(async () => {
      await NodeFSP.mkdir(inbox, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(inbox, `1-${outcome}.json`),
        JSON.stringify({ threadId, version: "9.9.9", release: "abc", outcome, smokeExit: 0 }),
      );
    });
  });

const waitingChats = Effect.gen(function* () {
  const dir = yield* baseDir;
  const waiting = yield* Effect.promise(() => listReleaseWaiters(dir, "waiting"));
  return waiting.map((waiter) => String(waiter.threadId));
});

const run = <A, E>(
  world: World,
  effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof makeLayer>>>,
) => effect.pipe(Effect.provide(makeLayer(world)));

describe("release wake-ups", () => {
  it.live("wakes a refused chat once, and only when no release unit is active", () => {
    const world = makeWorld([UNIT]);
    return run(
      world,
      Effect.gen(function* () {
        yield* seedChat(CHAT);
        yield* writeResult({ status: "waiting_for_idle" });
        yield* refuse(CHAT);
        const { sweep } = yield* PersonalReleaseNotices;
        expect(yield* sweep).toEqual([]);
        expect(messages(world)).toHaveLength(0);

        // Live, but the runner still checks it: a heavy job would be refused again.
        yield* writeResult({ status: "live_verified" });
        expect(yield* sweep).toEqual([]);

        world.units = [];
        expect(yield* sweep).toEqual([{ status: "posted", threadId: CHAT }]);
        expect(yield* sweep).toEqual([]);
        const [message, ...rest] = messages(world);
        expect(rest).toEqual([]);
        expect(message!.threadId).toBe(CHAT);
        expect(message!.text).toBe(
          [
            "Release notice from the app's release waiter (the user did not type this).",
            "Release over: hbots 9.9.9 is live.",
            "The build queue takes jobs again.",
            'Your heavy job "typecheck" was refused while the release was armed and never started. Run the same command again and carry on.',
          ].join("\n"),
        );
      }),
    );
  });

  it.live("asks systemd nothing while nobody waits", () => {
    const world = makeWorld([UNIT]);
    return run(
      world,
      Effect.gen(function* () {
        yield* seedChat(CHAT);
        const { sweep } = yield* PersonalReleaseNotices;
        yield* sweep;
        yield* sweep;
        expect(world.asked).toBe(0);
      }),
    );
  });

  it.live("wakes nobody while systemd does not answer", () => {
    const world = makeWorld(null);
    return run(
      world,
      Effect.gen(function* () {
        yield* seedChat(CHAT);
        yield* refuse(CHAT);
        const { sweep } = yield* PersonalReleaseNotices;
        yield* sweep;
        expect(messages(world)).toHaveLength(0);
        expect(yield* waitingChats).toEqual([CHAT]);
      }),
    );
  });

  it.live.each([
    ["live_verified", "Release over: hbots 9.9.9 is live."],
    [
      "rolled_back",
      "Release over: hbots 9.9.9 failed its checks and was rolled back. The previous version runs again.",
    ],
    [
      "rollback_failed",
      "Release over: hbots 9.9.9 failed and its rollback failed too. The server may be on the wrong version.",
    ],
    [
      "failed",
      "Release over: hbots 9.9.9 stopped without going live. The previous version still runs.",
    ],
    // The runner died or the machine rebooted: its last step stays in the file.
    [
      "waiting_for_idle",
      "Release over: hbots 9.9.9 stopped without going live. The previous version still runs.",
    ],
    [null, "Release over: hbots 9.9.9 is no longer armed. No result file says how it ended."],
  ])("says how the release ended: %s", ([status, line]) => {
    const world = makeWorld([]);
    return run(
      world,
      Effect.gen(function* () {
        yield* seedChat(CHAT);
        // An older run and a dry run are not the release the chat waited for.
        yield* writeResult({ status: "live_verified" }, "9.9.8");
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
        yield* refuse(CHAT);
        yield* writeResult({ status: "live_verified", mode: "dry-run" }, "9.9.10");
        if (status !== null) yield* writeResult({ status });
        const { sweep } = yield* PersonalReleaseNotices;
        yield* sweep;
        expect(messages(world)[0]?.text.split("\n")[1]).toBe(line);
      }),
    );
  });

  it.live(
    "a server that died between the message and the note about it sends the same id again",
    () => {
      const world = makeWorld([]);
      return run(
        world,
        Effect.gen(function* () {
          yield* seedChat(CHAT);
          yield* refuse(CHAT);
          const { sweep } = yield* PersonalReleaseNotices;
          yield* sweep;
          const waiters = releaseWaitersDir(yield* baseDir);
          yield* Effect.promise(() =>
            NodeFSP.rename(
              NodePath.join(waiters, "done", `${CHAT}.json`),
              NodePath.join(waiters, "claimed", `${CHAT}.json`),
            ),
          );
          yield* sweep;
          const ids = messages(world).map((message) => message.commandId);
          expect(ids).toHaveLength(2);
          expect(new Set(ids).size).toBe(1);
        }),
      );
    },
  );

  it.live("the chat that gets the release notice hears about its refused job there, once", () => {
    const world = makeWorld([UNIT]);
    return run(
      world,
      Effect.gen(function* () {
        yield* seedChat(CHAT);
        yield* seedChat(LEAD_CHAT);
        yield* refuse(CHAT);
        yield* refuse(LEAD_CHAT, "unit tests");
        yield* writeResult({ status: "live_verified" });
        // The runner writes its notice and ends within the same sweep.
        yield* writeReleaseNotice(LEAD_CHAT, "live");
        world.units = [];
        const { sweep } = yield* PersonalReleaseNotices;
        yield* sweep;
        yield* sweep;
        const texts = new Map(messages(world).map((message) => [message.threadId, message.text]));
        expect(messages(world)).toHaveLength(2);
        expect(texts.get(ThreadId.make(LEAD_CHAT))).toContain("Release landed: hbots 9.9.9");
        expect(texts.get(ThreadId.make(LEAD_CHAT))).toContain('Your heavy job "unit tests"');
        expect(texts.get(ThreadId.make(CHAT))).toContain("Release over: hbots 9.9.9 is live.");
      }),
    );
  });

  it.live("a notice that the release still waits takes nobody off the list", () => {
    const world = makeWorld([UNIT]);
    return run(
      world,
      Effect.gen(function* () {
        yield* seedChat(CHAT);
        yield* refuse(CHAT);
        yield* writeReleaseNotice(CHAT, "waiting");
        const { sweep } = yield* PersonalReleaseNotices;
        yield* sweep;
        expect(messages(world)[0]!.text).not.toContain("heavy job");
        expect(yield* waitingChats).toEqual([CHAT]);
      }),
    );
  });

  it.live("a refused task wakes the chat that handed it out, not the task chat", () => {
    const world = makeWorld([]);
    return run(
      world,
      Effect.gen(function* () {
        yield* seedChat(LEAD_CHAT);
        yield* seedChat("chat-middle");
        yield* seedChat(TASK_CHAT);
        yield* seedTask({ id: "root", source: "user", threadId: LEAD_CHAT });
        yield* seedTask({
          id: "middle",
          parent: "root",
          source: "delegation",
          threadId: "chat-middle",
        });
        yield* seedTask({
          id: "leaf",
          parent: "middle",
          source: "delegation",
          threadId: TASK_CHAT,
        });
        yield* refuse(TASK_CHAT);
        const { sweep } = yield* PersonalReleaseNotices;
        yield* sweep;
        expect(messages(world).map((message) => message.threadId)).toEqual([LEAD_CHAT]);
        expect(messages(world)[0]!.text).toContain(
          'Task "Title of leaf" (leaf) had its heavy job "typecheck" refused because of the release. If its work is not finished, steer_task continues it.',
        );
      }),
    );
  });

  it.live("a lead with its own refused job and a refused task gets one message", () => {
    const world = makeWorld([]);
    return run(
      world,
      Effect.gen(function* () {
        yield* seedChat(LEAD_CHAT);
        yield* seedChat(TASK_CHAT);
        yield* seedTask({ id: "root", source: "user", threadId: LEAD_CHAT });
        yield* seedTask({ id: "leaf", parent: "root", source: "delegation", threadId: TASK_CHAT });
        yield* refuse(TASK_CHAT);
        yield* refuse(LEAD_CHAT, "unit tests");
        const { sweep } = yield* PersonalReleaseNotices;
        yield* sweep;
        expect(messages(world)).toHaveLength(1);
        expect(messages(world)[0]!.text).toContain('Your heavy job "unit tests"');
        expect(messages(world)[0]!.text).toContain('Task "Title of leaf"');
      }),
    );
  });

  it.live.each([
    ["the task itself", "cancelled", "running"],
    ["the task above it", "running", "cancelled"],
  ])("a cancelled task wakes nobody: %s", ([, leaf, root]) => {
    const world = makeWorld([]);
    return run(
      world,
      Effect.gen(function* () {
        yield* seedChat(LEAD_CHAT);
        yield* seedChat(TASK_CHAT);
        yield* seedTask({ id: "root", source: "user", threadId: LEAD_CHAT, status: root });
        yield* seedTask({
          id: "leaf",
          parent: "root",
          source: "delegation",
          threadId: TASK_CHAT,
          status: leaf,
        });
        yield* refuse(TASK_CHAT);
        const { sweep } = yield* PersonalReleaseNotices;
        yield* sweep;
        yield* sweep;
        expect(messages(world)).toHaveLength(0);
        expect(yield* waitingChats).toEqual([]);
      }),
    );
  });

  it.live("a task chat the owner writes in after the task ended is an ordinary chat", () => {
    const world = makeWorld([]);
    return run(
      world,
      Effect.gen(function* () {
        yield* seedChat(LEAD_CHAT);
        yield* seedChat(TASK_CHAT);
        yield* seedTask({ id: "root", source: "user", threadId: LEAD_CHAT });
        yield* seedTask({
          id: "leaf",
          parent: "root",
          source: "delegation",
          threadId: TASK_CHAT,
          status: "completed",
          completedAt: "2026-10-08T10:00:00.000Z",
        });
        yield* refuse(TASK_CHAT);
        const { sweep } = yield* PersonalReleaseNotices;
        yield* sweep;
        expect(messages(world).map((message) => message.threadId)).toEqual([TASK_CHAT]);
      }),
    );
  });

  it.live("a routine run hears it in its own chat", () => {
    const world = makeWorld([]);
    return run(
      world,
      Effect.gen(function* () {
        yield* seedChat(TASK_CHAT);
        yield* seedTask({ id: "routine-run", source: "routine", threadId: TASK_CHAT });
        yield* refuse(TASK_CHAT);
        const { sweep } = yield* PersonalReleaseNotices;
        yield* sweep;
        expect(messages(world).map((message) => message.threadId)).toEqual([TASK_CHAT]);
      }),
    );
  });

  it.live("never opens a chat: an archived chat with no other open one is dropped", () => {
    const world = makeWorld([]);
    return run(
      world,
      Effect.gen(function* () {
        yield* seedChat(CHAT, { archivedAt: CREATED });
        yield* refuse(CHAT);
        yield* refuse("not-a-bot-chat");
        const { sweep } = yield* PersonalReleaseNotices;
        yield* sweep;
        expect(world.harness.dispatched).toEqual([]);
        expect(yield* waitingChats).toEqual([]);
      }),
    );
  });
});

/** A bot with a command in the background that it said it waits for. */
const seedAwaited = (threadId: string, taskId: string, command: string, kind = "command") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedV2ProviderThread({
      threadId,
      driver: "claudeAgent",
      nativeId: `native-${threadId}`,
    });
    yield* sql`
      UPDATE orchestration_v2_projection_provider_threads
      SET payload_json = json_set(payload_json, '$.pendingBackgroundTasks',
        json(${JSON.stringify([{ taskId, kind, awaited: true, command }])}))
      WHERE thread_id = ${threadId}
    `;
  });

describe("a wait that already runs when a release is armed", () => {
  it.live("stops counting as work, and its chat is woken later", () => {
    const world = makeWorld([UNIT]);
    return run(
      world,
      Effect.gen(function* () {
        yield* seedChat(CHAT);
        yield* seedAwaited(CHAT, "bash_1", WAIT_COMMAND);
        const { sweep } = yield* PersonalReleaseNotices;
        yield* sweep;
        expect(world.released).toEqual([{ threadId: CHAT, taskIds: ["bash_1"] }]);
        expect(yield* waitingChats).toEqual([CHAT]);
        yield* sweep;
        expect(world.released).toHaveLength(1);
      }),
    );
  });

  it.live("leaves a build, a retry loop and every wait alone while nothing is armed", () => {
    const world = makeWorld([UNIT]);
    return run(
      world,
      Effect.gen(function* () {
        for (const chat of ["chat-build", "chat-retry", "chat-agent"]) yield* seedChat(chat);
        yield* seedAwaited("chat-build", "bash_1", "heavy-job.sh --label b -- pnpm build");
        yield* seedAwaited(
          "chat-retry",
          "bash_2",
          "until heavy-job.sh --label b -- pnpm build; do sleep 60; done",
        );
        yield* seedAwaited("chat-agent", "agent_1", WAIT_COMMAND, "subagent");
        const { sweep } = yield* PersonalReleaseNotices;
        yield* sweep;
        expect(world.released).toEqual([]);
        expect(world.asked).toBe(0);

        yield* seedChat(CHAT);
        yield* seedAwaited(CHAT, "bash_3", WAIT_COMMAND);
        world.units = [];
        yield* sweep;
        expect(world.released).toEqual([]);
        expect(yield* waitingChats).toEqual([]);
      }),
    );
  });

  it.live(
    "does not wake a chat its own wait already woke, and wakes it when that never happens",
    () => {
      const world = makeWorld([UNIT]);
      return run(
        world,
        Effect.gen(function* () {
          for (const chat of ["chat-loop", "chat-tail"]) {
            yield* seedChat(chat);
            yield* seedAwaited(chat, `bash_${chat}`, WAIT_COMMAND);
          }
          const { sweep } = yield* PersonalReleaseNotices;
          yield* sweep;
          world.units = [];
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
          yield* sweep;
          expect(messages(world)).toHaveLength(0);
          // The loop saw the unit go and its bot carried on.
          yield* seedV2Run({
            runId: "run-own",
            threadId: "chat-loop",
            requestedAt: new Date(Date.now() + 1_000).toISOString(),
            status: "completed",
          });
          yield* sweep;
          expect(yield* waitingChats).toEqual(["chat-tail"]);
          // The other command never ended by itself (`tail -f`) and is gone by now.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM orchestration_v2_projection_provider_threads`;
          const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
          yield* sweep;
          clock.mockRestore();
          expect(messages(world).map((message) => message.threadId)).toEqual(["chat-tail"]);
        }),
      );
    },
  );
});

describe("the hook that refuses a wait", () => {
  const ask = (
    base: string,
    tool: string,
    command: string,
    look?: () => Promise<ReadonlyArray<string> | null>,
  ) =>
    releaseWaitHook({ baseDir: base, threadId: CHAT }, look)!(
      {
        hook_event_name: "PreToolUse",
        tool_name: tool,
        tool_input: { command },
        tool_use_id: "t",
        session_id: "s",
        transcript_path: "",
        cwd: "/",
      } as never,
      "t",
      { signal: new AbortController().signal },
    );

  it.live("asks systemd only about a wait, and lets everything pass when nothing is armed", () => {
    const world = makeWorld([]);
    return run(
      world,
      Effect.gen(function* () {
        const base = yield* baseDir;
        // A throwaway server without a fake unit has no release at all.
        expect(yield* Effect.promise(() => ask(base, "Bash", WAIT_COMMAND))).toEqual({});
        expect(yield* Effect.promise(() => ask(base, "Bash", "ls"))).toEqual({});
        expect(yield* waitingChats).toEqual([]);
      }),
    );
  });

  it.live.each(["Bash", "Monitor"])(
    "refuses a %s wait under an armed release and notes the chat",
    (tool) => {
      const world = makeWorld([UNIT]);
      return run(
        world,
        Effect.gen(function* () {
          const base = yield* baseDir;
          const armed = () => Promise.resolve([UNIT]);
          const look = "systemctl --user list-units --state=active 'hbots-release-run-*.service'";
          expect(yield* Effect.promise(() => ask(base, tool, look, armed))).toEqual({});
          expect(yield* Effect.promise(() => ask(base, tool, "sleep 600", armed))).toEqual({});
          expect(yield* waitingChats).toEqual([]);

          const answer = (yield* Effect.promise(() => ask(base, tool, WAIT_COMMAND, armed))) as {
            readonly hookSpecificOutput?: Record<string, unknown>;
          };
          expect(answer.hookSpecificOutput?.permissionDecision).toBe("deny");
          expect(answer.hookSpecificOutput?.permissionDecisionReason).toContain(
            "End your turn now",
          );
          expect(answer.hookSpecificOutput?.permissionDecisionReason).toContain(
            "woken automatically",
          );
          expect(yield* waitingChats).toEqual([CHAT]);
        }),
      );
    },
  );

  it.live("lets a wait pass when systemd does not answer: that proves no release", () => {
    const world = makeWorld(null);
    return run(
      world,
      Effect.gen(function* () {
        const base = yield* baseDir;
        const silent = () => Promise.resolve(null);
        expect(yield* Effect.promise(() => ask(base, "Bash", WAIT_COMMAND, silent))).toEqual({});
      }),
    );
  });

  it("is not installed where nobody would be woken", () =>
    Effect.runPromise(
      Effect.sync(() => releaseWaitHook({ baseDir: "/tmp", threadId: CHAT })).pipe(
        withSchedulersEnv("off"),
        Effect.map((hook) => expect(hook).toBeUndefined()),
      ),
    ));
});

describe("which units count", () => {
  it("the live server watches the real units whatever its environment says", () => {
    const home = process.env.HOME!;
    const env = { HEAVY_JOB_RELEASE_UNITS: "fake-run-*.service" };
    expect(releaseUnitPattern(`${home}/.personal-bots/dev`, env)).toBe(
      "hbots-release-run-*.service",
    );
    expect(releaseUnitPattern("/tmp/throwaway", env)).toBe("fake-run-*.service");
    expect(releaseUnitPattern("/tmp/throwaway", {})).toBeNull();
    expect(releaseUnitPattern("/tmp/throwaway", { HEAVY_JOB_RELEASE_UNITS: "--all" })).toBeNull();
  });
  it("reads the version from the unit name", () => {
    expect(releaseUnitVersion(UNIT)).toBe("9.9.9");
    expect(releaseUnitVersion("something.service")).toBeNull();
  });
});
