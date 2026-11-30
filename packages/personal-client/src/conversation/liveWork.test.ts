import {
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  groupRunWork,
  humanizeToolName,
  runLiveStatus,
  runWork,
  workStepLabel,
} from "./liveWork.ts";

// Fake credentials are built at run time, so no scanner mistakes this file for a leak.
const fakeKey = (...parts: ReadonlyArray<string>) => parts.join("");
const GH_KEY = fakeKey("gh", "p_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8");

const threadId = ThreadId.make("thread-1");
const instanceId = ProviderInstanceId.make("codex");
const at = (iso: string) => DateTime.makeUnsafe(iso);
const requestedAt = at("2026-06-20T00:00:00.000Z");
const startedAt = at("2026-06-20T00:00:10.000Z");
const completedAt = at("2026-06-20T00:02:10.000Z");
const itemAt = at("2026-06-20T00:00:20.000Z");

function run(
  status: OrchestrationV2Run["status"],
  ordinal = 1,
  startedAtValue: OrchestrationV2Run["startedAt"] = startedAt,
): OrchestrationV2Run {
  return {
    id: RunId.make(`run-${ordinal}`),
    threadId,
    ordinal,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "gpt-5.4" },
    providerThreadId: null,
    userMessageId: MessageId.make(`user-${ordinal}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt,
    startedAt: startedAtValue,
    completedAt:
      status === "running" || status === "starting" || status === "queued" || status === "preparing"
        ? null
        : completedAt,
    checkpointId: null,
    contextHandoffId: null,
  };
}

const itemBase = {
  threadId,
  runId: RunId.make("run-1"),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  title: null,
  startedAt: itemAt,
  completedAt: null,
  updatedAt: itemAt,
} as const;

function reasoning(id: string, text: string, status: OrchestrationV2TurnItem["status"]) {
  return {
    ...itemBase,
    id: TurnItemId.make(id),
    ordinal: 1,
    status,
    type: "reasoning" as const,
    text,
    streaming: status === "running",
  } satisfies OrchestrationV2TurnItem;
}

function command(id: string, input: string, status: OrchestrationV2TurnItem["status"]) {
  return {
    ...itemBase,
    id: TurnItemId.make(id),
    ordinal: 2,
    status,
    type: "command_execution" as const,
    input,
  } satisfies OrchestrationV2TurnItem;
}

function item(
  id: string,
  ordinal: number,
  fields: Record<string, unknown>,
): OrchestrationV2TurnItem {
  return {
    ...itemBase,
    id: TurnItemId.make(id),
    ordinal,
    ...fields,
  } as OrchestrationV2TurnItem;
}

function projection(
  runs: ReadonlyArray<OrchestrationV2Run>,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): OrchestrationV2ThreadProjection {
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project-1"),
      title: "Work log",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: requestedAt,
      updatedAt: completedAt,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [...runs],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [...items],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: items.map((item, position) => ({
      position,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    })),
    updatedAt: completedAt,
  };
}

describe("runWork", () => {
  it("is idle when the thread has no run", () => {
    expect(runWork(projection([], []))).toEqual({ phase: "idle" });
  });

  it("turns working while a run is running and follows the latest running step", () => {
    const work = runWork(
      projection(
        [run("running")],
        [
          reasoning("think-1", "Checking the test layout.", "completed"),
          command("cmd-1", "pnpm test", "running"),
        ],
      ),
    );

    expect(work).toMatchObject({
      phase: "working",
      runId: "run-1",
      startedAt: "2026-06-20T00:00:10.000Z",
      current: { kind: "command", label: "pnpm test", status: "running" },
    });
    expect(work.phase === "working" ? work.steps : []).toHaveLength(2);
  });

  it("keeps one current line through many reasoning chunks", () => {
    const work = runWork(
      projection(
        [run("running")],
        [
          reasoning("think-1", "First look at the feed.", "completed"),
          reasoning("think-2", "Second pass over the feed.", "completed"),
          reasoning("think-3", "Third pass over the feed.", "completed"),
          reasoning("think-4", "Fourth pass over the feed.", "completed"),
          reasoning("think-5", "The live row needs the latest line.", "running"),
        ],
      ),
    );

    expect(work.phase).toBe("working");
    if (work.phase !== "working") return;
    expect(work.current).toEqual({
      kind: "thinking",
      id: "think-5",
      line: "The live row needs the latest line.",
      status: "running",
    });
    expect(work.steps).toHaveLength(5);
  });

  it("settles with the step count and the run duration", () => {
    const work = runWork(
      projection(
        [run("completed")],
        [
          reasoning("think-1", "**Planning the change.**\nThen the edit.", "completed"),
          command("cmd-1", "pnpm typecheck", "completed"),
          command("cmd-2", "pnpm test", "completed"),
        ],
      ),
    );

    expect(work.phase).toBe("settled");
    if (work.phase !== "settled") return;
    expect(work.durationMs).toBe(120_000);
    expect(work.summary).toEqual({ count: 3, kind: "command", hasFailure: false });
    expect(work.steps.map((step) => step.status)).toEqual(["completed", "completed", "completed"]);
  });

  it("settles an interrupted run as cancelled with no running step", () => {
    const work = runWork(
      projection(
        [run("interrupted")],
        [command("cmd-1", "pnpm test", "completed"), command("cmd-2", "pnpm build", "running")],
      ),
    );

    expect(work.phase).toBe("settled");
    if (work.phase !== "settled") return;
    expect(work.steps.map((step) => step.status)).toEqual(["completed", "cancelled"]);
  });

  it("marks a failed step in the settled summary", () => {
    const work = runWork(
      projection(
        [run("completed")],
        [command("cmd-1", "pnpm lint", "failed"), command("cmd-2", "pnpm test", "completed")],
      ),
    );

    expect(work.phase).toBe("settled");
    if (work.phase !== "settled") return;
    expect(work.summary.hasFailure).toBe(true);
  });

  it("ignores approvals, notifications and plan rows", () => {
    const approval = {
      ...itemBase,
      id: TurnItemId.make("approval-1"),
      ordinal: 9,
      status: "completed" as const,
      type: "approval_request" as const,
      requestId: "request-1" as never,
      requestKind: "command" as const,
    } satisfies OrchestrationV2TurnItem;
    const notification = {
      ...itemBase,
      id: TurnItemId.make("note-1"),
      ordinal: 10,
      status: "completed" as const,
      type: "notification" as const,
      message: "Done",
      level: "info" as const,
    } as unknown as OrchestrationV2TurnItem;
    const work = runWork(
      projection([run("completed")], [approval, notification, command("cmd-1", "ls", "completed")]),
    );

    expect(work.phase).toBe("settled");
    if (work.phase !== "settled") return;
    expect(work.steps).toHaveLength(1);
    expect(work.summary.count).toBe(1);
  });

  it("does not count a checkpoint as a step", () => {
    const checkpoint = item("checkpoint-1", 11, {
      status: "completed",
      type: "checkpoint",
      checkpointId: "checkpoint-1",
      scopeId: "scope-1",
      files: [],
    });
    const work = runWork(
      projection([run("completed")], [checkpoint, command("cmd-1", "ls", "completed")]),
    );

    expect(work.phase).toBe("settled");
    if (work.phase !== "settled") return;
    expect(work.steps).toHaveLength(1);
    expect(work.summary.count).toBe(1);
  });

  it("uses only the latest run's items", () => {
    const older: OrchestrationV2TurnItem = {
      ...command("cmd-old", "pnpm old", "completed"),
      runId: RunId.make("run-0"),
    };
    const work = runWork(
      projection([run("completed", 1)], [older, command("cmd-new", "pnpm new", "completed")]),
    );

    expect(work.phase).toBe("settled");
    if (work.phase !== "settled") return;
    expect(work.steps.map((step) => (step.kind === "command" ? step.label : step.id))).toEqual([
      "pnpm new",
    ]);
  });

  it("counts wire-collapsed deferred work in the settled summary", () => {
    const anchor = {
      ...reasoning("think-1", "First thought.", "completed"),
      deferredWork: { cursor: "work-page" as never, itemCount: 221, lastOrdinal: 1_000_221 },
    };
    const work = runWork(projection([run("completed")], [anchor]));

    expect(work.phase).toBe("settled");
    if (work.phase !== "settled") return;
    expect(work.steps).toHaveLength(1);
    expect(work.deferredCount).toBe(220);
    expect(work.summary.count).toBe(221);
  });

  it("drops a leading cd prefix from a command label", () => {
    const work = runWork(
      projection(
        [run("running")],
        [
          command("cmd-1", "cd /repo && pnpm test", "completed"),
          command("cmd-2", "cd '/repo with space'; git status --short", "running"),
        ],
      ),
    );

    expect(work.phase).toBe("working");
    if (work.phase !== "working") return;
    expect(work.current).toMatchObject({ kind: "command", label: "git status --short" });
    expect(work.steps.map((step) => workStepLabel(step))).toEqual([
      "pnpm test",
      "git status --short",
    ]);
  });

  it("masks credentials in the work row, running and settled (1.67.73)", () => {
    const items = [
      command("cmd-1", `cd /repo && GH_TOKEN=${GH_KEY} gh pr list`, "completed"),
      command("cmd-2", "mysql --password hunter3 -e 'select 1'", "running"),
      reasoning("think-1", "Trying DB_PASSWORD=hunter2 next", "completed"),
    ];
    const work = runWork(projection([run("running")], items));
    expect(work.phase).toBe("working");
    if (work.phase !== "working") return;
    const labels = work.steps.map((step) => workStepLabel(step));
    expect(labels).toContain("[hidden] gh pr list");
    expect(labels).toContain("mysql --password [hidden] -e 'select 1'");
    expect(work.current).toMatchObject({ label: "mysql --password [hidden] -e 'select 1'" });
    const settled = runWork(projection([run("completed")], items));
    expect(settled.phase).toBe("settled");
    const all = JSON.stringify([work, settled]);
    for (const secret of [GH_KEY, "hunter3", "hunter2"]) expect(all).not.toContain(secret);
  });

  it("shows long paths in the work row word for word (1.67.73 review)", () => {
    const items = [
      command("cmd-1", "ls /home/harout/Claude/AI/_wt/hbots-slot-1/apps/hbots-mobile", "completed"),
      command("cmd-2", "git diff -- packages/contracts/src/personalProgressNote.ts", "running"),
    ];
    const work = runWork(projection([run("running")], items));
    expect(work.phase).toBe("working");
    if (work.phase !== "working") return;
    expect(work.steps.map((step) => workStepLabel(step))).toEqual([
      "ls /home/harout/Claude/AI/_wt/hbots-slot-1/apps/hbots-mobile",
      "git diff -- packages/contracts/src/personalProgressNote.ts",
    ]);
  });

  it("keeps a bare cd command unchanged", () => {
    const work = runWork(projection([run("running")], [command("cmd-1", "cd /repo", "running")]));

    expect(work.phase).toBe("working");
    if (work.phase !== "working") return;
    expect(work.current).toMatchObject({ label: "cd /repo" });
  });

  it("humanises mcp tool names", () => {
    const work = runWork(
      projection(
        [run("running")],
        [
          item("tool-1", 3, {
            type: "dynamic_tool",
            toolName: "mcp__t3-code__update_work_record",
            title: null,
            input: {},
            status: "running",
          }),
        ],
      ),
    );

    expect(work.phase).toBe("working");
    if (work.phase !== "working") return;
    expect(work.current).toMatchObject({ kind: "tool", label: "update work record" });
  });

  it("counts subagents and searches as steps with readable labels", () => {
    const work = runWork(
      projection(
        [run("running")],
        [
          item("sub-1", 3, { type: "subagent", status: "running" }),
          item("web-1", 4, { type: "web_search", status: "completed" }),
          item("search-1", 5, { type: "file_search", status: "completed" }),
          item("error-1", 6, { type: "error", status: "completed" }),
        ],
      ),
    );

    expect(work.phase).toBe("working");
    if (work.phase !== "working") return;
    expect(work.steps.map((step) => workStepLabel(step))).toEqual([
      "Subagent",
      "Web search",
      "File search",
      "Error",
    ]);
  });

  it("keeps the previous summary while the next run is still queued", () => {
    const work = runWork(
      projection(
        [run("completed", 1), run("queued", 2, null)],
        [command("cmd-1", "pnpm test", "completed")],
      ),
    );

    expect(work.phase).toBe("settled");
    if (work.phase !== "settled") return;
    expect(work.runId).toBe("run-1");
    expect(work.summary.count).toBe(1);
  });

  it("follows the queued run once it starts", () => {
    const work = runWork(
      projection(
        [run("completed", 1), run("running", 2)],
        [
          command("cmd-1", "pnpm test", "completed"),
          { ...command("cmd-2", "pnpm build", "running"), runId: RunId.make("run-2") },
        ],
      ),
    );

    expect(work.phase).toBe("working");
    if (work.phase !== "working") return;
    expect(work.runId).toBe("run-2");
  });

  it("keeps the spinner and says it waits on background work", () => {
    const work = runWork(projection([run("waiting")], [command("cmd-1", "sleep 600", "waiting")]));

    expect(work.phase).toBe("working");
    if (work.phase !== "working") return;
    expect(work.waitingOnBackground).toBe(true);
    expect(work.current).toMatchObject({ status: "running" });
  });
  describe("empty live lines", () => {
    it.each(["{}", "[]", "", "   ", "{ }", " [ ] "])(
      "treats a running command with input %j as not started yet",
      (input) => {
        const work = runWork(projection([run("running")], [command("cmd-1", input, "running")]));

        expect(work.phase).toBe("working");
        if (work.phase !== "working") return;
        expect(work.current).toBeNull();
        expect(work.steps).toHaveLength(0);
      },
    );

    it.each(["Bash: {}", "mcp__t3-code__update_work_record: {}", "Read: [ ]", "Bash:{ }"])(
      "treats a tool called without arguments (%j) as not started yet",
      (input) => {
        const work = runWork(projection([run("running")], [command("cmd-1", input, "running")]));

        expect(work.phase).toBe("working");
        if (work.phase !== "working") return;
        expect(work.current).toBeNull();
        expect(work.steps).toHaveLength(0);
      },
    );

    it("keeps a command whose arguments follow the tool name", () => {
      const work = runWork(
        projection([run("running")], [command("cmd-1", 'Bash: {"command":"ls"}', "running")]),
      );

      expect(work.phase).toBe("working");
      if (work.phase !== "working") return;
      expect(work.steps).toHaveLength(1);
    });

    it("falls back to the previous step while the new command has no input", () => {
      const work = runWork(
        projection(
          [run("running")],
          [command("cmd-1", "pnpm test", "completed"), command("cmd-2", "{}", "running")],
        ),
      );

      expect(work.phase).toBe("working");
      if (work.phase !== "working") return;
      expect(work.current).toMatchObject({ kind: "command", label: "pnpm test" });
      expect(work.steps).toHaveLength(1);
    });

    it("shows the real input once it arrives", () => {
      const work = runWork(
        projection([run("running")], [command("cmd-1", "git status", "running")]),
      );

      expect(work.phase).toBe("working");
      if (work.phase !== "working") return;
      expect(work.current).toMatchObject({ label: "git status" });
    });

    it("does not count an empty command in a settled run", () => {
      const work = runWork(
        projection(
          [run("completed")],
          [command("cmd-1", "ls", "completed"), command("cmd-2", "[]", "completed")],
        ),
      );

      expect(work.phase).toBe("settled");
      if (work.phase !== "settled") return;
      expect(work.summary.count).toBe(1);
    });
  });

  describe("wire-collapsed count", () => {
    const deferredWork = (itemCount: number) => ({
      cursor: "work-page" as never,
      itemCount,
      lastOrdinal: 1_000_000 + itemCount,
    });

    it("shows the exact count for a 499-item group anchored on a real step", () => {
      const anchor = {
        ...command("cmd-anchor", "ls", "completed"),
        deferredWork: deferredWork(499),
      };
      const work = runWork(projection([run("completed")], [anchor]));

      expect(work.phase).toBe("settled");
      if (work.phase !== "settled") return;
      expect(work.steps).toHaveLength(1);
      expect(work.deferredCount).toBe(498);
      expect(work.summary.count).toBe(499);
    });

    it("drops the empty reasoning the server reports among 499 items", () => {
      const anchor = {
        ...command("cmd-anchor", "ls", "completed"),
        deferredWork: { ...deferredWork(499), emptyItemCount: 120 },
      };
      const work = runWork(projection([run("completed")], [anchor]));

      expect(work.phase).toBe("settled");
      if (work.phase !== "settled") return;
      expect(work.steps).toHaveLength(1);
      expect(work.deferredCount).toBe(378);
      expect(work.summary.count).toBe(379);
    });

    it("counts every omitted row when an older server leaves the field out", () => {
      const anchor = {
        ...command("cmd-anchor", "ls", "completed"),
        deferredWork: deferredWork(499),
      };
      const work = runWork(projection([run("completed")], [anchor]));

      expect(work.phase).toBe("settled");
      if (work.phase !== "settled") return;
      expect(work.deferredCount).toBe(498);
    });

    it("does not count an empty anchor as a step or as an omitted row", () => {
      const anchor = {
        ...reasoning("think-anchor", "", "completed"),
        deferredWork: deferredWork(499),
      };
      const work = runWork(projection([run("completed")], [anchor]));

      expect(work.phase).toBe("settled");
      if (work.phase !== "settled") return;
      expect(work.steps).toHaveLength(0);
      expect(work.deferredCount).toBe(498);
      expect(work.summary.count).toBe(498);
    });
  });

  describe("groupRunWork", () => {
    const member = (status: OrchestrationV2Run["status"], items: OrchestrationV2TurnItem[]) =>
      projection([run(status)], items);

    it("shows the speaking member's work while the round is live", () => {
      const work = groupRunWork({
        roundLive: true,
        memberProjection: member("running", [
          command("cmd-1", "pnpm test", "completed"),
          command("cmd-2", "git status", "running"),
        ]),
      });

      expect(work.phase).toBe("working");
      if (work.phase !== "working") return;
      expect(work.current).toMatchObject({ label: "git status" });
    });

    it("shows nothing before the member thread has loaded", () => {
      expect(groupRunWork({ roundLive: true, memberProjection: null }).phase).toBe("idle");
    });

    it("shows nothing when the round is not live", () => {
      const work = groupRunWork({
        roundLive: false,
        memberProjection: member("running", [command("cmd-1", "ls", "running")]),
      });

      expect(work.phase).toBe("idle");
    });

    it("hides the member's previous turn while the next one is queued", () => {
      const work = groupRunWork({
        roundLive: true,
        memberProjection: member("completed", [command("cmd-1", "ls", "completed")]),
      });

      expect(work.phase).toBe("idle");
    });
  });

  it("strips server prefixes on dot-separated MCP tool names and keeps subagent titles", () => {
    expect(humanizeToolName("t3-code.html_render")).toBe("html render");
    expect(humanizeToolName("chrome-devtools.navigate_page")).toBe("navigate page");
    const subagent = {
      ...itemBase,
      id: TurnItemId.make("sub-1"),
      ordinal: 2,
      status: "running" as const,
      type: "subagent" as const,
      title: "Audit Android UI",
      subagentId: "sub-agent-1" as never,
      subagentName: "research",
    } as unknown as OrchestrationV2TurnItem;
    const work = runWork(projection([run("running")], [subagent]));
    expect(work.phase).toBe("working");
    if (work.phase !== "working") return;
    expect(work.current).toMatchObject({ kind: "tool", label: "Audit Android UI" });
  });
});

describe("runLiveStatus", () => {
  const bash = (
    id: string,
    ordinal: number,
    status: OrchestrationV2TurnItem["status"],
    extra = {},
  ) =>
    item(id, ordinal, {
      type: "command_execution",
      status,
      input: "cd /home/harout/app && TOKEN=abc ./gradlew assembleRelease",
      ...extra,
    });

  it("says what the live command is for, never the command", () => {
    const line = runLiveStatus(
      projection(
        [run("running")],
        [
          bash("done", 1, "completed", { description: "Check the tree" }),
          bash("live", 2, "running", { description: "build APK" }),
        ],
      ),
    );
    expect(line).toBe("Running: build APK");
  });

  it("reads like the server's line: no description, tools, questions", () => {
    expect(runLiveStatus(projection([run("running")], [bash("live", 1, "running")]))).toBe(
      "Running a command",
    );
    expect(
      runLiveStatus(
        projection(
          [run("running")],
          [
            item("tool", 1, {
              type: "dynamic_tool",
              status: "running",
              toolName: "mcp__t3-code__update_work_record",
              input: {},
            }),
          ],
        ),
      ),
    ).toBe("Running: update work record");
    expect(
      runLiveStatus(
        projection(
          [run("running")],
          [
            item("ask", 1, {
              type: "user_input_request",
              status: "waiting",
              requestId: "request-1",
              questions: [],
            }),
          ],
        ),
      ),
    ).toBe("Waiting for your answer");
  });

  it("is null between steps, for a monitor, an ended run, and another run's open step", () => {
    expect(
      runLiveStatus(
        projection([run("running")], [bash("done", 1, "completed", { description: "x" })]),
      ),
    ).toBeNull();
    expect(
      runLiveStatus(
        projection(
          [run("running")],
          [bash("mon", 1, "running", { description: "Watch the log", monitor: true })],
        ),
      ),
    ).toBeNull();
    expect(
      runLiveStatus(
        projection([run("completed")], [bash("live", 1, "running", { description: "x" })]),
      ),
    ).toBeNull();
    expect(
      runLiveStatus(
        projection(
          [run("completed", 1), run("running", 2)],
          [bash("old", 1, "running", { description: "Old step" })],
        ),
      ),
    ).toBeNull();
    expect(runLiveStatus(projection([], []))).toBeNull();
  });

  it("hides what the description should not show", () => {
    const line = runLiveStatus(
      projection(
        [run("running")],
        [bash("live", 1, "running", { description: "Read /home/harout/.ssh/id_ed25519" })],
      ),
    );
    expect(line).toBe("Running: Read id_ed25519");
  });
});

// Review of 5d5189a49a8a (item 1): a work row was cut before it was masked, so a cut inside a
// quoted secret showed its first words. The row's 4,000-character cut, landing on each
// character of the value in turn.
describe("a work row never shows a secret its cut lands in", () => {
  const value = "zebrafjord quillmoss tarnwhistle";
  const pieces = ["zeb", "qui", "tar"];
  const rowCut = 4_000;
  const label = (input: string, kind: "command" | "thinking") => {
    const step =
      kind === "command" ? command("c", input, "running") : reasoning("t", input, "running");
    const work = runWork(projection([run("running")], [step]));
    if (work.phase !== "working" || work.current === null) return "";
    return "label" in work.current ? work.current.label : work.current.line;
  };
  it.each([
    ['NAME="value"', 'PASSWORD="'],
    ["JSON password", '{"password": "'],
    ["curl -u", 'curl -u "admin:'],
  ] as const)("%s, as a command and as a thought", (_name, before) => {
    for (const kind of ["command", "thinking"] as const) {
      for (let offset = 0; offset <= value.length; offset += 1) {
        const pad = rowCut - 1 - before.length - offset;
        const filler = `${"word ".repeat(Math.ceil(pad / 5)).slice(0, pad - 1)} `;
        const shown = label(`${filler}${before}${value}" ok${" tail".repeat(5_000)}`, kind);
        expect(shown.length, `${kind} ${String(offset)}`).toBeGreaterThan(rowCut - 200);
        expect(
          pieces.filter((piece) => shown.includes(piece)),
          `${kind} ${String(offset)}`,
        ).toEqual([]);
      }
    }
  });
});

