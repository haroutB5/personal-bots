// hbots: personal tests for orchestration-v2/threadHistoryPaging.test.ts, moved out of upstream's file (phase 3 step 2).
import {
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { deferWorkHistoryRows } from "../../../orchestration-v2/threadHistoryPaging.ts";

const NOW = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const THREAD = ThreadId.make("thread-1");
const RUN = RunId.make("run-interrupt-1");

function makeRow(
  index: number,
  options?: { readonly outputBytes?: number },
): OrchestrationV2ProjectedTurnItem {
  const id = TurnItemId.make(`item-${index}`);
  const output =
    options?.outputBytes !== undefined ? "x".repeat(options.outputBytes) : `output-${index}`;
  return {
    position: index,
    visibility: "local",
    sourceThreadId: THREAD,
    sourceItemId: id,
    item: {
      id,
      type: "command_execution",
      threadId: THREAD,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: index + 1,
      status: "completed",
      title: `Command ${index}`,
      input: `cmd-${index}`,
      output,
      exitCode: 0,
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
    },
  };
}

describe("threadHistoryPaging", () => {
  it("reports how many omitted rows are empty reasoning or empty commands", () => {
    const reasoning = (index: number, text: string) => {
      const row = makeRow(index);
      return {
        ...row,
        item: { ...row.item, type: "reasoning", text, runId: RUN, runStatus: "completed" },
      } as unknown as OrchestrationV2ProjectedTurnItem;
    };
    const command = (index: number, input: string) => {
      const row = makeRow(index);
      return {
        ...row,
        item: { ...row.item, type: "command_execution", input, runId: RUN, runStatus: "completed" },
      } as unknown as OrchestrationV2ProjectedTurnItem;
    };
    const work = Array.from({ length: 499 }, (_, index) => {
      const row = makeRow(index);
      return { ...row, item: { ...row.item, runId: RUN, runStatus: "completed" } };
    });
    // The anchor (index 0) is empty too, but is not an omitted row.
    const rows = work.map((row, index) =>
      index === 0 || (index >= 10 && index < 13)
        ? reasoning(index, "")
        : index === 20
          ? reasoning(index, "  ")
          : index === 21
            ? reasoning(index, "[]")
            : index === 22
              ? reasoning(index, "Checking the schema.")
              : index === 23
                ? reasoning(index, "{ }")
                : index === 24
                  ? reasoning(index, "\u00a0\n")
                  : index === 25
                    ? command(index, "")
                    : index === 26
                      ? command(index, "Bash: {}")
                      : index === 27
                        ? command(index, "mcp__t3.tool: [ ]")
                        : index === 28
                          ? command(index, "Bash: ls")
                          : index === 29
                            ? command(index, 'Bash: {"command":"ls"}')
                            : index === 30
                              ? command(index, "echo hello: {}")
                              : row,
    );
    const deferred = deferWorkHistoryRows(rows)[0]!.item.deferredWork!;
    expect(deferred.itemCount).toBe(499);
    expect(deferred.emptyItemCount).toBe(10);
    expect(deferWorkHistoryRows(work as never)[0]!.item.deferredWork!.emptyItemCount).toBe(0);
  });
});
