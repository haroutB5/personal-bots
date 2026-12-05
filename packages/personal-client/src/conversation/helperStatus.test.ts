import {
  ProviderDriverKind,
  type OrchestrationV2Subagent,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveHelperStatus } from "./helperStatus.ts";

const efforts = {
  id: "effort",
  label: "Effort",
  type: "select" as const,
  options: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "High" },
  ],
};

const model = (slug: string, name: string): ServerProviderModel =>
  ({
    slug,
    name,
    isCustom: false,
    capabilities: createModelCapabilities({ optionDescriptors: [efforts] }),
  }) as unknown as ServerProviderModel;

const providers = [
  {
    instanceId: "claudeAgent",
    driver: ProviderDriverKind.make("claudeAgent"),
    models: [
      model("claude-opus-5-5", "Claude Opus 5.5"),
      model("claude-sonnet-5-5", "Claude Sonnet 5.5"),
      model("claude-haiku-5-5", "Claude Haiku 5.5"),
    ],
  },
] as unknown as ReadonlyArray<ServerProvider>;

const at = (second: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 5, 19, 0, second));

const helper = (
  id: string,
  input: {
    readonly model: string | null;
    readonly effort?: string;
    readonly status?: OrchestrationV2Subagent["status"];
    readonly title?: string | null;
    readonly threadId?: string;
    readonly startedAt?: number;
    readonly origin?: OrchestrationV2Subagent["origin"];
  },
): OrchestrationV2Subagent =>
  ({
    id,
    threadId: input.threadId ?? "thread-1",
    providerInstanceId: "claudeAgent",
    origin: input.origin ?? "provider_native",
    status: input.status ?? "running",
    title: input.title === undefined ? `Helper ${id}` : input.title,
    model: input.model,
    ...(input.model === null
      ? {}
      : {
          modelSelection: {
            instanceId: "claudeAgent",
            model: input.model,
            ...(input.effort === undefined
              ? {}
              : { options: [{ id: "effort", value: input.effort }] }),
          },
        }),
    startedAt: input.startedAt === undefined ? null : at(input.startedAt),
  }) as unknown as OrchestrationV2Subagent;

const open = [{ status: "ready" as const }];

describe("deriveHelperStatus", () => {
  it("shows nothing while no helper runs", () => {
    expect(
      deriveHelperStatus({
        threadId: "thread-1",
        subagents: [],
        providerSessions: open,
        providers,
      }),
    ).toBeNull();
    expect(
      deriveHelperStatus({
        threadId: "thread-1",
        subagents: [
          helper("a", { model: "claude-sonnet-5-5", effort: "medium", status: "completed" }),
          helper("b", { model: "claude-sonnet-5-5", effort: "medium", status: "failed" }),
          helper("c", { model: "claude-sonnet-5-5", effort: "medium", status: "interrupted" }),
        ],
        providerSessions: open,
        providers,
      }),
    ).toBeNull();
  });

  it("counts the running helpers with each one's model and effort", () => {
    const status = deriveHelperStatus({
      threadId: "thread-1",
      subagents: [
        helper("b", { model: "claude-opus-5-5", effort: "high", startedAt: 5, title: "Review" }),
        helper("a", { model: "claude-sonnet-5-5", effort: "medium", startedAt: 1, title: "Fix" }),
        helper("done", { model: "claude-haiku-5-5", effort: "medium", status: "completed" }),
      ],
      providerSessions: [{ status: "running" }],
      providers,
    });
    expect(status?.chipText).toBe("2 helpers · Sonnet 5.5 M, Opus 5.5 H");
    expect(status?.helpers.map((entry) => [entry.title, entry.wideLabel])).toEqual([
      ["Fix", "Sonnet 5.5 · Medium effort"],
      ["Review", "Opus 5.5 · High effort"],
    ]);
    expect(status?.accessibilityLabel).toBe(
      "2 helpers running: Sonnet 5.5, Medium effort; Opus 5.5, High effort. Shows the list.",
    );
  });

  it("groups helpers on the same model and effort", () => {
    const status = deriveHelperStatus({
      threadId: "thread-1",
      subagents: [
        helper("a", { model: "claude-sonnet-5-5", effort: "medium", startedAt: 1 }),
        helper("b", { model: "claude-haiku-5-5", effort: "medium", startedAt: 2 }),
        helper("c", {
          model: "claude-sonnet-5-5",
          effort: "medium",
          startedAt: 3,
          status: "waiting",
        }),
      ],
      providerSessions: open,
      providers,
    });
    expect(status?.chipText).toBe("3 helpers · Sonnet 5.5 M ×2, Haiku 5.5 M");
    expect(status?.accessibilityLabel).toBe(
      "3 helpers running: 2 on Sonnet 5.5, Medium effort; Haiku 5.5, Medium effort. Shows the list.",
    );
  });

  it("says one helper, and model unknown when the launch reported none", () => {
    const status = deriveHelperStatus({
      threadId: "thread-1",
      subagents: [helper("a", { model: null, title: "  " })],
      providerSessions: open,
      providers,
    });
    expect(status?.chipText).toBe("1 helper · model unknown");
    expect(status?.helpers[0]).toMatchObject({ title: null, modelLabel: null, wideLabel: null });
  });

  it("ignores another chat's helpers", () => {
    expect(
      deriveHelperStatus({
        threadId: "thread-1",
        subagents: [helper("a", { model: "claude-sonnet-5-5", threadId: "thread-2" })],
        providerSessions: open,
        providers,
      }),
    ).toBeNull();
  });

  it("clears when the chat's session stopped, so an unsettled record cannot keep it up", () => {
    for (const providerSessions of [
      [],
      [{ status: "stopped" as const }],
      [{ status: "error" as const }],
    ]) {
      expect(
        deriveHelperStatus({
          threadId: "thread-1",
          subagents: [helper("a", { model: "claude-sonnet-5-5", effort: "medium" })],
          providerSessions,
          providers,
        }),
      ).toBeNull();
    }
  });

  it("keeps a delegated helper up after the chat's idle session is released", () => {
    const status = deriveHelperStatus({
      threadId: "thread-1",
      subagents: [
        helper("a", { model: "claude-sonnet-5-5", effort: "medium", origin: "app_owned" }),
        helper("b", { model: "claude-haiku-5-5", effort: "medium" }),
      ],
      providerSessions: [{ status: "stopped" }],
      providers,
    });
    expect(status?.chipText).toBe("1 helper · Sonnet 5.5 M");
  });
});
