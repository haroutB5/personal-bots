/**
 * Extra provider accounts (1.67.92): a second Antigravity (Google) account the
 * owner adds from the phone and picks per bot.
 *
 * Each account is its own provider instance. The Antigravity driver already
 * keeps everything per instance id: its profile folder (GEMINI_HOME, the Google
 * sign-in token), its sign-in flow and loopback callback, its runtime temp
 * folder and its usage probe. This module only adds, renames and removes the
 * instance in settings, and on remove deletes that one account's folders.
 *
 * Safety rules, enforced here and not only on the phone:
 * - The first account (instance id = driver id, "antigravity") is never
 *   removed and its folders are never deleted.
 * - Remove is refused while any bot (own model, fallback, schedule, or the
 *   model it runs on right now, removed bots included), scheduled task,
 *   project default or server setting names the account.
 * - Files are deleted only under `<stateDir>/providers/antigravity/<sha256>`
 *   and `<stateDir>/antigravity-tmp/<12 hex>` for that instance id, never
 *   through a symlink.
 * There is no automatic fallback between accounts.
 */
import {
  PersonalBotsError,
  PROVIDER_ACCOUNT_DRIVERS,
  isAddedProviderAccountId,
  ProviderDriverKind,
  ProviderInstanceId,
  type PersonalBot,
  type PersonalProviderAccountAddInput,
  type PersonalProviderAccountAddResult,
  type PersonalProviderAccountRemoveInput,
  type PersonalProviderAccountRenameInput,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveAntigravityInstanceDirectories } from "../../provider/antigravityAuthSupport.ts";

const ACCOUNT_DRIVERS: ReadonlySet<string> = new Set(PROVIDER_ACCOUNT_DRIVERS);
const DRIVER_LABELS: Readonly<Record<string, string>> = { antigravity: "Antigravity" };
const INSTANCE_ID_MAX = 64;
const SLUG_MAX = 24;
const ADD_ATTEMPTS = 5;

/** The first account of a driver: the instance whose id is the driver id. */
export const isFirstProviderAccount = (instanceId: string, driver: string): boolean =>
  instanceId === driver;

/** "Gemini – work" -> "gemini-work"; letters and digits only, at most 24 characters. */
export function providerAccountSlug(displayName: string): string {
  return displayName
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, "");
}

/**
 * A new account's instance id: `<driver>-<slug>-<suffix>`. The random suffix
 * means a removed account's id (and so its hashed profile folder) is never
 * reused by a later account with the same name.
 */
export function providerAccountInstanceId(
  driver: string,
  displayName: string,
  suffix: string,
): ProviderInstanceId {
  const slug = providerAccountSlug(displayName);
  const cleanSuffix = suffix.toLowerCase().replace(/[^a-z0-9]/g, "");
  const id = `${driver}-${slug.length > 0 ? `${slug}-` : ""}${cleanSuffix}`.slice(
    0,
    INSTANCE_ID_MAX,
  );
  return ProviderInstanceId.make(id);
}

/** The name an account shows: its own name, else the driver's. */
export function providerAccountLabel(
  instanceId: string,
  instance: Pick<ProviderInstanceConfig, "displayName" | "driver"> | undefined,
): string {
  return instance?.displayName ?? DRIVER_LABELS[instance?.driver ?? instanceId] ?? instanceId;
}

/** Another account of the same driver already shows this name (case and spacing ignored). */
export function providerAccountNameTaken(
  settings: Pick<ServerSettings, "providerInstances">,
  driver: string,
  displayName: string,
  ownInstanceId: string | null,
): boolean {
  const wanted = displayName.trim().replace(/\s+/g, " ").toLowerCase();
  const accounts = new Map<string, Pick<ProviderInstanceConfig, "displayName" | "driver">>(
    Object.entries(settings.providerInstances).filter(([, instance]) => instance.driver === driver),
  );
  // The first account shows the driver's name even when it has no saved config.
  if (!accounts.has(driver)) accounts.set(driver, { driver: ProviderDriverKind.make(driver) });
  for (const [instanceId, instance] of accounts) {
    if (instanceId === ownInstanceId) continue;
    const label = providerAccountLabel(instanceId, instance)
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase();
    if (label === wanted) return true;
  }
  return false;
}

type BotModelRefs = Pick<
  PersonalBot,
  "name" | "modelSelection" | "fallback" | "fallbackActive" | "schedule"
>;

