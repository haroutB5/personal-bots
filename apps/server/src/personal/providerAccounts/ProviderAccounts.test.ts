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

import { resolveAntigravityInstanceDirectories } from "../../provider/antigravityAuthSupport.ts";
import {
  makeProviderAccounts,
  providerAccountInstanceId,
  providerAccountNameTaken,
  providerAccountSlug,
  providerAccountUsers,
  removeAntigravityAccountFiles,
  removeBlockedMessage,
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

function harness(initial: ServerSettings, bots: ReadonlyArray<Bot> = []) {
  let settings = initial;
  const mutations: ProviderInstanceMutation[] = [];
  const removedFiles: string[] = [];
  const closed: string[] = [];
  const suffixes = ["ab12", "cd34", "ef56"];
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
    randomSuffix: Effect.sync(() => suffixes.shift() ?? "zz99"),
    awaitInstanceClosed: (instanceId) => Effect.sync(() => void closed.push(instanceId)),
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
});
