/**
 * Fork files that may still import the shared "@t3tools/contracts" index (and Effect's
 * package indexes). Upstream deleted that index and imports each module by its own path;
 * we keep it, because about 1,100 of our files use it (packages/contracts/src/index.ts).
 *
 * This list only shrinks: move a file to "@t3tools/contracts/<module>" imports, then take
 * it (or, once a folder is clean, its glob) off the list. Never add a file upstream owns:
 * its imports stay on module paths, or upstream's faster start-up is lost.
 */
export const FORK_CONTRACTS_BARREL_PATHS = {
  server: [
    "apps/server/src/personal/**",
    "apps/server/src/mcp/toolkits/{bots,connections,desktop,personal}/**",
    "apps/server/src/device/DeviceAutoClose.test.ts",
    "apps/server/src/device/DeviceAutoClose.ts",
    "apps/server/src/device/DeviceUsage.ts",
    "apps/server/src/orchestration-v2/SettledTextOnly.test.ts",
    "apps/server/src/orchestration-v2/SettledTextOnly.ts",
    "apps/server/src/persistence/Migrations/076_PersonalConnectionApprovalsWhatsApp.test.ts",
    "apps/server/src/persistence/Migrations/161_PersonalEmailConnections.test.ts",
    "apps/server/src/provider/DeepSeekModelManifest.test.ts",
    "apps/server/src/provider/Layers/claudeRetryInfo.ts",
    "apps/server/src/provider/Layers/openCodeRetryInfo.ts",
    "apps/server/src/provider/antigravityLogin.test.ts",
    "apps/server/src/provider/antigravityLogin.ts",
    "apps/server/src/provider/providerLimitRetry.ts",
    "apps/server/src/provider/providerSnapshotMetadata.test.ts",
    "apps/server/src/provider/providerSnapshotMetadata.ts",
    "apps/server/src/provider/resetCreditConfirmation.test.ts",
    "apps/server/src/provider/resetCreditConfirmation.ts",
    "apps/server/src/provider/userMessageDelivery.ts",
    "apps/server/src/provider/videoFrames/**",
    "apps/server/src/usage/UsageService.sessionUsage.test.ts",
    "apps/server/src/usage/botUsage.ts",
    "apps/server/src/usage/providerSessions.ts",
  ],
  web: [
    "apps/web/src/features/personal/**",
    "apps/web/src/components/chat/providerIconUtils.test.ts",
    "apps/web/src/components/settings/ProviderApiKeyRow.tsx",
    "apps/web/src/components/settings/providerApiKeys.test.ts",
    "apps/web/src/components/settings/providerApiKeys.ts",
    "apps/web/src/components/usage/UsageLimits.resetCredit.test.tsx",
    "apps/web/src/components/usage/usageProviders.test.ts",
    "apps/web/src/routes/_personal*",
    "apps/web/src/state/lazyThreadShells.ts",
    "apps/web/src/state/session.test.ts",
    "apps/web/src/state/threadFullText.ts",
  ],
  mobile: ["apps/hbots-mobile/**"],
  packages: [
    "packages/client-runtime/src/pending-requests.ts",
    "packages/client-runtime/src/personal/**",
    "packages/client-runtime/src/state/workSinceWire.test.ts",
    "packages/personal-client/**",
    "packages/provider-core/src/server/probeBackoff.ts",
    "packages/provider-deepseek/**",
    "packages/shared/src/personalUsageLimits.ts",
  ],
} as const;

/** Fork files that may still import Effect's package indexes ("effect/http" and the like). */
export const FORK_EFFECT_BARREL_PATHS = [
  ...FORK_CONTRACTS_BARREL_PATHS.server,
  ...FORK_CONTRACTS_BARREL_PATHS.web,
  ...FORK_CONTRACTS_BARREL_PATHS.mobile,
  ...FORK_CONTRACTS_BARREL_PATHS.packages,
  "apps/server/src/cli/secrets.ts",
  "apps/server/src/environment/ServerEnvironmentLabel.hostnamectl.test.ts",
  "apps/server/src/mcp/McpSecretGuard.test.ts",
  "apps/server/src/mcp/McpSecretGuard.ts",
  "apps/server/src/mcp/advertisedTools.ts",
  "apps/server/src/mcp/mcpRegistrations.ts",
  "apps/server/src/mcp/personalToolVisibility.ts",
  "apps/server/src/process/spawnImageWarmup.test.ts",
  "apps/server/src/provider/Drivers/ClaudeModelDiscovery.ts",
  "apps/web/src/observability/traceGzip.test.ts",
  "apps/web/src/observability/traceGzip.ts",
  "packages/provider-core/src/server/miseProviderMaintenance.ts",
];
