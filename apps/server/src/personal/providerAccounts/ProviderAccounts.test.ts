import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  PersonalBotsError,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { runMigrations } from "../../persistence/Migrations.ts";

import { resolveAntigravityInstanceDirectories } from "../../provider/antigravityAuthSupport.ts";
import { isAddedProviderAccountId } from "@t3tools/contracts";
import {
  makeProviderAccounts,
  providerAccountInstanceId,
  providerAccountNameTaken,
  providerAccountSlug,
  providerAccountUsers,
  removeAntigravityAccountFiles,
  removeBlockedMessage,
  storedProviderAccountUsers,
} from "./ProviderAccounts.ts";

const antigravity = ProviderDriverKind.make("antigravity");
const FIRST = ProviderInstanceId.make("antigravity");
const WORK = ProviderInstanceId.make("antigravity-gemini-work-ab12");

const account = (displayName?: string): ProviderInstanceConfig => ({
  driver: antigravity,
  ...(displayName === undefined ? {} : { displayName }),
  enabled: true,
  config: { authMethod: "oauth-personal" },
});

const settingsWith = (
  providerInstances: ServerSettings["providerInstances"],
  extra: Partial<ServerSettings> = {},
): ServerSettings => ({ ...DEFAULT_SERVER_SETTINGS, providerInstances, ...extra });

type Bot = Parameters<typeof providerAccountUsers>[1][number];
const bot = (
  name: string,
  refs: Partial<Record<"own" | "fallback" | "schedule" | "active", string>>,
) =>
  ({
    name,
    modelSelection: { instanceId: refs.own ?? "codex", model: "m" },
    fallback:
      refs.fallback === undefined
        ? null
        : { enabled: false, modelSelection: { instanceId: refs.fallback, model: "m" } },
    schedule:
      refs.schedule === undefined
        ? null
        : { modelSelection: { instanceId: refs.schedule, model: "m" } },
    fallbackActive:
      refs.active === undefined
        ? null
        : { modelSelection: { instanceId: refs.active, model: "m" } },
  }) as unknown as Bot;

function harness(
  initial: ServerSettings,
  bots: ReadonlyArray<Bot> = [],
  options: {
    readonly stored?: ReadonlyArray<string>;
    readonly closes?: boolean;
    /** A stale full settings write brings the id back while it stops. */
    readonly comesBack?: boolean;
    readonly suffixes?: ReadonlyArray<string>;
  } = {},
) {
  let settings = initial;
  const mutations: ProviderInstanceMutation[] = [];
  const removedFiles: string[] = [];
  const closed: string[] = [];
  const suffixes = [...(options.suffixes ?? ["ab12", "cd34", "ef56"])];
  const accounts = makeProviderAccounts({
    getSettings: Effect.sync(() => settings),
    mutate: (mutation) =>
      Effect.sync(() => {
        mutations.push(mutation);
        const next = { ...settings.providerInstances };
        if (mutation.operation === "remove") delete next[mutation.instanceId];
        else next[mutation.instanceId] = mutation.instance;
        settings = { ...settings, providerInstances: next };
      }),
    listBots: Effect.succeed(bots),
    storedUsers: () => Effect.succeed(options.stored ?? []),
    randomSuffix: Effect.sync(() => suffixes.shift() ?? "zz99"),
    awaitInstanceClosed: (instanceId) =>
      Effect.sync(() => {
        closed.push(instanceId);
        if (options.comesBack === true) {
          settings = {
            ...settings,
            providerInstances: { ...settings.providerInstances, [instanceId]: account("Back") },
          };
        }
        return options.closes ?? true;
      }),
    removeAccountFiles: (instanceId) => Effect.sync(() => void removedFiles.push(instanceId)),
  });
  return { accounts, mutations, removedFiles, closed, settings: () => settings };
}

const failureMessage = <A>(effect: Effect.Effect<A, PersonalBotsError>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.message),
  );

