import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";

const T3CODE_CODEX_LAUNCH_ARGS_ENV = "T3CODE_CODEX_LAUNCH_ARGS";

export const resolveCodexLaunchArgs = (
  launchArgs?: string,
  environment: NodeJS.ProcessEnv = process.env,
) => {
  const override = environment[T3CODE_CODEX_LAUNCH_ARGS_ENV];
  return override?.trim() ? override : launchArgs?.trim() ? launchArgs : "";
};

const codexLaunchArgv = (launchArgs?: string): ReadonlyArray<string> => tokenizeCliArgs(launchArgs);

export const codexUsesStrictConfig = (launchArgs?: string) =>
  codexLaunchArgv(launchArgs).includes("--strict-config");

export const codexAppServerArgs = (launchArgs?: string, strictConfigVersion?: string | null) => {
  const args = codexLaunchArgv(launchArgs);
  // Strict config rejects this key before Codex 0.154. Leave unknown versions untouched.
  const setUnloadDelay =
    !args.includes("--strict-config") ||
    (strictConfigVersion != null &&
      parseSemver(strictConfigVersion) !== null &&
      compareSemverVersions(strictConfigVersion, "0.154.0") >= 0);
  return ["app-server", ...(setUnloadDelay ? ["-c", "thread_unload_delay_secs=0"] : []), ...args];
};

interface LaunchArgFilter {
  readonly switches: ReadonlySet<string>;
  readonly valueFlags: ReadonlySet<string>;
  readonly inlinePrefixes: ReadonlyArray<string>;
}

const SHARED_VALUE_FLAGS = ["--config", "-c", "--enable", "--disable"];
const SHARED_INLINE_PREFIXES = ["--config=", "-c=", "--enable=", "--disable="];

const MCP_LIST_FILTER: LaunchArgFilter = {
  switches: new Set(),
  valueFlags: new Set([...SHARED_VALUE_FLAGS, "--profile", "-p"]),
  inlinePrefixes: [...SHARED_INLINE_PREFIXES, "--profile=", "-p="],
};

const EXEC_FILTER: LaunchArgFilter = {
  switches: new Set(["--strict-config", "--oss"]),
  valueFlags: new Set([...SHARED_VALUE_FLAGS, "--local-provider", "--profile", "-p"]),
  inlinePrefixes: [...SHARED_INLINE_PREFIXES, "--local-provider=", "--profile=", "-p="],
};

const filterLaunchArgs = (launchArgs: string | undefined, allowed: LaunchArgFilter) => {
  const args = codexLaunchArgv(launchArgs);
  const kept: Array<string> = [];

  for (let index = 0; index < args.length; index++) {
    const rawArg = args[index];
    if (rawArg === undefined) continue;
    const arg = rawArg.replace(/^(-[cp])(?=[^=])/u, "$1=");

    if (allowed.switches.has(arg)) {
      kept.push(arg);
    } else if (allowed.valueFlags.has(arg)) {
      const value = args[index + 1];
      if (value !== undefined && !value.startsWith("-")) {
        kept.push(arg, value);
        index++;
      }
    } else if (allowed.inlinePrefixes.some((prefix) => arg.startsWith(prefix))) {
      kept.push(arg);
    }
  }

  return kept;
};

/**
 * Turns off the owner's apps, plugins and Codex memories for a bot. `mcp_servers`
 * cannot be cleared this way because Codex deep-merges `-c` tables.
 */
export const PERSONAL_BOT_CODEX_APP_SERVER_ARGS: ReadonlyArray<string> = [
  "-c",
  "features.apps=false",
  "-c",
  "features.plugins=false",
  "-c",
  "features.memories=false",
];

/**
 * Turns off the owner's own Codex skills (`~/.codex/skills`, `~/.agents/skills`)
 * for a personal bot. Codex has no switch for user-scoped skills, but it
 * honours `skills.config` entries keyed by each skill's full `SKILL.md` path.
 * JSON string escaping is valid TOML basic-string escaping.
 */
export const personalBotCodexSkillArgs = (
  skillFiles: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  skillFiles.length === 0
    ? []
    : [
        "-c",
        `skills.config=[${skillFiles
          .map((path) => `{path=${JSON.stringify(path)},enabled=false}`)
          .join(",")}]`,
      ];

/**
 * Kill switch for a Codex bot's own plugin skills. On (unset) a bot's session
 * names its own and the shared plugin skill folders to Codex; `off` and its
 * aliases restore the previous behaviour, where a personal Codex bot has no
 * skills at all. Read when a bot session starts.
 */
const PERSONAL_BOT_CODEX_SKILLS_ENV = "PERSONAL_BOT_CODEX_SKILLS";
const PERSONAL_BOT_CODEX_SKILLS_OFF = new Set(["off", "0", "false", "no", "disabled"]);

export const personalBotCodexSkillsSwitchOn = (
  environment: NodeJS.ProcessEnv = process.env,
): boolean =>
  !PERSONAL_BOT_CODEX_SKILLS_OFF.has(
    environment[PERSONAL_BOT_CODEX_SKILLS_ENV]?.trim().toLowerCase() ?? "",
  );

/**
 * `SKILL.md` files under the given skill roots, skipping dot-folders (Codex's
 * bundled `.system` skills are part of Codex, not the owner's add-ons). A
 * missing or unreadable root lists nothing.
 */
export const listOwnerCodexSkillFiles = Effect.fn("listOwnerCodexSkillFiles")(function* (
  roots: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: Array<string> = [];
  for (const root of roots) {
    const entries = yield* fileSystem
      .readDirectory(root, { recursive: true })
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const entry of entries) {
      const segments = entry.split(/[\\/]/);
      if (segments.at(-1) !== "SKILL.md") continue;
      if (segments.some((segment) => segment.startsWith("."))) continue;
      files.push(path.join(root, entry));
    }
  }
  return files.toSorted();
});

export const codexSessionAppServerArgs = (
  appServerArgs: ReadonlyArray<string> | undefined,
  launchArgs: string | undefined,
  strictConfigVersion?: string | null,
) => {
  const launchAppServerArgs = codexAppServerArgs(launchArgs, strictConfigVersion);
  return appServerArgs ? [...launchAppServerArgs, ...appServerArgs] : launchAppServerArgs;
};

const MCP_LIST_DISABLED_FEATURES = new Set(["apps", "connectors", "plugins"]);
const EXEC_DISABLED_FEATURES = new Set([...MCP_LIST_DISABLED_FEATURES, "hooks", "codex_hooks"]);

// Codex can apply explicit --enable flags after trailing -c overrides.
const omitFeatureEnables = (args: ReadonlyArray<string>, features: ReadonlySet<string>) =>
  args.filter((arg, index) => {
    if (arg.startsWith("--enable=")) return !features.has(arg.slice("--enable=".length));
    if (arg === "--enable") return !features.has(args[index + 1] ?? "");
    return !(args[index - 1] === "--enable" && features.has(arg));
  });

export const codexExecLaunchArgs = (launchArgs?: string) =>
  omitFeatureEnables(filterLaunchArgs(launchArgs, EXEC_FILTER), EXEC_DISABLED_FEATURES);

export const codexMcpListLaunchArgs = (launchArgs?: string) =>
  omitFeatureEnables(filterLaunchArgs(launchArgs, MCP_LIST_FILTER), MCP_LIST_DISABLED_FEATURES);
