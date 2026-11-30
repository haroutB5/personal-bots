/**
 * One-off rules cleanup the owner approved for 1.67.76 (Harout, 30 Nov: "Remove the 9 and move
 * the Matchday rules", then "Ok" to the one-time step).
 *
 * - Archives 9 rules the way forget_memory does (superseded with a reason, deleted_at untouched),
 *   so they are listed under Archived and Restore brings them back.
 * - Moves 6 Matchday rules from the team "dev" to shared. Content, apps and created_at stay.
 *
 * A rule already archived, deleted, moved or missing is skipped. It runs in one transaction, and
 * the `personal_meta` marker is written in the same transaction, so it runs once per data root.
 */
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const RULES_CLEANUP_16776_META_KEY = "rules-cleanup-1.67.76";

export const RULES_CLEANUP_16776_REASON =
  "Archived in the 1.67.76 rules cleanup, at the user's request.";

export const RULES_TO_ARCHIVE: ReadonlyArray<string> = [
  "4b8f1d28-0978-4aa1-ade9-cc71d18436e1",
  "58cb840f-5882-44c8-98f8-40f5517a9a02",
  "5bcdf700-8438-45f3-924f-cdbd38e791c9",
  "ce725c9e-eb22-42c6-8c45-79cfbdc6d4e4",
  "1e9d983c-b62e-4f73-be7f-767eaff48132",
  "e9b07387-9589-4b76-b1b1-71e99dee2efe",
  "2858f7b1-0114-4d2b-bb53-c529d950163e",
  "6ffd6e68-fc58-447c-a364-667ade571e41",
  "d7fa931b-b19f-4b9a-9dd0-85502adff221",
];

export const MATCHDAY_RULES_TO_SHARE: ReadonlyArray<string> = [
  "03c8e87c-4869-47ae-b95b-9a9aea79ef00",
  "25eb2b6e-737a-4a7e-a585-636b61b4a28e",
  "f62c833e-9e98-481c-8bd5-3c5207674739",
  "897ebfcd-3913-4421-903e-ad37df3cdae7",
  "9b111484-e2fa-4ca1-9aa1-5303a9551ba4",
  "c3f8ee28-7810-4476-9391-7ee39eeb5dec",
];

export interface RulesCleanup16776Result {
  /** False when the marker was already there: nothing was read or changed. */
  readonly ran: boolean;
  readonly archived: ReadonlyArray<string>;
  readonly shared: ReadonlyArray<string>;
  /** Ids left as they were: missing, already archived or deleted, or no longer a dev team rule. */
  readonly skipped: ReadonlyArray<string>;
}

export const runRulesCleanup16776 = Effect.fn("runRulesCleanup16776")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const marker = yield* sql<{ readonly value: string }>`
        SELECT value FROM personal_meta WHERE key = ${RULES_CLEANUP_16776_META_KEY}
      `;
      if (marker.length > 0) {
        return { ran: false, archived: [], shared: [], skipped: [] } as RulesCleanup16776Result;
      }
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const archived = yield* sql<{ readonly id: string }>`
        UPDATE personal_memory
        SET superseded_at = ${nowIso}, superseded_by = NULL,
            superseded_reason = ${RULES_CLEANUP_16776_REASON}, version = version + 1
        WHERE ${sql.in("memory_id", RULES_TO_ARCHIVE)} AND kind = 'preference'
          AND deleted_at IS NULL AND superseded_at IS NULL
        RETURNING memory_id AS "id"
      `;
      const shared = yield* sql<{ readonly id: string }>`
        UPDATE personal_memory
        SET scope = 'shared', scope_id = NULL, updated_at = ${nowIso}, version = version + 1
        WHERE ${sql.in("memory_id", MATCHDAY_RULES_TO_SHARE)} AND kind = 'preference'
          AND scope = 'team' AND lower(scope_id) = 'dev'
          AND deleted_at IS NULL AND superseded_at IS NULL
        RETURNING memory_id AS "id"
      `;
      const changed = new Set([...archived, ...shared].map((row) => row.id));
      const result: RulesCleanup16776Result = {
        ran: true,
        archived: archived.map((row) => row.id).toSorted(),
        shared: shared.map((row) => row.id).toSorted(),
        skipped: [...RULES_TO_ARCHIVE, ...MATCHDAY_RULES_TO_SHARE]
          .filter((id) => !changed.has(id))
          .toSorted(),
      };
      yield* sql`
        INSERT INTO personal_meta (key, value)
        VALUES (${RULES_CLEANUP_16776_META_KEY}, ${JSON.stringify({ at: nowIso, ...result })})
      `;
      return result;
    }),
  );
});

/** For the startup fork: logs what changed, and anything unexpected instead of failing. */
export const runRulesCleanup16776Safely = runRulesCleanup16776().pipe(
  Effect.tap((result) =>
    result.ran ? Effect.logInfo("personal rules cleanup 1.67.76: done", result) : Effect.void,
  ),
  Effect.catchCause((cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.logWarning("personal rules cleanup 1.67.76 failed, retrying on next start", {
          cause: Cause.pretty(cause),
        }),
  ),
  Effect.asVoid,
);