describe("provider account ids and names", () => {
  it("makes a safe, unique-looking id from the typed name", () => {
    expect(providerAccountSlug("Gemini – work")).toBe("gemini-work");
    expect(providerAccountSlug("  ***  ")).toBe("");
    expect(providerAccountSlug("A".repeat(60))).toHaveLength(24);
    expect(providerAccountInstanceId("antigravity", "Gemini – work", "AB12")).toBe(
      "antigravity-gemini-work-ab12",
    );
    expect(providerAccountInstanceId("antigravity", "日本", "x9")).toBe("antigravity-x9");
    const long = providerAccountInstanceId("antigravity", "word ".repeat(30), "abcd");
    expect(long.length).toBeLessThanOrEqual(64);
    expect(long).toMatch(/^[a-zA-Z][a-zA-Z0-9_-]*$/);
  });

  it("treats the first account's default name as taken", () => {
    const settings = settingsWith({});
    expect(providerAccountNameTaken(settings, "antigravity", " antigravity ", null)).toBe(true);
    expect(providerAccountNameTaken(settings, "antigravity", "Gemini work", null)).toBe(false);
    const two = settingsWith({ [WORK]: account("Gemini  Work") });
    expect(providerAccountNameTaken(two, "antigravity", "gemini work", null)).toBe(true);
    expect(providerAccountNameTaken(two, "antigravity", "gemini work", WORK)).toBe(false);
  });

  it("finds every bot and setting that names the account", () => {
    const bots = [
      bot("Neon", { own: "antigravity" }),
      bot("BabyNeon", { own: WORK }),
      bot("Mox", { fallback: WORK }),
      bot("Pip", { schedule: WORK }),
      bot("Zed", { active: WORK }),
      bot("Free", {}),
    ];
    expect(providerAccountUsers(WORK, bots, settingsWith({}))).toEqual([
      "BabyNeon",
      "Mox",
      "Pip",
      "Zed",
    ]);
    const withSetting = settingsWith({}, {
      textGenerationModelSelection: { instanceId: WORK, model: "m" },
    } as never);
    expect(providerAccountUsers(WORK, [], withSetting)).toEqual(["a server setting"]);
    expect(providerAccountUsers(WORK, [], settingsWith({}))).toEqual([]);
    expect(removeBlockedMessage("Gemini work", ["BabyNeon", "Mox"])).toBe(
      "BabyNeon and Mox use Gemini work. Move them to another account first, then remove it.",
    );
  });
});