/**
 * Who would break if the account went away: bot names (own model, fallback or
 * schedule, on or off, and the model a bot runs on right now), plus
 * "a server setting" when any setting outside the instance list names it.
 */
export function providerAccountUsers(
  instanceId: string,
  bots: ReadonlyArray<BotModelRefs>,
  settings: ServerSettings,
): ReadonlyArray<string> {
  const users: string[] = [];
  for (const bot of bots) {
    const refs = [
      bot.modelSelection.instanceId,
      bot.fallback?.modelSelection.instanceId,
      bot.schedule?.modelSelection.instanceId,
      bot.fallbackActive?.modelSelection.instanceId,
    ];
    if (refs.includes(instanceId as never)) users.push(bot.name);
  }
  if (settingsNameInstance(settings, instanceId)) users.push("a server setting");
  return users;
}

function settingsNameInstance(settings: ServerSettings, instanceId: string): boolean {
  if (Object.hasOwn(settings.textGenerators ?? {}, instanceId)) return true;
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): boolean => {
    if (value === null || typeof value !== "object" || depth > 12 || seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) return value.some((entry) => visit(entry, depth + 1));
    const record = value as Record<string, unknown>;
    if (record.instanceId === instanceId) return true;
    return Object.values(record).some((entry) => visit(entry, depth + 1));
  };
  // The instance list itself is the account. Project overrides are checked: a project
  // override's text-generation pick can name the account too.
  const { providerInstances: _instances, ...rest } = settings;
  return visit(rest, 0);
}

/** "Neon", "Neon and BabyNeon", "Neon, BabyNeon and Mox". */
export function joinNames(names: ReadonlyArray<string>): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

export function removeBlockedMessage(label: string, users: ReadonlyArray<string>): string {
  const verb = users.length === 1 ? "uses" : "use";
  return `${joinNames(users)} ${verb} ${label}. Move ${users.length === 1 ? "it" : "them"} to another account first, then remove it.`;
}

/**
 * Stored rows outside the live bot list that name the instance, one readable name
 * each: bots a team lead removed (restorable, the Restore list's rule; bots the owner
 * deleted can't come back and don't count), scheduled tasks, and project defaults.
 * Model selections are stored as JSON.stringify output, so the quoted
 * `"instanceId":"<id>"` match is exact.
 */
export const storedProviderAccountUsers = Effect.fn("storedProviderAccountUsers")(function* (
  instanceId: ProviderInstanceId,
) {
  const sql = yield* SqlClient.SqlClient;
  const needle = `"instanceId":${JSON.stringify(instanceId)}`;
  const removedBots = yield* sql<{ readonly name: string }>`
    SELECT b.name AS name FROM personal_bots b
    WHERE b.deleted_at IS NOT NULL
      AND (instr(b.model_selection_json, ${needle}) > 0
        OR instr(coalesce(b.fallback_model_json, ''), ${needle}) > 0
        OR instr(coalesce(b.schedule_json, ''), ${needle}) > 0)
      AND EXISTS (
        SELECT 1 FROM personal_lead_bot_actions a
        WHERE a.target_bot_id = b.bot_id AND a.action = 'remove'
          AND NOT EXISTS (
            SELECT 1 FROM personal_bot_restores r
            WHERE r.bot_id = b.bot_id AND r.restored_at > a.created_at
          )
      )
    ORDER BY b.name
  `;
  const scheduled = yield* sql<{ readonly title: string }>`
    SELECT title FROM scheduled_tasks WHERE instr(model_selection_json, ${needle}) > 0
    ORDER BY title
  `;
  const projects = yield* sql<{ readonly title: string }>`
    SELECT title FROM projection_projects
    WHERE deleted_at IS NULL
      AND instr(coalesce(default_model_selection_json, ''), ${needle}) > 0
    ORDER BY title
  `;
  return [
    ...removedBots.map((row) => `${row.name} (removed, can be restored)`),
    ...scheduled.map((row) => `the scheduled task ${row.title}`),
    ...projects.map((row) => `the project ${row.title}`),
  ] as ReadonlyArray<string>;
});

/**
 * Deletes one added Antigravity account's profile and runtime temp folders.
 * Refuses the first account, and any path that is not exactly the hashed
 * folder of this instance id. A symlink in place of a folder is unlinked, never
 * followed; `remove` with `recursive` unlinks links inside without following them.
 */
