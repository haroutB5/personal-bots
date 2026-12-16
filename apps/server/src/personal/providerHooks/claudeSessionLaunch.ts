/**
 * The personal half of a Claude query launch: a bot session's isolated query options and the
 * process environment its session config adds. `ClaudeAdapter` calls these at one site when it
 * opens a query, so the bot rules live here instead of inside upstream's adapter.
 *
 * @module personal/providerHooks/claudeSessionLaunch
 */
import type { Options as ClaudeQueryOptions } from "@anthropic-ai/claude-agent-sdk";
import type { BotProtectedPathsInput } from "@t3tools/provider-core/server/personal/botProtectedPaths";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { ClaudeModelCatalog } from "../../provider/ClaudeModelCatalog.ts";
import {
  PERSONAL_BOT_ID_PATTERN,
  PERSONAL_BOT_PLUGINS_DIR,
  PERSONAL_BOT_SHARED_PLUGIN,
} from "../../provider/botPluginSkillRoots.ts";
import {
  personalClaudeQueryOptions,
  type PersonalClaudeQueryOptions,
} from "./claudeQueryOptions.ts";

/** Where bot plugins and the host's protected paths live; the adapter's `personalConfig`. */
export interface PersonalClaudeConfig {
  readonly baseDir: string;
  readonly protectedPaths: BotProtectedPathsInput;
}

/**
 * A bot session was asked to open on an adapter built without the personal config. It would
 * run with no plugin folder and empty deny paths, so it does not open at all.
 */
export class PersonalBotLaunchConfigMissingError extends Schema.TaggedError<PersonalBotLaunchConfigMissingError>()(
  "PersonalBotLaunchConfigMissingError",
  { driver: Schema.String },
) {
  override get message(): string {
    return `This bot's ${this.driver} session cannot open: the adapter has no personal config, so the bot's isolation could not be applied.`;
  }
}

/** The folder when it holds a Claude plugin manifest. */
const pluginDirWithManifest = Effect.fnUntraced(function* (pluginDir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hasManifest = yield* fileSystem
    .exists(path.join(pluginDir, ".claude-plugin", "plugin.json"))
    .pipe(Effect.orElseSucceed(() => false));
  return hasManifest ? pluginDir : undefined;
});

/**
 * The shared plugin folder (`<baseDir>/bot-plugins/_shared`), then the bot's own
 * (`<baseDir>/bot-plugins/<botId>`), each only when it has a manifest.
 */
export const resolvePersonalClaudePluginDirs = Effect.fn("resolvePersonalClaudePluginDirs")(
  function* (baseDir: string, botId: string | undefined) {
    const path = yield* Path.Path;
    const pluginsRoot = path.join(baseDir, PERSONAL_BOT_PLUGINS_DIR);
    const shared = yield* pluginDirWithManifest(path.join(pluginsRoot, PERSONAL_BOT_SHARED_PLUGIN));
    const own =
      botId === undefined || !PERSONAL_BOT_ID_PATTERN.test(botId)
        ? undefined
        : yield* pluginDirWithManifest(path.join(pluginsRoot, botId));
    return [shared, own].filter((dir): dir is string => dir !== undefined);
  },
);

/**
 * A bot session's query options, or undefined for any other session. Fails closed when the
 * session is a bot's and the adapter has no personal config.
 */
export const personalClaudeSessionOptions = Effect.fn("personalClaudeSessionOptions")(
  function* (input: {
    readonly personal: ProviderAdapter.ProviderAdapterPersonalSession | undefined;
    readonly config: PersonalClaudeConfig | undefined;
    readonly model: string | undefined;
    readonly modelCatalog: ClaudeModelCatalog;
    readonly configuredAutoCompactWindow: string | undefined;
    readonly hasMcpSession: boolean;
  }): Effect.fn.Return<
    PersonalClaudeQueryOptions | undefined,
    PersonalBotLaunchConfigMissingError,
    FileSystem.FileSystem | Path.Path
  > {
    if (input.personal?.personalBot !== true) return undefined;
    if (input.config === undefined) {
      return yield* new PersonalBotLaunchConfigMissingError({ driver: "claudeAgent" });
    }
    return personalClaudeQueryOptions({
      personalBot: true,
      personalTaskChat: input.personal.personalTaskChat,
      model: input.model,
      modelCatalog: input.modelCatalog,
      configuredAutoCompactWindow: input.configuredAutoCompactWindow,
      protectedPaths: input.config.protectedPaths,
      pluginDirs: yield* resolvePersonalClaudePluginDirs(
        input.config.baseDir,
        input.personal.personalBotId,
      ),
      hasMcpSession: input.hasMcpSession,
    });
  },
);

