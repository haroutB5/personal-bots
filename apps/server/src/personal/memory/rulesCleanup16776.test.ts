import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  MATCHDAY_RULES_TO_SHARE,
  RULES_CLEANUP_16776_META_KEY,
  RULES_CLEANUP_16776_REASON,
  RULES_TO_ARCHIVE,
  runRulesCleanup16776,
} from "./rulesCleanup16776.ts";

const at = "2026-11-01T09:00:00.000Z";

const insert = (input: {
  readonly id: string;
  readonly scope?: "shared" | "team" | "bot";
  readonly scopeId?: string | null;
  readonly kind?: string;
  readonly apps?: string | null;
  readonly deletedAt?: string | null;
  readonly supersededAt?: string | null;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO personal_memory (
        memory_id, scope, scope_id, kind, content, source, sensitivity,
        created_at, updated_at, deleted_at, version, apps_json, superseded_at, superseded_reason
      ) VALUES (
        ${input.id}, ${input.scope ?? "shared"}, ${input.scopeId ?? null},
        ${input.kind ?? "preference"}, ${`Rule ${input.id}`}, 'user', 'normal', ${at}, ${at},
        ${input.deletedAt ?? null}, 1, ${input.apps ?? null}, ${input.supersededAt ?? null},
        ${input.supersededAt == null ? null : "Forgotten at the user's request."}
      )
    `;
  });

const rows = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{
      readonly id: string;
      readonly scope: string;
      readonly scopeId: string | null;
      readonly content: string;
      readonly apps: string | null;
      readonly createdAt: string;
      readonly deletedAt: string | null;
      readonly supersededAt: string | null;
      readonly reason: string | null;
      readonly version: number;
    }>`
      SELECT memory_id AS "id", scope, scope_id AS "scopeId", content, apps_json AS "apps",
        created_at AS "createdAt", deleted_at AS "deletedAt", superseded_at AS "supersededAt",
        superseded_reason AS "reason", version
      FROM personal_memory ORDER BY memory_id
    `;
  });

describe("rules cleanup 1.67.76 (one-off at start)", () => {
  it.effect("archives the 9 and shares the Matchday 6 once, skipping what moved on", () =>
    Effect.gen(function* () {
      // Archive list: 6 live, one forgotten already, one deleted, one missing.
      for (const id of RULES_TO_ARCHIVE.slice(0, 6)) yield* insert({ id });
      yield* insert({ id: RULES_TO_ARCHIVE[6]!, supersededAt: at });
      yield* insert({ id: RULES_TO_ARCHIVE[7]!, deletedAt: at });
      // Matchday list: 4 on the dev team (one spelt "Dev"), one already shared, one missing.
      const matchday = '["matchday"]';
      for (const id of MATCHDAY_RULES_TO_SHARE.slice(0, 3)) {
        yield* insert({ id, scope: "team", scopeId: "dev", apps: matchday });
      }
      yield* insert({
        id: MATCHDAY_RULES_TO_SHARE[3]!,
        scope: "team",
        scopeId: "Dev",
        apps: matchday,
      });
      yield* insert({ id: MATCHDAY_RULES_TO_SHARE[4]!, apps: matchday });
      // Not on either list: never touched.
      yield* insert({ id: "unrelated-rule", scope: "team", scopeId: "dev", apps: matchday });
      const before = yield* rows();

      const first = yield* runRulesCleanup16776();
      expect(first.ran).toBe(true);
      expect(first.archived).toEqual(RULES_TO_ARCHIVE.slice(0, 6).toSorted());
      expect(first.shared).toEqual(MATCHDAY_RULES_TO_SHARE.slice(0, 4).toSorted());
      expect(first.skipped).toEqual(
        [...RULES_TO_ARCHIVE.slice(6), ...MATCHDAY_RULES_TO_SHARE.slice(4)].toSorted(),
      );

      const after = yield* rows();
      const byId = new Map(after.map((row) => [row.id, row]));
      const old = new Map(before.map((row) => [row.id, row]));
      for (const id of first.archived) {
        // As forget_memory archives: listed under Archived, restorable (deleted_at stays NULL).
        expect(byId.get(id)).toMatchObject({
          deletedAt: null,
          reason: RULES_CLEANUP_16776_REASON,
          content: `Rule ${id}`,
          version: 2,
        });
        expect(byId.get(id)?.supersededAt).not.toBeNull();
      }
      for (const id of first.shared) {
        expect(byId.get(id)).toMatchObject({
          scope: "shared",
          scopeId: null,
          content: old.get(id)?.content,
          apps: '["matchday"]',
          createdAt: at,
          supersededAt: null,
          deletedAt: null,
          version: 2,
        });
      }
      for (const id of [...first.skipped, "unrelated-rule"]) {
        expect(byId.get(id)).toEqual(old.get(id));
      }
      const sql = yield* SqlClient.SqlClient;
      const marker = yield* sql<{ readonly value: string }>`
        SELECT value FROM personal_meta WHERE key = ${RULES_CLEANUP_16776_META_KEY}
      `;
      expect(JSON.parse(marker[0]!.value)).toMatchObject({ archived: first.archived });

      // The next start finds the marker and changes nothing, even a rule restored since.
      yield* sql`
        UPDATE personal_memory SET superseded_at = NULL, superseded_reason = NULL
        WHERE memory_id = ${RULES_TO_ARCHIVE[0]!}
      `;
      const restored = yield* rows();
      const second = yield* runRulesCleanup16776();
      expect(second).toEqual({ ran: false, archived: [], shared: [], skipped: [] });
      expect(yield* rows()).toEqual(restored);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("on a data root without any of the rules, it only writes its marker", () =>
    Effect.gen(function* () {
      const result = yield* runRulesCleanup16776();
      expect(result.archived).toEqual([]);
      expect(result.shared).toEqual([]);
      expect(result.skipped).toHaveLength(15);
      expect((yield* runRulesCleanup16776()).ran).toBe(false);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