export const removeAntigravityAccountFiles = Effect.fn("removeAntigravityAccountFiles")(function* (
  stateDir: string,
  instanceId: ProviderInstanceId,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const refuse = (detail: string) =>
    Effect.fail(new PersonalBotsError({ message: `Account files kept: ${detail}` }));
  if (isFirstProviderAccount(instanceId, "antigravity")) {
    return yield* refuse("the first account's folder is never deleted.");
  }
  if (!isAddedProviderAccountId(instanceId, "antigravity")) {
    return yield* refuse("only accounts added from the phone have their folders deleted.");
  }
  const own = yield* resolveAntigravityInstanceDirectories(stateDir, instanceId);
  const first = yield* resolveAntigravityInstanceDirectories(
    stateDir,
    ProviderInstanceId.make("antigravity"),
  );
  const profileParent = path.join(stateDir, "providers", "antigravity");
  const tempParent = path.join(stateDir, "antigravity-tmp");
  if (
    own.profile === first.profile ||
    own.runtimeTemp === first.runtimeTemp ||
    path.dirname(own.profile) !== profileParent ||
    !/^[0-9a-f]{64}$/.test(path.basename(own.profile)) ||
    path.dirname(own.runtimeTemp) !== tempParent ||
    !/^[0-9a-f]{12}$/.test(path.basename(own.runtimeTemp))
  ) {
    return yield* refuse("unexpected folder layout.");
  }
  for (const directory of [own.profile, own.runtimeTemp]) {
    const isLink = yield* fs.readLink(directory).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (isLink) {
      yield* fs.remove(directory);
      continue;
    }
    if (!(yield* fs.exists(directory))) continue;
    yield* fs.remove(directory, { recursive: true, force: true });
  }
});

export interface ProviderAccountsDeps {
  readonly getSettings: Effect.Effect<ServerSettings, unknown>;
  readonly mutate: (mutation: ProviderInstanceMutation) => Effect.Effect<unknown, unknown>;
  readonly listBots: Effect.Effect<ReadonlyArray<BotModelRefs>, unknown>;
  /**
   * Stored rows outside the live bot list that name the instance: removed (restorable)
   * bots, scheduled tasks, project default models. One readable name each.
   */
  readonly storedUsers: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ReadonlyArray<string>, unknown>;
  /** A few random [a-z0-9] characters. */
  readonly randomSuffix: Effect.Effect<string>;
  /**
   * Waits (bounded) until the registry has closed the removed instance. False when it
   * did not in time: its folders are then kept, since a live process could still write.
   */
  readonly awaitInstanceClosed: (instanceId: ProviderInstanceId) => Effect.Effect<boolean>;
  /** Deletes the removed account's own folders. */
  readonly removeAccountFiles: (instanceId: ProviderInstanceId) => Effect.Effect<void, unknown>;
}

const failWith = (message: string) => (cause: unknown) =>
  cause instanceof PersonalBotsError ? cause : new PersonalBotsError({ message, cause });