describe("makeProviderAccounts", () => {
  it.effect("adds a named account on the managed runtime with a Google sign-in", () =>
    Effect.gen(function* () {
      const h = harness(settingsWith({ [FIRST]: account() }));
      const result = yield* h.accounts.add({
        driver: "antigravity",
        displayName: " Gemini – work ",
      });
      expect(result.instanceId).toBe(WORK);
      expect(h.mutations).toEqual([
        {
          operation: "create",
          instanceId: WORK,
          instance: {
            driver: antigravity,
            displayName: "Gemini – work",
            enabled: true,
            config: { authMethod: "oauth-personal" },
          },
        },
      ]);
      // The first account is untouched.
      expect(h.settings().providerInstances[FIRST]).toEqual(account());
    }),
  );

  it.effect("skips a taken id and refuses a taken name", () =>
    Effect.gen(function* () {
      const h = harness(settingsWith({ [WORK]: account("Old") }));
      const result = yield* h.accounts.add({ driver: "antigravity", displayName: "Gemini work" });
      expect(result.instanceId).toBe("antigravity-gemini-work-cd34");
      expect(
        yield* failureMessage(h.accounts.add({ driver: "antigravity", displayName: "old" })),
      ).toBe("Another account is already called old. Pick another name.");
    }),
  );

  it.effect("never makes an id the phone could not remove again", () =>
    Effect.gen(function* () {
      // A five-character suffix ("xch10", seen on the emulator) is skipped for the next one.
      const h = harness(settingsWith({}), [], { suffixes: ["xch10", "ab12"] });
      const result = yield* h.accounts.add({ driver: "antigravity", displayName: "Gemini test" });
      expect(result.instanceId).toBe("antigravity-gemini-test-ab12");
    }),
  );

  it.effect("renames only an existing account, keeping its config", () =>
    Effect.gen(function* () {
      const h = harness(settingsWith({ [WORK]: account("Gemini work") }));
      yield* h.accounts.rename({ instanceId: WORK, displayName: "BabyNeon's account" });
      expect(h.settings().providerInstances[WORK]).toEqual(account("BabyNeon's account"));
      expect(
        yield* failureMessage(
          h.accounts.rename({ instanceId: ProviderInstanceId.make("nope"), displayName: "X" }),
        ),
      ).toBe("This account is not set up any more.");
      expect(
        yield* failureMessage(h.accounts.rename({ instanceId: WORK, displayName: "Antigravity" })),
      ).toBe("Another account is already called Antigravity. Pick another name.");
    }),
  );

  it.effect("never removes the first account", () =>
    Effect.gen(function* () {
      const h = harness(settingsWith({ [FIRST]: account() }));
      expect(yield* failureMessage(h.accounts.remove({ instanceId: FIRST }))).toBe(
        "The first account can't be removed. Sign out of it instead.",
      );
      expect(h.mutations).toEqual([]);
      expect(h.removedFiles).toEqual([]);
    }),
  );

  it.effect("blocks remove while a bot uses the account, then removes it", () =>
    Effect.gen(function* () {
      const initial = settingsWith({ [FIRST]: account(), [WORK]: account("Gemini work") });
      const blocked = harness(initial, [bot("BabyNeon", { own: WORK })]);
      expect(yield* failureMessage(blocked.accounts.remove({ instanceId: WORK }))).toBe(
        "BabyNeon uses Gemini work. Move it to another account first, then remove it.",
      );
      expect(blocked.mutations).toEqual([]);
      expect(blocked.removedFiles).toEqual([]);

      const free = harness(initial, [bot("Neon", { own: FIRST })]);
      yield* free.accounts.remove({ instanceId: WORK });
      expect(free.mutations).toEqual([{ operation: "remove", instanceId: WORK }]);
      expect(free.closed).toEqual([WORK]);
      expect(free.removedFiles).toEqual([WORK]);
      expect(free.settings().providerInstances[FIRST]).toEqual(account());
    }),
  );

  it.effect("blocks remove on stored users, and keeps files when the instance won't stop", () =>
    Effect.gen(function* () {
      const initial = settingsWith({ [FIRST]: account(), [WORK]: account("Gemini work") });
      const stored = harness(initial, [], { stored: ["the scheduled task Nightly"] });
      expect(yield* failureMessage(stored.accounts.remove({ instanceId: WORK }))).toBe(
        "the scheduled task Nightly uses Gemini work. Move it to another account first, then remove it.",
      );
      expect(stored.mutations).toEqual([]);

      const stuck = harness(initial, [], { closes: false });
      yield* stuck.accounts.remove({ instanceId: WORK });
      expect(stuck.mutations).toEqual([{ operation: "remove", instanceId: WORK }]);
      expect(stuck.removedFiles).toEqual([]);
    }),
  );

  it.effect("keeps the folders when the account comes back while it stops", () =>
    Effect.gen(function* () {
      const initial = settingsWith({ [FIRST]: account(), [WORK]: account("Gemini work") });
      const h = harness(initial, [], { comesBack: true });
      yield* h.accounts.remove({ instanceId: WORK });
      expect(h.mutations).toEqual([{ operation: "remove", instanceId: WORK }]);
      expect(h.removedFiles).toEqual([]);
    }),
  );

  it.effect("never removes an Antigravity instance made on the computer", () =>
    Effect.gen(function* () {
      const desktop = ProviderInstanceId.make("antigravity-desktop");
      const h = harness(settingsWith({ [FIRST]: account(), [desktop]: account("Desktop") }));
      expect(yield* failureMessage(h.accounts.remove({ instanceId: desktop }))).toBe(
        "This account was set up on the computer, not here. Remove it there.",
      );
      expect(h.mutations).toEqual([]);
      expect(h.removedFiles).toEqual([]);
    }),
  );

  it("recognises only ids the phone made", () => {
    expect(isAddedProviderAccountId(WORK, "antigravity")).toBe(true);
    expect(isAddedProviderAccountId("antigravity-x9ab", "antigravity")).toBe(true);
    for (const id of [
      "antigravity",
      "antigravity-desktop",
      "antigravity-",
      "antigravity-Gemini-ab12",
      "antigravity-work-ab12/..",
      "codex-work-ab12",
    ]) {
      expect(isAddedProviderAccountId(id, "antigravity")).toBe(false);
    }
    expect(isAddedProviderAccountId("codex-work-ab12", "codex")).toBe(false);
  });

  it.effect("refuses to remove a provider that is not an account driver", () =>
    Effect.gen(function* () {
      const codex = ProviderInstanceId.make("codex-two");
      const h = harness(
        settingsWith({ [codex]: { driver: ProviderDriverKind.make("codex"), enabled: true } }),
      );
      expect(yield* failureMessage(h.accounts.remove({ instanceId: codex }))).toBe(
        "This account is not set up any more.",
      );
      expect(h.mutations).toEqual([]);
    }),
  );
});

