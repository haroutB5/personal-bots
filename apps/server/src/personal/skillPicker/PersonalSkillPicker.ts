/**
 * The skill picker's laptop side: serves the curated skill list to the phone
 * (`personalSkills.list`) and turns a message's picked skills into the
 * instruction that starts that turn.
 *
 * The allowlist and the skills it names are read once and kept. A read after
 * {@link SKILL_PICKER_RECHECK_MS} checks the files' stamps (size and mtime of
 * the allowlist, the shared plugin manifest and each named SKILL.md) and
 * reloads only when one changed, so neither typing nor sending reads them.
 *
 * The live list is `<data root>/config/skill-picker.json` (or the path in
 * `T3CODE_PERSONAL_SKILL_PICKER_FILE`); a missing or empty file is an empty
 * list. The nine skills Harout chose are in `skill-picker.json` beside this
 * file: copy it there to turn the picker on. Each row is
 * `{ name, label, description }`, `name` being a skill folder in the shared
 * plugin; a pack is one row naming its router skill (Remotion is
 * `remotion-best-practices`, PStack is `poteto-mode`).
 *
 * @module personal/skillPicker/PersonalSkillPicker
 */
import {
  PersonalBotId,
  ThreadId,
  type PersonalBotsError,
  readPersonalSkillPicks,
  type OrchestrationMessageContext,
  type PersonalSkillsListInput,
  type PersonalSkillsListResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { parseSkillFileFrontmatter } from "../../provider/Drivers/ClaudeSkills.ts";
import {
  PERSONAL_BOT_PLUGINS_DIR,
  PERSONAL_BOT_SHARED_PLUGIN,
  resolvePersonalBotPluginSkillDirs,
} from "../../provider/botPluginSkillRoots.ts";
import * as PersonalBotRepository from "../PersonalBotRepository.ts";
import {
  DEFAULT_SHARED_PLUGIN_NAME,
  SKILL_PICKER_FILE_ENV,
  SKILL_PICKER_FILE_MAX_BYTES,
  SKILL_PICKER_FILE_SEGMENTS,
  isMinimalAgentMode,
  parseSkillPickerFile,
  pickerEntries,
  skillTurnInstruction,
  type ResolvedPickerSkill,
} from "./skillPickerCore.ts";

/** How long a loaded list is served before its files' stamps are looked at again. */
export const SKILL_PICKER_RECHECK_MS = 5_000;

export interface PersonalSkillPickerShape {
  readonly list: (
    input: PersonalSkillsListInput,
  ) => Effect.Effect<PersonalSkillsListResult, PersonalBotsError>;
  /** The line that starts this turn for the skills the message carries, if any. */
  readonly turnInstruction: (input: {
    readonly context: OrchestrationMessageContext | null | undefined;
    readonly driver: string | undefined;
  }) => Effect.Effect<string | undefined>;
}

export class PersonalSkillPicker extends Context.Service<
  PersonalSkillPicker,
  PersonalSkillPickerShape
>()("t3/personal/skillPicker/PersonalSkillPicker") {}

interface Loaded {
  readonly stamp: string;
  readonly skills: ReadonlyArray<ResolvedPickerSkill>;
}

export const makePersonalSkillPicker = Effect.fn("makePersonalSkillPicker")(function* (input: {
  readonly baseDir: string;
  readonly allowlistFile: string;
  readonly isMinimalChat: (input: {
    readonly threadId: string | undefined;
    readonly botId: string | undefined;
  }) => Effect.Effect<boolean>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sharedPluginDir = path.join(
    input.baseDir,
    PERSONAL_BOT_PLUGINS_DIR,
    PERSONAL_BOT_SHARED_PLUGIN,
  );
  const sharedManifest = path.join(sharedPluginDir, ".claude-plugin", "plugin.json");

  let loaded: Loaded | null = null;
  let checkedAtMs = Number.NEGATIVE_INFINITY;

  const stampOf = (file: string) =>
    fileSystem.stat(file).pipe(
      Effect.map(
        (info) => `${String(info.size)}@${String(Option.getOrNull(info.mtime)?.getTime() ?? 0)}`,
      ),
      Effect.orElseSucceed(() => "none"),
    );

  const readText = (file: string, maxBytes: number) =>
    Effect.gen(function* () {
      const info = yield* fileSystem.stat(file);
      if (info.type !== "File" || Number(info.size) > maxBytes) return "";
      return yield* fileSystem.readFileString(file);
    }).pipe(Effect.orElseSucceed(() => ""));

  const sharedSkillsDir = resolvePersonalBotPluginSkillDirs({
    baseDir: input.baseDir,
    botId: undefined,
  }).pipe(
    Effect.map((dirs) => dirs[0]),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );

  /** Every file the list depends on, stamped; equal stamps mean nothing to reload. */
  const currentStamp = Effect.gen(function* () {
    const allowlist = yield* stampOf(input.allowlistFile);
    const manifest = yield* stampOf(sharedManifest);
    const entries =
      allowlist === "none"
        ? []
        : parseSkillPickerFile(yield* readText(input.allowlistFile, SKILL_PICKER_FILE_MAX_BYTES));
    const skillsDir = yield* sharedSkillsDir;
    const skillStamps =
      skillsDir === undefined
        ? []
        : yield* Effect.forEach(entries, (entry) =>
            stampOf(path.join(skillsDir, entry.name, "SKILL.md")),
          );
    return {
      stamp: [allowlist, manifest, skillsDir ?? "", ...skillStamps].join("|"),
      entries,
      skillsDir,
    };
  });

  const pluginName = Effect.gen(function* () {
    const text = yield* readText(sharedManifest, 64 * 1024);
    return yield* Effect.try(
      () => (JSON.parse(text) as { readonly name?: unknown } | null)?.name,
    ).pipe(
      Effect.map((name) =>
        typeof name === "string" && name.trim().length > 0
          ? name.trim()
          : DEFAULT_SHARED_PLUGIN_NAME,
      ),
      Effect.orElseSucceed(() => DEFAULT_SHARED_PLUGIN_NAME),
    );
  });

  const load = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (loaded !== null && now - checkedAtMs < SKILL_PICKER_RECHECK_MS) return loaded.skills;
    const current = yield* currentStamp;
    checkedAtMs = now;
    if (loaded !== null && loaded.stamp === current.stamp) return loaded.skills;
    const plugin = yield* pluginName;
    // yaml loads on first use, as upstream's ClaudeSkills does (6347), to keep startup lean.
    const parseYamlDocument = (yield* Effect.promise(() => import("yaml"))).parse;
    const skills: ResolvedPickerSkill[] = [];
    const missing: string[] = [];
    for (const entry of current.entries) {
      if (current.skillsDir === undefined) {
        missing.push(entry.name);
        continue;
      }
      const skillFile = path.join(current.skillsDir, entry.name, "SKILL.md");
      const text = yield* readText(skillFile, 1024 * 1024);
      const frontmatter = parseSkillFileFrontmatter(text, parseYamlDocument);
      if (text.length === 0 || frontmatter.kind !== "parsed") {
        missing.push(entry.name);
        continue;
      }
      skills.push({
        ...entry,
        invokeName: frontmatter.name ?? entry.name,
        pluginName: plugin,
        skillFile,
        userInvocationOnly: frontmatter.userInvocationOnly === true,
      });
    }
    yield* Effect.logInfo("personal skill picker list loaded", {
      file: input.allowlistFile,
      offered: skills.length,
      ...(missing.length > 0 ? { notInSharedPlugin: missing.join(",") } : {}),
    });
    loaded = { stamp: current.stamp, skills };
    return skills;
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("personal skill picker list could not be read", {
            cause: Cause.pretty(cause).slice(0, 1_000),
          }).pipe(Effect.as(loaded?.skills ?? [])),
    ),
  );

  const list: PersonalSkillPickerShape["list"] = (request) =>
    Effect.gen(function* () {
      const minimal = yield* input.isMinimalChat({
        threadId: request.threadId,
        botId: request.botId,
      });
      if (minimal) return { skills: [], unavailable: "minimal" };
      return { skills: pickerEntries(yield* load) };
    });

  const turnInstruction: PersonalSkillPickerShape["turnInstruction"] = (request) =>
    Effect.gen(function* () {
      const picks = readPersonalSkillPicks(request.context);
      if (picks.length === 0) return undefined;
      const available = yield* load;
      const byName = new Map(available.map((skill) => [skill.name, skill]));
      // Only what the list offers now: a removed or renamed skill is dropped, never guessed.
      const chosen = picks.flatMap((pick) => {
        const skill = byName.get(pick.name);
        return skill === undefined ? [] : [skill];
      });
      if (chosen.length < picks.length) {
        yield* Effect.logWarning("personal skill picker: a picked skill is no longer offered", {
          picked: picks.map((pick) => pick.name).join(","),
          used: chosen.map((skill) => skill.name).join(","),
        });
      }
      return skillTurnInstruction(request.driver, chosen);
    });

  return { list, turnInstruction } satisfies PersonalSkillPickerShape;
});

