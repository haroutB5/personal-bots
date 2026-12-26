/**
 * The hbots seam into provider session launch and turn start.
 *
 * Upstream's provider services (`ProviderSessionManager`, `ProviderTurnStartService`) read this
 * reference at a few one-line call sites instead of carrying the personal logic inline. Its
 * default does nothing, so a plain T3 chat and every upstream test behave as upstream. The
 * personal implementation is built from `PersonalTurnContext` and provided with it.
 *
 * @module personal/providerHooks/ProviderLaunchHooks
 */
import {
  type MessageId,
  type OrchestrationMessageContext,
  PERSONAL_EXTERNAL_MCP_ROUTE_PREFIX,
  type ProviderDriverKind,
  type ProviderThreadId,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { McpExtraServerConfig } from "@t3tools/provider-core/server/mcpSession";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { McpCapability } from "../../mcp/McpInvocationContext.ts";
import { quoteSlashCommands } from "../../orchestration-v2/ContextHandoffDelivery.ts";
import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import {
  buildChatHandoff,
  HANDOFF_INPUT_MARGIN_CHARS,
  isFreshTaskTurn,
  TASK_FRESH_HANDOFF_CHARS,
} from "../sessionHandoff.ts";
import type { PersonalTurnContextShape } from "../turnContext/PersonalTurnContext.ts";

/** What a thread's MCP session adds to upstream's. */
export interface McpSessionLaunch {
  /** Capabilities granted on top of upstream's. */
  readonly capabilities: ReadonlyArray<McpCapability>;
  /** Whether a live credential's capabilities still match this thread's grant. */
  readonly matches: (capabilities: ReadonlySet<McpCapability>) => boolean;
  /** The session config with this thread's extra MCP servers, replacing any it carried. */
  readonly withExtraServers: <
    C extends {
      readonly endpoint: string;
      readonly authorizationHeader: string;
      readonly extraMcpServers?: ReadonlyArray<McpExtraServerConfig> | undefined;
    },
  >(
    config: C,
  ) => C;
}

/** Fields a session open passes on to the adapter. Absent keys are left out, never undefined. */
export interface SessionLaunch {
  readonly systemInstructions?: string;
  readonly personal?: ProviderAdapter.ProviderAdapterPersonalSession;
}

export interface PrepareTurnInput {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  /** The user message the run answers. */
  readonly message: {
    readonly id: MessageId;
    readonly text: string;
    readonly context?: OrchestrationMessageContext | null | undefined;
  };
  readonly freshContext: boolean;
  /** The provider thread this turn goes to is a replacement: it holds nothing sent before. */
  readonly lostNativeThread?: boolean;
  /**
   * The provider's own conversation this turn is meant for ({@link nativeThreadKey}),
   * as recorded before it is loaded. Absent for a new one.
   */
  readonly nativeThread?: string | undefined;
  /** False for a prompt that carries none of the context built here (a native command, a wake). */
  readonly sendsContext?: boolean;
  /**
   * The open session this turn is sent on, not the record from before it: what
   * the turn gives a session (the saved rules) is remembered under this one.
   */
  readonly session: {
    readonly driver: ProviderDriverKind;
    readonly providerInstanceId?: ProviderInstanceId | null | undefined;
    readonly createdAt: DateTime.Utc;
  };
  /** The provider's turn input limit, so a carried chat tail leaves room for the turn. */
  readonly maxInputChars: number;
  /** The driver this turn runs on, so personal instructions can use its own wording. */
  readonly driver?: ProviderDriverKind | undefined;
}

/**
 * The provider's own conversation behind a provider thread: it keeps what
 * earlier turns put in it, across the processes that serve it.
 */
export const nativeThreadKey = (thread: {
  readonly id: ProviderThreadId;
  readonly nativeThreadRef: { readonly nativeId?: string | null | undefined } | null;
}): string | undefined => {
  const nativeId = thread.nativeThreadRef?.nativeId;
  return nativeId === null || nativeId === undefined ? undefined : `${thread.id}:${nativeId}`;
};

export interface PreparedTurnLaunch {
  /** The prompt message with its text rewritten, when it is the message the run answers. */
  readonly rewrite: <M extends { readonly id: MessageId; readonly text: string }>(message: M) => M;
  /** Context that goes with the prompt; "" when there is none. */
  readonly context: string;
  /** True when the prompt carries hook context, so it needs the delivery wrapper. */
  readonly carriesContext: boolean;
  /**
   * Bookkeeping once the provider took the full prompt, with the conversation it
   * went into ({@link nativeThreadKey}). Never fails.
   */
  readonly onSent: (nativeThread: string | undefined) => Effect.Effect<void>;
  /** The provider dropped that prompt after all. Never fails. */
  readonly onDropped: Effect.Effect<void>;
}

export interface ProviderLaunchHooksShape {
  readonly mcpSession: (threadId: ThreadId) => Effect.Effect<McpSessionLaunch>;
  readonly sessionLaunch: (threadId: ThreadId) => Effect.Effect<SessionLaunch>;
  readonly prepareTurn: (input: PrepareTurnInput) => Effect.Effect<PreparedTurnLaunch>;
}

const noMcpSessionLaunch: McpSessionLaunch = {
  capabilities: [],
  matches: () => true,
  withExtraServers: (config) => config,
};

const noPreparedTurn: PreparedTurnLaunch = {
  rewrite: (message) => message,
  context: "",
  carriesContext: false,
  onSent: () => Effect.void,
  onDropped: Effect.void,
};

export const noProviderLaunchHooks: ProviderLaunchHooksShape = {
  mcpSession: () => Effect.succeed(noMcpSessionLaunch),
  sessionLaunch: () => Effect.succeed({}),
  prepareTurn: () => Effect.succeed(noPreparedTurn),
};

export class ProviderLaunchHooks extends Context.Reference<ProviderLaunchHooksShape>(
  "t3/personal/providerHooks/ProviderLaunchHooks",
  { defaultValue: () => noProviderLaunchHooks },
) {}

const withoutExtraServers = <C extends { readonly extraMcpServers?: unknown }>(config: C): C => {
  const { extraMcpServers: _previous, ...base } = config;
  return base as C;
};

/** The personal hooks, over the turn context and the projection store. */
export const makePersonalProviderLaunchHooks = (deps: {
  readonly turnContext: PersonalTurnContextShape;
  readonly projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords">;
}): ProviderLaunchHooksShape => {
  const { turnContext } = deps;

  const mcpSession: ProviderLaunchHooksShape["mcpSession"] = (threadId) =>
    Effect.gen(function* () {
      // Personal-bot threads alone reach the bots and personal toolkits (delegation, memory, secrets).
      const personalBot = yield* turnContext.isPersonalBotThread(threadId);
      const externalServers =
        personalBot && turnContext.externalMcpServersForThread !== undefined
          ? yield* turnContext.externalMcpServersForThread(threadId)
          : [];
      const extraServers = (
        endpoint: string,
        authorizationHeader: string,
      ): ReadonlyArray<McpExtraServerConfig> => {
        if (externalServers.length === 0) return [];
        const origin = new URL(endpoint).origin;
        return externalServers.map((server) => ({
          name: `ext-${server.slug}`,
          url: `${origin}${PERSONAL_EXTERNAL_MCP_ROUTE_PREFIX}/${encodeURIComponent(server.serverId)}/mcp`,
          authorizationHeader,
        }));
      };
      return {
        capabilities: personalBot ? ["bots", "personal"] : [],
        matches: (capabilities) => capabilities.has("bots") === personalBot,
        withExtraServers: (config) => {
          const extra = extraServers(config.endpoint, config.authorizationHeader);
          const base = withoutExtraServers(config);
          return extra.length > 0 ? { ...base, extraMcpServers: extra } : base;
        },
      } satisfies McpSessionLaunch;
    });

  const sessionLaunch: ProviderLaunchHooksShape["sessionLaunch"] = (threadId) =>
    Effect.gen(function* () {
      const systemInstructions = Option.getOrUndefined(
        yield* turnContext.sessionInstructions(threadId),
      );
      const session = yield* turnContext.sessionPersonal(threadId);
      return {
        ...(systemInstructions === undefined ? {} : { systemInstructions }),
        ...(session.personalBot
          ? {
              personal: {
                personalBot: true,
                ...(session.personalBotId === undefined
                  ? {}
                  : { personalBotId: session.personalBotId }),
                personalTaskChat: session.personalTaskChat,
                ...(session.secretEnvironment === undefined
                  ? {}
                  : { secretEnvironment: session.secretEnvironment }),
              },
            }
          : {}),
      } satisfies SessionLaunch;
    });

  /**
   * A task reopen starts a fresh session whose turn text carries the work record. The chat tail
   * goes in front of it, sized to the room the turn input leaves, so the bot still knows what was
   * just discussed.
   */
  const taskChatHandoff = (
    input: PrepareTurnInput,
    turn: { readonly text: string; readonly extraContext: string | undefined },
  ) =>
    Effect.gen(function* () {
      const { messages, runs } = yield* deps.projectionStore.getThreadRecords(input.threadId, [
        "messages",
        "runs",
      ]);
      const rolledBack = new Set(
        runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
      );
      const history = messages
        .filter(
          (candidate) =>
            !candidate.streaming && (candidate.runId === null || !rolledBack.has(candidate.runId)),
        )
        .map((candidate) => ({
          id: candidate.id,
          role: candidate.role,
          text: candidate.text,
          attachments: candidate.attachments,
        }));
      const maxChars = Math.min(
        TASK_FRESH_HANDOFF_CHARS,
        input.maxInputChars -
          turn.text.length -
          (turn.extraContext?.length ?? 0) -
          HANDOFF_INPUT_MARGIN_CHARS,
      );
      return buildChatHandoff({
        messages: history,
        currentMessageId: input.message.id,
        maxChars,
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("provider turn start could not carry the task chat over", {
              threadId: input.threadId,
              runId: input.runId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(undefined)),
      ),
    );

  const prepareTurn: ProviderLaunchHooksShape["prepareTurn"] = (input) =>
    Effect.gen(function* () {
      const turn = yield* turnContext.prepareTurn({
        threadId: input.threadId,
        messageId: input.message.id,
        text: input.message.text,
        context: input.message.context,
        ...(input.driver === undefined ? {} : { driver: input.driver }),
        freshSession: input.freshContext || input.lostNativeThread === true,
        ...(input.sendsContext === false ? { sendsContext: false } : {}),
        activeSession: {
          ...(input.nativeThread === undefined ? {} : { nativeThread: input.nativeThread }),
          provider: input.session.driver,
          providerInstanceId: input.session.providerInstanceId,
          createdAt: input.session.createdAt,
        },
      });
      const handoff =
        input.freshContext && isFreshTaskTurn(input.message.context)
          ? yield* taskChatHandoff(input, turn)
          : undefined;
      const bookkeeping = (effect: Effect.Effect<void>) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("personal turn delivery bookkeeping failed", {
              threadId: input.threadId,
              runId: input.runId,
              cause,
            }),
          ),
        );
      const extraContext = turn.extraContext ?? "";
      const context = [handoff ?? "", extraContext].filter((part) => part !== "").join("\n\n");
      return {
        // The personal layer may rewrite the prompt text of the message this run answers.
        rewrite: (message) =>
          message.id === input.message.id
            ? ({ ...message, text: turn.text } as typeof message)
            : message,
        // agy runs a known command found anywhere in the prompt, saved memory included.
        context: input.session.driver === "antigravity" ? quoteSlashCommands(context) : context,
        // Personal turn context (memory, call summaries, the task chat tail) is part of the
        // prompt, so it needs the same wrapper as a handoff.
        carriesContext: handoff !== undefined || extraContext.length > 0,
        onSent: (nativeThread) => bookkeeping(turn.onSent("full", nativeThread)),
        onDropped: bookkeeping(turn.onDropped),
      } satisfies PreparedTurnLaunch;
    });

  return { mcpSession, sessionLaunch, prepareTurn };
};
