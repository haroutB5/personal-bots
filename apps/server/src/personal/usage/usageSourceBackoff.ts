/**
 * personal-bots fork: polls an unreachable usage hub less often.
 *
 * `UsageLimitSources` marks each hub read with `observe`, wraps a refresh in
 * `round`, and runs its timed refresh through `whenDue`. A round that could
 * not reach a hub that was actually asked raises the failure streak; a round
 * that reached every hub clears it. While the streak is up, a timed refresh
 * is skipped until the backed-off interval (doubling, capped) has passed since
 * the last round. Refreshes for a settings change always run.
 *
 * A missing management key is the user's own configuration, costs no request
 * and is never observed, so it cannot push the poll into backoff.
 */
import { probeBackoffInterval } from "@t3tools/provider-core/server/personal/probeBackoff";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

interface BackoffState {
  readonly inRound: boolean;
  readonly unreachable: boolean;
  readonly streak: number;
  readonly lastRoundAt: number | null;
}

export interface UsageSourceBackoff {
  /** Marks one hub read; a failed read inside a round makes that round unreachable. */
  readonly observe: (result: { readonly _tag: string }) => Effect.Effect<void>;
  /** One refresh round: its outcome sets the failure streak. */
  readonly round: <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** A timed refresh, skipped while the backed-off interval has not passed. */
  readonly whenDue: <E, R>(
    interval: Effect.Effect<Duration.Duration>,
    self: Effect.Effect<void, E, R>,
  ) => Effect.Effect<void, E, R>;
  readonly failureStreak: Effect.Effect<number>;
}

export const makeUsageSourceBackoff: Effect.Effect<UsageSourceBackoff> = Effect.gen(function* () {
  const state = yield* Ref.make<BackoffState>({
    inRound: false,
    unreachable: false,
    streak: 0,
    lastRoundAt: null,
  });

  const observe: UsageSourceBackoff["observe"] = (result) =>
    result._tag === "Failure"
      ? Ref.update(state, (current) =>
          current.inRound ? { ...current, unreachable: true } : current,
        )
      : Effect.void;

  const round: UsageSourceBackoff["round"] = (self) =>
    Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis;
      yield* Ref.update(state, (current) => ({
        ...current,
        inRound: true,
        unreachable: false,
        lastRoundAt: startedAt,
      }));
      const out = yield* self;
      yield* Ref.update(state, (current) => ({
        ...current,
        streak: current.unreachable ? current.streak + 1 : 0,
      }));
      return out;
    }).pipe(Effect.ensuring(Ref.update(state, (current) => ({ ...current, inRound: false }))));

  const whenDue: UsageSourceBackoff["whenDue"] = (interval, self) =>
    Effect.gen(function* () {
      const { streak, lastRoundAt } = yield* Ref.get(state);
      if (streak > 0 && lastRoundAt !== null) {
        const base = Duration.toMillis(yield* interval);
        // Timed rounds land one interval apart, so half an interval of slack
        // keeps a due round from slipping to the tick after.
        const due = Duration.toMillis(probeBackoffInterval(base, streak)) - base / 2;
        if ((yield* Clock.currentTimeMillis) - lastRoundAt < due) return;
      }
      yield* self;
    });

  return {
    observe,
    round,
    whenDue,
    failureStreak: Ref.get(state).pipe(Effect.map((current) => current.streak)),
  };
});