// Review of 96f7c6884cd0 (P1): the cut read the raw text past where reading stopped, and a
// closing quote took a shell wrapper off in one try only, so rows over 20,000 lost real text.
describe("a work row over 20,000 characters keeps its text", () => {
  const label = (input: string, kind: "command" | "thinking") => {
    const step =
      kind === "command" ? command("c", input, "running") : reasoning("t", input, "running");
    const work = runWork(projection([run("running")], [step]));
    if (work.phase !== "working" || work.current === null) return "";
    return "label" in work.current ? work.current.label : work.current.line;
  };
  const rest = "More thinking about the problem here. ".repeat(700);

  it("a thought keeps its last word", () => {
    expect(rest.length).toBeGreaterThan(20_000);
    expect(label(`I will check the logs. ${rest}`, "thinking")).toBe("I will check the logs.");
    expect(label(`**Checking the logs**\n${rest}`, "thinking")).toBe("Checking the logs");
    expect(label(`I will check the logs. ${rest.slice(0, 1_000)}`, "thinking")).toBe(
      "I will check the logs.",
    );
  });

  it("a command in a shell wrapper shows the command, as before masking came first", () => {
    const body = 'print("hello world")\n'.repeat(1_500);
    for (const wrapped of [
      `/bin/bash -lc 'python - <<EOF\n${body}EOF'`,
      `bash -lc "python - <<EOF\n${body}EOF"`,
    ]) {
      expect(wrapped.length).toBeGreaterThan(20_000);
      const shown = label(wrapped, "command");
      expect(shown.startsWith(wrapped.slice(0, 40)), shown.slice(0, 60)).toBe(true);
      expect(shown.length).toBeGreaterThan(3_900);
      expect(shown.endsWith("…")).toBe(true);
      expect(shown.endsWith("……")).toBe(false);
    }
    // Short enough to read whole, the wrapper still comes off.
    expect(label(`bash -lc 'python - <<EOF\n${body.slice(0, 3_000)}EOF'`, "command")).toBe(
      `python - <<EOF\n${body.slice(0, 3_000)}EOF`,
    );
  });
});