/**
 * What a session config adds to the Claude process env: the device variables, the bot's
 * `PB_SECRET_<NAME>` variables, then the T3 MCP token that keeps it off the command line.
 */
export function personalClaudeSessionEnvironment(
  base: NodeJS.ProcessEnv,
  mcpSession: McpProviderSession.McpProviderSessionConfig | undefined,
  personal: ProviderAdapter.ProviderAdapterPersonalSession | undefined,
): NodeJS.ProcessEnv {
  const withSession = McpProviderSession.withProviderSessionEnvironment(base, {
    ...(mcpSession?.agentDeviceEnvironment === undefined
      ? {}
      : { agentDeviceEnvironment: mcpSession.agentDeviceEnvironment }),
    ...(personal?.secretEnvironment === undefined
      ? {}
      : { personalSecretEnvironment: personal.secretEnvironment }),
  });
  return mcpSession === undefined
    ? withSession
    : { ...withSession, ...McpProviderSession.claudeMcpAuthorization(mcpSession).environment };
}

type ClaudeMcpServers = NonNullable<ClaudeQueryOptions["mcpServers"]>;

/**
 * Lays the personal MCP rules over upstream's Claude MCP overrides for a thread's session:
 * - T3's own server carries a `${T3_MCP_TOKEN}` placeholder, the token riding in the child env
 *   (`personalClaudeSessionEnvironment`), so it stays off the `--mcp-config` command line.
 *   `credentialKey` still changes when the token rotates, so the query reopens.
 * - The bot's proxied external servers (`extraMcpServers`) are added after T3's, pre-approved,
 *   with T3's timeout. A read-only sandbox gets none.
 */
export function withPersonalClaudeMcpOverrides<
  I extends {
    readonly mcpSession: McpProviderSession.McpProviderSessionConfig | undefined;
    readonly readOnlySandbox: boolean;
  },
  O extends {
    readonly allowedTools?: ReadonlyArray<string>;
    readonly mcpServers?: ClaudeQueryOptions["mcpServers"];
  },
>(build: (input: I) => O, input: I): O & { readonly credentialKey?: string } {
  const overrides = build(input);
  const session = input.mcpSession;
  if (session === undefined || overrides.mcpServers === undefined) return overrides;
  const authorization = McpProviderSession.claudeMcpAuthorization(session);
  let t3Timeout: number | undefined;
  const servers: ClaudeMcpServers = Object.fromEntries(
    Object.entries(overrides.mcpServers).map(([name, server]) => {
      if (server.type !== "http" || server.url !== session.endpoint) return [name, server];
      t3Timeout = server.timeout;
      return [
        name,
        { ...server, headers: { ...server.headers, Authorization: authorization.header } },
      ];
    }),
  );
  const extras = input.readOnlySandbox ? [] : (session.extraMcpServers ?? []);
  for (const extra of extras) {
    servers[extra.name] = {
      type: "http",
      url: extra.url,
      headers: { Authorization: McpProviderSession.claudeMcpAuthorization(extra).header },
      ...(t3Timeout === undefined ? {} : { timeout: t3Timeout }),
    };
  }
  return {
    ...overrides,
    ...(extras.length === 0
      ? {}
      : {
          allowedTools: Array.from(
            new Set([
              ...(overrides.allowedTools ?? []),
              ...extras.map((extra) => `mcp__${extra.name}__*`),
            ]),
          ),
        }),
    credentialKey: session.authorizationHeader,
    mcpServers: servers,
  };
}
