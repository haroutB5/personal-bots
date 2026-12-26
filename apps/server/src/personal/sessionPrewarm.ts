import { botEffectiveModelSelection, type ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { PersonalEngine } from "./engine/PersonalEngine.ts";
import { PersonalProviders, type PersonalPrewarmOutcome } from "./engine/PersonalProviders.ts";
import { sendModelSelection } from "./botModelSelection.ts";
import { PersonalGroupService } from "./groups/PersonalGroupService.ts";
import { PersonalBotRepository } from "./PersonalBotRepository.ts";
import { serverPerfOptimizationOn } from "./perfFlags.ts";

/** A chat reopened within this window is not prewarmed again. */
export const SESSION_PREWARM_DEBOUNCE_MS = 60_000;

/**
 * Prewarmed sessions nobody has sent to yet, at most. Each is a Claude Code
 * process (about 240 MB) that lives until the reaper stops it, so paging
 * through old chats must not start one per chat.
 */
export const SESSION_PREWARM_MAX_UNUSED = 3;

export type PersonalSessionPrewarmOutcome =
  | PersonalPrewarmOutcome
  | "disabled"
  | "debounced"
  | "not-a-bot-chat"
  | "group-member"
  | "too-many-unused"
  | "provider-switch";

export { sendModelSelection };

/** What the prewarmers of one server share: the debounce and the cap. */
export const makeSessionPrewarmState = () => ({
  lastAttemptMs: new Map<ThreadId, number>(),
  /** Chats a session was started for, with when; null while it is starting. */
  unused: new Map<ThreadId, string | null>(),
  gate: Semaphore.makeUnsafe(1),
});

export type SessionPrewarmState = ReturnType<typeof makeSessionPrewarmState>;

/**
 * Opening a personal bot chat starts its Claude session in the background, so
 * the first message after a pause does not wait 1.5-2.6 s for it. The session is
 * warmed on the model the next turn will run on (the bot's scheduled, peak or
 * fallback model while one is active), so that send reuses it instead of
 * restarting the CLI on the switched model. No prompt is sent and no turn
 * starts; the session reaper stops it after the usual idle window. Kill switch:
 * PB_PERF_OFF=session-prewarm.
 */
export const makePersonalSessionPrewarmer = (options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly debounceMs?: number;
  readonly maxUnused?: number;
  readonly state?: SessionPrewarmState;
}) =>
  Effect.gen(function* () {
    const providers = yield* PersonalProviders;
    const bots = yield* PersonalBotRepository;
    const groups = yield* PersonalGroupService;
    const engine = yield* PersonalEngine;
    const debounceMs = options?.debounceMs ?? SESSION_PREWARM_DEBOUNCE_MS;
    const maxUnused = options?.maxUnused ?? SESSION_PREWARM_MAX_UNUSED;
    const { lastAttemptMs, unused, gate } = options?.state ?? makeSessionPrewarmState();

    /** Forgets prewarms that were used (a turn since) or whose process is gone. */
    const countUnused = Effect.gen(function* () {
      const live = new Set((yield* providers.listSessions()).map((session) => session.threadId));
      for (const [threadId, at] of unused) {
        if (at === null) continue;
        const thread = live.has(threadId) ? yield* engine.getThread(threadId) : Option.none();
        const stillUnused =
          Option.isSome(thread) &&
          (thread.value.latestTurn === null || thread.value.latestTurn.requestedAt < at);
        if (!stillUnused) unused.delete(threadId);
      }
      return unused.size;
    });

    /** Takes one of the unused places before the start, so chats opened together cannot overshoot. */
    const claim = (threadId: ThreadId) =>
      gate.withPermits(1)(
        Effect.gen(function* () {
          const count = yield* countUnused;
          if (unused.has(threadId)) return true;
          if (count >= maxUnused) return false;
          unused.set(threadId, null);
          return true;
        }),
      );

    const decide = (threadId: ThreadId) =>
      Effect.gen(function* () {
        const link = yield* bots.getThreadLink({ threadId });
        if (Option.isNone(link)) return "not-a-bot-chat" as const;
        if (link.value.archivedAt !== null) return "archived" as const;
        if (Option.isSome(yield* groups.groupNameForMemberThread(threadId))) {
          return "group-member" as const;
        }
        const bot = yield* bots.getBotById({ botId: link.value.botId });
        if (Option.isNone(bot)) return "not-a-bot-chat" as const;
        const thread = yield* engine.getThread(threadId);
        if (Option.isNone(thread)) return "missing" as const;
        // The model the next turn will actually run on: a bot on its model
        // schedule, the DeepSeek peak switch or a usage-limit fallback warms
        // that model, not its saved one, or the first send restarts the session
        // on the switched model (1.66.49 finding 1). It moves to another
        // provider: the chat's next send starts a fresh session there. Warming
        // the old provider's would be wasted.
        const activeSelection = botEffectiveModelSelection(bot.value);
        if (activeSelection.instanceId !== thread.value.modelSelection.instanceId) {
          return "provider-switch" as const;
        }
        const startedAt = DateTime.formatIso(yield* DateTime.now);
        if (!(yield* claim(threadId))) return "too-many-unused" as const;
        return yield* providers.prewarm({ threadId, modelSelection: activeSelection }).pipe(
          Effect.tap((outcome) =>
            Effect.sync(() => {
              if (outcome === "started") unused.set(threadId, startedAt);
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (unused.get(threadId) === null) unused.delete(threadId);
            }),
          ),
        );
      });

    const prewarm = (threadId: ThreadId): Effect.Effect<PersonalSessionPrewarmOutcome> =>
      Effect.gen(function* () {
        if (!serverPerfOptimizationOn("session-prewarm", options?.env)) return "disabled" as const;
        const now = yield* Clock.currentTimeMillis;
        const last = lastAttemptMs.get(threadId);
        if (last !== undefined && now - last < debounceMs) return "debounced" as const;
        lastAttemptMs.set(threadId, now);
        return yield* decide(threadId).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("personal session prewarm failed", {
                  threadId,
                  cause: Cause.pretty(cause),
                }).pipe(Effect.as("failed" as const)),
          ),
        );
      });

    return { prewarm };
  });

export type PersonalSessionPrewarmer = Effect.Success<
  ReturnType<typeof makePersonalSessionPrewarmer>
>;