export function makeProviderAccounts(deps: ProviderAccountsDeps) {
  const settingsOrFail = deps.getSettings.pipe(
    Effect.mapError(failWith("Could not read the provider settings.")),
  );

  const accountOf = (settings: ServerSettings, instanceId: ProviderInstanceId) => {
    const instance = Object.hasOwn(settings.providerInstances, instanceId)
      ? settings.providerInstances[instanceId]
      : undefined;
    return instance !== undefined && ACCOUNT_DRIVERS.has(instance.driver) ? instance : undefined;
  };

  const add = Effect.fn("ProviderAccounts.add")(function* (
    input: PersonalProviderAccountAddInput,
  ): Effect.fn.Return<PersonalProviderAccountAddResult, PersonalBotsError> {
    const displayName = input.displayName.trim();
    const settings = yield* settingsOrFail;
    if (providerAccountNameTaken(settings, input.driver, displayName, null)) {
      return yield* new PersonalBotsError({
        message: `Another account is already called ${displayName}. Pick another name.`,
      });
    }
    for (let attempt = 0; attempt < ADD_ATTEMPTS; attempt += 1) {
      const instanceId = providerAccountInstanceId(
        input.driver,
        displayName,
        yield* deps.randomSuffix,
      );
      if (
        // Only ids the phone can remove again (a bad suffix would leave an account stuck).
        !isAddedProviderAccountId(instanceId, input.driver) ||
        Object.hasOwn(settings.providerInstances, instanceId) ||
        Object.hasOwn(settings.textGenerators ?? {}, instanceId)
      ) {
        continue;
      }
      yield* deps
        .mutate({
          operation: "create",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make(input.driver),
            displayName,
            enabled: true,
            // The T3-managed runtime (empty binary path) and a Google account sign-in,
            // in this instance's own profile folder.
            config: { authMethod: "oauth-personal" },
          },
        })
        .pipe(Effect.mapError(failWith("Could not add the account.")));
      return { instanceId };
    }
    return yield* new PersonalBotsError({ message: "Could not pick an id for the account." });
  });

  const rename = Effect.fn("ProviderAccounts.rename")(function* (
    input: PersonalProviderAccountRenameInput,
  ): Effect.fn.Return<{}, PersonalBotsError> {
    const displayName = input.displayName.trim();
    const settings = yield* settingsOrFail;
    const instance = accountOf(settings, input.instanceId);
    if (instance === undefined) {
      return yield* new PersonalBotsError({ message: "This account is not set up any more." });
    }
    if (providerAccountNameTaken(settings, instance.driver, displayName, input.instanceId)) {
      return yield* new PersonalBotsError({
        message: `Another account is already called ${displayName}. Pick another name.`,
      });
    }
    yield* deps
      .mutate({
        operation: "upsert",
        instanceId: input.instanceId,
        instance: { ...instance, displayName },
      })
      .pipe(Effect.mapError(failWith("Could not rename the account.")));
    return {};
  });

  const remove = Effect.fn("ProviderAccounts.remove")(function* (
    input: PersonalProviderAccountRemoveInput,
  ): Effect.fn.Return<{}, PersonalBotsError> {
    const settings = yield* settingsOrFail;
    const instance = accountOf(settings, input.instanceId);
    if (instance === undefined) {
      return yield* new PersonalBotsError({ message: "This account is not set up any more." });
    }
    if (isFirstProviderAccount(input.instanceId, instance.driver)) {
      return yield* new PersonalBotsError({
        message: "The first account can't be removed. Sign out of it instead.",
      });
    }
    if (!isAddedProviderAccountId(input.instanceId, instance.driver)) {
      // Made in the desktop settings, maybe with the owner's own sign-in: hbots never deletes it.
      return yield* new PersonalBotsError({
        message: "This account was set up on the computer, not here. Remove it there.",
      });
    }
    const bots = yield* deps.listBots.pipe(
      Effect.mapError(failWith("Could not check which bots use the account.")),
    );
    const stored = yield* deps
      .storedUsers(input.instanceId)
      .pipe(Effect.mapError(failWith("Could not check what uses the account.")));
    const users = [...providerAccountUsers(input.instanceId, bots, settings), ...stored];
    if (users.length > 0) {
      return yield* new PersonalBotsError({
        message: removeBlockedMessage(providerAccountLabel(input.instanceId, instance), users),
      });
    }
    yield* deps
      .mutate({ operation: "remove", instanceId: input.instanceId })
      .pipe(Effect.mapError(failWith("Could not remove the account.")));
    // The account is gone from settings; its folders go once its processes have stopped.
    // A failure here leaves only files no instance id can reach again (ids are never reused).
    const closed = yield* deps.awaitInstanceClosed(input.instanceId);
    if (!closed) {
      yield* Effect.logWarning(
        "Removed provider account's folders kept: it did not stop in time.",
        {
          instanceId: input.instanceId,
        },
      );
      return {};
    }
    // A stale full settings write (an older phone or the desktop) can bring the id back while
    // it stopped; its folders then belong to a live account again.
    const after = yield* deps.getSettings.pipe(Effect.option);
    if (after._tag === "None" || Object.hasOwn(after.value.providerInstances, input.instanceId)) {
      yield* Effect.logWarning(
        "Removed provider account's folders kept: it is back in settings, or settings could not be read.",
        { instanceId: input.instanceId },
      );
      return {};
    }
    yield* deps.removeAccountFiles(input.instanceId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Removed provider account's folders were not deleted.", {
          instanceId: input.instanceId,
          cause,
        }),
      ),
    );
    return {};
  });

  return { add, rename, remove };
}

export type ProviderAccounts = ReturnType<typeof makeProviderAccounts>;

/** The services `removeAntigravityAccountFiles` needs, for wiring. */
export type ProviderAccountFileServices = FileSystem.FileSystem | Path.Path | Digest.Digest;
