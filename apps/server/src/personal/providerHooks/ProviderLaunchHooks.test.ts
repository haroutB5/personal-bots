import { describe, expect, it } from "@effect/vitest";
import { MessageId, PersonalTaskId, ProviderDriverKind, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import { personalTaskMessageContext } from "../tasks/taskShared.ts";
import type { PersonalTurnContextShape } from "../turnContext/PersonalTurnContext.ts";
import {
  makePersonalProviderLaunchHooks,
  noProviderLaunchHooks,
  ProviderLaunchHooks,
  type PrepareTurnInput,
} from "./ProviderLaunchHooks.ts";

const THREAD = ThreadId.make("thread-hooks");
const MESSAGE = MessageId.make("message-now");
const ENDPOINT = "http://127.0.0.1:4567/api/mcp";
const AUTH = "Bearer token-1";

const turnContext = (input: {
  readonly bot: boolean;
  readonly external?: ReadonlyArray<{ readonly serverId: string; readonly slug: string }>;
  readonly extraContext?: string;
  readonly onSent?: () => Effect.Effect<void>;
}): PersonalTurnContextShape => ({
  sessionInstructions: () => Effect.succeed(input.bot ? Option.some("BOT PERSONA") : Option.none()),
  sessionPersonal: () =>
    Effect.succeed({
      personalBot: input.bot,
      personalBotId: input.bot ? "bot-7" : undefined,
      personalTaskChat: false,
      secretEnvironment: input.bot ? { PB_SECRET_X: "value" } : undefined,
    }),
  isPersonalBotThread: () => Effect.succeed(input.bot),
  externalMcpServersForThread: () => Effect.succeed(input.external ?? []),
  uniqueTitle: ({ title }) => Effect.succeed(title),
  prepareTurn: (turn) =>
    Effect.succeed({
      text: `${turn.text} (quoted)`,
      extraContext: input.extraContext,
      memoryBlock: undefined,
      memoryPreferencesBlock: undefined,
      callContext: "",
      onSent: input.onSent ?? (() => Effect.void),
      onDropped: Effect.void,
    }),
});

const noRecords: Pick<ProjectionStoreV2Shape, "getThreadRecords"> = {
  getThreadRecords: () => Effect.die("no thread records in this test"),
};

const turnInput = (overrides: Partial<PrepareTurnInput> = {}): PrepareTurnInput => ({
  threadId: THREAD,
  runId: RunId.make("run-1"),
  message: { id: MESSAGE, text: "hello", context: null },
  freshContext: false,
  session: {
    driver: ProviderDriverKind.make("claudeAgent"),
    createdAt: DateTime.makeUnsafe("2026-12-16T09:00:00.000Z"),
  },
  maxInputChars: 100_000,
  ...overrides,
});

describe("ProviderLaunchHooks", () => {
  it.effect("does nothing when no hooks are provided", () =>
    Effect.gen(function* () {
      const hooks = yield* ProviderLaunchHooks;
      expect(hooks).toBe(noProviderLaunchHooks);
      const mcp = yield* hooks.mcpSession(THREAD);
      expect(mcp.capabilities).toEqual([]);
      expect(mcp.matches(new Set(["bots"]))).toBe(true);
      const config = { endpoint: ENDPOINT, authorizationHeader: AUTH };
      expect(mcp.withExtraServers(config)).toBe(config);
      expect(yield* hooks.sessionLaunch(THREAD)).toEqual({});
      const turn = yield* hooks.prepareTurn(turnInput());
      const message = { id: MESSAGE, text: "hello" };
      expect(turn.rewrite(message)).toBe(message);
      expect(turn.context).toBe("");
      expect(turn.carriesContext).toBe(false);
    }),
  );

  it.effect("grants a bot thread the personal toolkits and its external MCP servers", () =>
    Effect.gen(function* () {
      const hooks = makePersonalProviderLaunchHooks({
        turnContext: turnContext({ bot: true, external: [{ serverId: "s/1", slug: "notion" }] }),
        projectionStore: noRecords,
      });
      const mcp = yield* hooks.mcpSession(THREAD);
      expect(mcp.capabilities).toEqual(["bots", "personal"]);
      expect(mcp.matches(new Set(["orchestration", "bots", "personal"]))).toBe(true);
      expect(mcp.matches(new Set(["orchestration"]))).toBe(false);
      const stale = {
        endpoint: ENDPOINT,
        authorizationHeader: AUTH,
        mcpProject: "p",
        extraMcpServers: [{ name: "ext-old", url: "http://x", authorizationHeader: "old" }],
      };
      expect(mcp.withExtraServers(stale)).toEqual({
        endpoint: ENDPOINT,
        authorizationHeader: AUTH,
        mcpProject: "p",
        extraMcpServers: [
          {
            name: "ext-notion",
            url: "http://127.0.0.1:4567/api/personal/external-mcp/s%2F1/mcp",
            authorizationHeader: AUTH,
          },
        ],
      });
    }),
  );

  it.effect("a plain thread gets no personal capability and loses stale extra servers", () =>
    Effect.gen(function* () {
      const hooks = makePersonalProviderLaunchHooks({
        turnContext: turnContext({ bot: false, external: [{ serverId: "s1", slug: "notion" }] }),
        projectionStore: noRecords,
      });
      const mcp = yield* hooks.mcpSession(THREAD);
      expect(mcp.capabilities).toEqual([]);
      expect(mcp.matches(new Set(["bots"]))).toBe(false);
      expect(mcp.matches(new Set(["orchestration"]))).toBe(true);
      expect(
        mcp.withExtraServers({
          endpoint: ENDPOINT,
          authorizationHeader: AUTH,
          extraMcpServers: [{ name: "ext-old", url: "http://x", authorizationHeader: "old" }],
        }),
      ).toEqual({ endpoint: ENDPOINT, authorizationHeader: AUTH });
    }),
  );

  it.effect("a bot session opens with its persona and personal session", () =>
    Effect.gen(function* () {
      const bot = makePersonalProviderLaunchHooks({
        turnContext: turnContext({ bot: true }),
        projectionStore: noRecords,
      });
      expect(yield* bot.sessionLaunch(THREAD)).toEqual({
        systemInstructions: "BOT PERSONA",
        personal: {
          personalBot: true,
          personalBotId: "bot-7",
          personalTaskChat: false,
          secretEnvironment: { PB_SECRET_X: "value" },
        },
      });
      const plain = makePersonalProviderLaunchHooks({
        turnContext: turnContext({ bot: false }),
        projectionStore: noRecords,
      });
      expect(yield* plain.sessionLaunch(THREAD)).toEqual({});
    }),
  );

  it.effect("rewrites only the answered message and carries the turn context", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const hooks = makePersonalProviderLaunchHooks({
        turnContext: turnContext({
          bot: true,
          extraContext: "MEMORY",
          onSent: () => Effect.sync(() => sent.push("sent")),
        }),
        projectionStore: noRecords,
      });
      const turn = yield* hooks.prepareTurn(turnInput());
      expect(turn.rewrite({ id: MESSAGE, text: "hello", extra: 1 })).toEqual({
        id: MESSAGE,
        text: "hello (quoted)",
        extra: 1,
      });
      const other = { id: MessageId.make("message-other"), text: "steer" };
      expect(turn.rewrite(other)).toBe(other);
      expect(turn.context).toBe("MEMORY");
      expect(turn.carriesContext).toBe(true);
      yield* turn.onSent(undefined);
      expect(sent).toEqual(["sent"]);
    }),
  );

  it.effect("keeps a slash command quoted in the context from running on Antigravity", () =>
    Effect.gen(function* () {
      const hooks = makePersonalProviderLaunchHooks({
        turnContext: turnContext({ bot: true, extraContext: "Rule: never type /teamwork here" }),
        projectionStore: noRecords,
      });
      // agy runs a known command found anywhere in the prompt.
      const antigravity = yield* hooks.prepareTurn(
        turnInput({
          session: {
            driver: ProviderDriverKind.make("antigravity"),
            createdAt: DateTime.makeUnsafe("2026-12-16T09:00:00.000Z"),
          },
        }),
      );
      expect(antigravity.context).toContain("teamwork");
      expect(antigravity.context).not.toMatch(/(?:^|\s)\/teamwork\b/u);
      const claude = yield* hooks.prepareTurn(turnInput());
      expect(claude.context).toBe("Rule: never type /teamwork here");
    }),
  );

  it.effect("delivery bookkeeping that fails never fails the turn", () =>
    Effect.gen(function* () {
      const hooks = makePersonalProviderLaunchHooks({
        turnContext: turnContext({ bot: true, onSent: () => Effect.die("bookkeeping broke") }),
        projectionStore: noRecords,
      });
      const turn = yield* hooks.prepareTurn(turnInput());
      yield* turn.onSent(undefined);
      expect(turn.carriesContext).toBe(false);
    }),
  );

  it.effect("a fresh task turn carries the chat tail ahead of the turn context", () =>
    Effect.gen(function* () {
      const at = DateTime.makeUnsafe("2026-12-16T10:00:00.000Z");
      const records = {
        getThreadRecords: () =>
          Effect.succeed({
            runs: [],
            messages: [
              {
                id: MessageId.make("message-earlier"),
                role: "user",
                text: `Earlier question ${"x".repeat(500)}`,
                attachments: [],
                streaming: false,
                runId: null,
                createdAt: at,
              },
              {
                id: MESSAGE,
                role: "user",
                text: "Continue the task",
                attachments: [],
                streaming: false,
                runId: null,
                createdAt: at,
              },
            ],
          }),
      } as unknown as Pick<ProjectionStoreV2Shape, "getThreadRecords">;
      const hooks = makePersonalProviderLaunchHooks({
        turnContext: turnContext({ bot: true, extraContext: "MEMORY" }),
        projectionStore: records,
      });
      const context = personalTaskMessageContext({
        taskId: PersonalTaskId.make("task-1"),
        attempt: 2,
        turn: "continuation",
        source: "user",
        title: "Long task",
        delegatorBotId: null,
        fresh: true,
        children: [],
      });
      const turn = yield* hooks.prepareTurn(
        turnInput({
          message: { id: MESSAGE, text: "Continue the task", context },
          freshContext: true,
        }),
      );
      expect(turn.carriesContext).toBe(true);
      expect(turn.context).toContain("Earlier question");
      expect(turn.context.endsWith("\n\nMEMORY")).toBe(true);
      expect(turn.context).not.toContain("Continue the task");

      // Not fresh: no chat tail, only the turn context.
      const resumed = yield* hooks.prepareTurn(
        turnInput({ message: { id: MESSAGE, text: "Continue the task", context } }),
      );
      expect(resumed.context).toBe("MEMORY");
    }),
  );

  it.effect("a chat tail that cannot be read leaves the turn without it", () =>
    Effect.gen(function* () {
      const hooks = makePersonalProviderLaunchHooks({
        turnContext: turnContext({ bot: true }),
        projectionStore: noRecords,
      });
      const context = personalTaskMessageContext({
        taskId: PersonalTaskId.make("task-1"),
        attempt: 2,
        turn: "continuation",
        source: "user",
        title: "Long task",
        delegatorBotId: null,
        fresh: true,
        children: [],
      });
      const turn = yield* hooks.prepareTurn(
        turnInput({ message: { id: MESSAGE, text: "go", context }, freshContext: true }),
      );
      expect(turn.context).toBe("");
      expect(turn.carriesContext).toBe(false);
    }),
  );
});