describe("removeAntigravityAccountFiles", () => {
  it.effect("deletes only the removed account's folders and never follows links", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "hbots-accounts-" });
      const stateDir = path.join(root, "state");
      const outside = path.join(root, "real-gemini");
      yield* fs.makeDirectory(path.join(outside, "skills"), { recursive: true });
      yield* fs.writeFileString(path.join(outside, "GEMINI.md"), "keep me");

      const first = yield* resolveAntigravityInstanceDirectories(stateDir, FIRST);
      const work = yield* resolveAntigravityInstanceDirectories(stateDir, WORK);
      for (const dirs of [first, work]) {
        yield* fs.makeDirectory(dirs.profile, { recursive: true });
        yield* fs.makeDirectory(dirs.runtimeTemp, { recursive: true });
        yield* fs.writeFileString(path.join(dirs.profile, "antigravity-oauth-token"), "token");
        // Profiles link to the owner's real config; deleting must not reach through them.
        yield* fs.symlink(path.join(outside, "skills"), path.join(dirs.profile, "skills"));
        yield* fs.symlink(path.join(outside, "GEMINI.md"), path.join(dirs.profile, "GEMINI.md"));
      }

      yield* removeAntigravityAccountFiles(stateDir, WORK);

      expect(yield* fs.exists(work.profile)).toBe(false);
      expect(yield* fs.exists(work.runtimeTemp)).toBe(false);
      expect(yield* fs.readFileString(path.join(first.profile, "antigravity-oauth-token"))).toBe(
        "token",
      );
      expect(yield* fs.exists(first.runtimeTemp)).toBe(true);
      expect(yield* fs.readFileString(path.join(outside, "GEMINI.md"))).toBe("keep me");
      expect(yield* fs.exists(path.join(outside, "skills"))).toBe(true);

      const refused = yield* removeAntigravityAccountFiles(stateDir, FIRST).pipe(Effect.flip);
      expect(refused.message).toBe(
        "Account files kept: the first account's folder is never deleted.",
      );
      expect(yield* fs.exists(first.profile)).toBe(true);

      // Removing again (already gone) is fine.
      yield* removeAntigravityAccountFiles(stateDir, WORK);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("unlinks a profile that is itself a link without touching its target", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "hbots-accounts-" });
      const stateDir = path.join(root, "state");
      const target = path.join(root, "elsewhere");
      yield* fs.makeDirectory(target, { recursive: true });
      yield* fs.writeFileString(path.join(target, "data"), "keep");
      const work = yield* resolveAntigravityInstanceDirectories(stateDir, WORK);
      yield* fs.makeDirectory(path.dirname(work.profile), { recursive: true });
      yield* fs.symlink(target, work.profile);

      yield* removeAntigravityAccountFiles(stateDir, WORK);

      expect(yield* fs.exists(work.profile)).toBe(false);
      expect(yield* fs.readFileString(path.join(target, "data"))).toBe("keep");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("refuses folders of an instance the phone did not make", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "hbots-accounts-" });
      const desktop = ProviderInstanceId.make("antigravity-desktop");
      const dirs = yield* resolveAntigravityInstanceDirectories(root, desktop);
      yield* fs.makeDirectory(dirs.profile, { recursive: true });
      const error = yield* removeAntigravityAccountFiles(root, desktop).pipe(Effect.flip);
      expect(error.message).toBe(
        "Account files kept: only accounts added from the phone have their folders deleted.",
      );
      expect(yield* fs.exists(dirs.profile)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("storedProviderAccountUsers", (it) => {
  it.effect("finds restorable removed bots, scheduled tasks and project defaults only", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const at = "2026-12-01T00:00:00.000Z";
      const work = '{"instanceId":"antigravity-gemini-work-ab12","model":"gemini-test"}';
      const prefix = '{"instanceId":"antigravity-gemini-work-ab1","model":"gemini-test"}';
      const bot = (botId: string, name: string, model: string, deletedAt: string | null) => sql`
        INSERT INTO personal_bots (
          bot_id, name, description, instructions, avatar_shape, avatar_color,
          model_selection_json, enabled, sort_order, created_at, updated_at, deleted_at
        ) VALUES (${botId}, ${name}, '', '', 'blob', '#1A73E8', ${model}, 1, 0, ${at}, ${at}, ${deletedAt})
      `;
      const leadRemove = (actionId: string, botId: string, createdAt: string) => sql`
        INSERT INTO personal_lead_bot_actions (
          action_id, lead_bot_id, lead_name, team, action, target_bot_id, target_name,
          changed_fields_json, summary, thread_id, created_at
        ) VALUES (${actionId}, 'lead', 'Lead', 'Team', 'remove', ${botId}, 'x', '[]', 's', 't', ${createdAt})
      `;
      // Live bots are the live list's job, not this query's.
      yield* bot("live", "Live", work, null);
      // Removed by a lead and not restored since: can come back, so it counts.
      yield* bot("lead-removed", "BabyNeon", work, at);
      yield* leadRemove("a1", "lead-removed", at);
      // Deleted by the owner: can't come back.
      yield* bot("owner-deleted", "Gone", work, at);
      // Removed, then restored, then removed again by the owner: no live lead removal.
      yield* bot("restored", "Restored", work, at);
      yield* leadRemove("a2", "restored", "2026-11-01T00:00:00.000Z");
      yield* sql`
        INSERT INTO personal_bot_restores (restore_id, bot_id, bot_name, restored_name, restored_at)
        VALUES ('r1', 'restored', 'Restored', 'Restored', '2026-11-02T00:00:00.000Z')
      `;
      // A longer id that merely starts with this one's text.
      yield* bot("prefix", "Prefix", prefix, at);
      yield* leadRemove("a3", "prefix", at);
      yield* sql`INSERT INTO scheduled_tasks ${sql.insert({
        task_id: "task-1",
        title: "Nightly",
        prompt: "Run",
        enabled: 0,
        schedule_json: '{"type":"interval","everyMs":60000}',
        project_id: "project:test",
        thread_id: null,
        workspace_strategy_json: '{"type":"root"}',
        model_selection_json: work,
        runtime_mode: "full-access",
        interaction_mode: "default",
        created_by: "user",
        creation_source: "web",
        created_at: at,
        updated_at: at,
        next_run_at: null,
        last_run_at: null,
        last_run_status: "idle",
        last_run_error: null,
        run_count: 0,
      })}`;
      for (const [projectId, title, deletedAt] of [
        ["p1", "Matchday", null],
        ["p2", "Old project", at],
      ] as const) {
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, default_model_selection_json, scripts_json,
            created_at, updated_at, deleted_at
          ) VALUES (${projectId}, ${title}, ${`/tmp/${projectId}`}, ${work}, '[]', ${at}, ${at}, ${deletedAt})
        `;
      }

      expect(yield* storedProviderAccountUsers(WORK)).toEqual([
        "BabyNeon (removed, can be restored)",
        "the scheduled task Nightly",
        "the project Matchday",
      ]);
      expect(yield* storedProviderAccountUsers(FIRST)).toEqual([]);
    }),
  );
});