export const layer = Layer.effect(
  PersonalSkillPicker,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const bots = yield* PersonalBotRepository.PersonalBotRepository;
    const projections = yield* ProjectionStoreV2;
    const override = process.env[SKILL_PICKER_FILE_ENV]?.trim();
    const allowlistFile =
      override !== undefined && override.length > 0
        ? path.resolve(override)
        : path.join(config.baseDir, ...SKILL_PICKER_FILE_SEGMENTS);

    const isMinimalChat = (request: {
      readonly threadId: string | undefined;
      readonly botId: string | undefined;
    }) =>
      Effect.gen(function* () {
        if (request.threadId !== undefined && request.threadId.length > 0) {
          const threadId = ThreadId.make(request.threadId);
          const shell = yield* projections.getThreadShell(threadId);
          // The chat's own selection is the one fixed when it started.
          if (shell !== null) return isMinimalAgentMode(shell.modelSelection);
          const facts = yield* bots.getChatFacts({ threadId });
          if (Option.isSome(facts)) {
            const bot = yield* bots.getBotById({ botId: facts.value.botId });
            return Option.isSome(bot) && isMinimalAgentMode(bot.value.modelSelection);
          }
        }
        if (request.botId !== undefined && request.botId.length > 0) {
          const bot = yield* bots.getBotById({ botId: PersonalBotId.make(request.botId) });
          return Option.isSome(bot) && isMinimalAgentMode(bot.value.modelSelection);
        }
        return false;
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logDebug("personal skill picker: chat mode lookup failed", {
                cause: Cause.pretty(cause).slice(0, 1_000),
              }).pipe(Effect.as(false)),
        ),
      );

    return yield* makePersonalSkillPicker({
      baseDir: config.baseDir,
      allowlistFile,
      isMinimalChat,
    });
  }),
);
