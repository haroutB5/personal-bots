/**
 * Migration runner with an inline loader.
 *
 * Each migration module is imported lazily (upstream 109b4f4f897): only the ones a
 * database still needs are loaded, so a cold boot on a current schema loads none.
 *
 * `runMigrations` is called by the SQLite persistence layer at startup, so the
 * schema is always up to date before the application starts.
 */

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
import {
  reconciledV2PreviewHistory,
  reconcileV2PreviewMigration,
} from "./reconcileV2PreviewMigration.ts";

// Upstream T3 Code migrations, appended at our next free id. The id map lives in
// ./upstreamMigrationIds.ts; the file keeps upstream's name so later merges stay clean.

/**
 * Migration loader with all migrations defined inline.
 *
 * Key format: "{id}_{name}" where:
 * - id: numeric migration ID (determines execution order)
 * - name: descriptive name for the migration
 *
 * Uses Migrator.fromRecord which parses the key format and
 * returns migrations sorted by ID.
 */
const migrationEntries = [
  [1, "OrchestrationEvents", () => import("./Migrations/001_OrchestrationEvents.ts")],
  [
    2,
    "OrchestrationCommandReceipts",
    () => import("./Migrations/002_OrchestrationCommandReceipts.ts"),
  ],
  [3, "CheckpointDiffBlobs", () => import("./Migrations/003_CheckpointDiffBlobs.ts")],
  [4, "ProviderSessionRuntime", () => import("./Migrations/004_ProviderSessionRuntime.ts")],
  [5, "Projections", () => import("./Migrations/005_Projections.ts")],
  [
    6,
    "ProjectionThreadSessionRuntimeModeColumns",
    () => import("./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts"),
  ],
  [
    7,
    "ProjectionThreadMessageAttachments",
    () => import("./Migrations/007_ProjectionThreadMessageAttachments.ts"),
  ],
  [
    8,
    "ProjectionThreadActivitySequence",
    () => import("./Migrations/008_ProjectionThreadActivitySequence.ts"),
  ],
  [9, "ProviderSessionRuntimeMode", () => import("./Migrations/009_ProviderSessionRuntimeMode.ts")],
  [
    10,
    "ProjectionThreadsRuntimeMode",
    () => import("./Migrations/010_ProjectionThreadsRuntimeMode.ts"),
  ],
  [
    11,
    "OrchestrationThreadCreatedRuntimeMode",
    () => import("./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts"),
  ],
  [
    12,
    "ProjectionThreadsInteractionMode",
    () => import("./Migrations/012_ProjectionThreadsInteractionMode.ts"),
  ],
  [
    13,
    "ProjectionThreadProposedPlans",
    () => import("./Migrations/013_ProjectionThreadProposedPlans.ts"),
  ],
  [
    14,
    "ProjectionThreadProposedPlanImplementation",
    () => import("./Migrations/014_ProjectionThreadProposedPlanImplementation.ts"),
  ],
  [
    15,
    "ProjectionTurnsSourceProposedPlan",
    () => import("./Migrations/015_ProjectionTurnsSourceProposedPlan.ts"),
  ],
  [
    16,
    "CanonicalizeModelSelections",
    () => import("./Migrations/016_CanonicalizeModelSelections.ts"),
  ],
  [
    17,
    "ProjectionThreadsArchivedAt",
    () => import("./Migrations/017_ProjectionThreadsArchivedAt.ts"),
  ],
  [
    18,
    "ProjectionThreadsArchivedAtIndex",
    () => import("./Migrations/018_ProjectionThreadsArchivedAtIndex.ts"),
  ],
  [
    19,
    "ProjectionSnapshotLookupIndexes",
    () => import("./Migrations/019_ProjectionSnapshotLookupIndexes.ts"),
  ],
  [20, "AuthAccessManagement", () => import("./Migrations/020_AuthAccessManagement.ts")],
  [21, "AuthSessionClientMetadata", () => import("./Migrations/021_AuthSessionClientMetadata.ts")],
  [
    22,
    "AuthSessionLastConnectedAt",
    () => import("./Migrations/022_AuthSessionLastConnectedAt.ts"),
  ],
  [
    23,
    "ProjectionThreadShellSummary",
    () => import("./Migrations/023_ProjectionThreadShellSummary.ts"),
  ],
  [
    24,
    "BackfillProjectionThreadShellSummary",
    () => import("./Migrations/024_BackfillProjectionThreadShellSummary.ts"),
  ],
  [
    25,
    "CleanupInvalidProjectionPendingApprovals",
    () => import("./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts"),
  ],
  [
    26,
    "CanonicalizeModelSelectionOptions",
    () => import("./Migrations/026_CanonicalizeModelSelectionOptions.ts"),
  ],
  [
    27,
    "ProviderSessionRuntimeInstanceId",
    () => import("./Migrations/027_ProviderSessionRuntimeInstanceId.ts"),
  ],
  [
    28,
    "ProjectionThreadSessionInstanceId",
    () => import("./Migrations/028_ProjectionThreadSessionInstanceId.ts"),
  ],
  [
    29,
    "ProjectionThreadDetailOrderingIndexes",
    () => import("./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts"),
  ],
  [
    30,
    "ProjectionThreadShellArchiveIndexes",
    () => import("./Migrations/030_ProjectionThreadShellArchiveIndexes.ts"),
  ],
  [31, "AuthAuthorizationScopes", () => import("./Migrations/031_AuthAuthorizationScopes.ts")],
  [
    32,
    "AuthPairingProofKeyThumbprint",
    () => import("./Migrations/032_AuthPairingProofKeyThumbprint.ts"),
  ],
  [33, "ProjectionThreadsSettled", () => import("./Migrations/033_ProjectionThreadsSettled.ts")],
  [34, "ProjectionThreadsSnoozed", () => import("./Migrations/034_ProjectionThreadsSnoozed.ts")],
  [
    35,
    "ProjectionThreadTitleRegeneration",
    () => import("./Migrations/035_ProjectionThreadTitleRegeneration.ts"),
  ],
  [36, "ProjectionThreadsPinned", () => import("./Migrations/036_ProjectionThreadsPinned.ts")],
  [
    37,
    "ProjectionTurnsKeysetIndex",
    () => import("./Migrations/037_ProjectionTurnsKeysetIndex.ts"),
  ],
  [
    38,
    "ProjectionThreadsPinOrderKey",
    () => import("./Migrations/038_ProjectionThreadsPinOrderKey.ts"),
  ],
  [
    39,
    "ProjectionProjectsDefaultThreadEnvMode",
    () => import("./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts"),
  ],
  [
    40,
    "ProjectionProjectFaviconPath",
    () => import("./Migrations/040_ProjectionProjectFaviconPath.ts"),
  ],
  [
    41,
    "AuthSessionClientConnection",
    () => import("./Migrations/041_AuthSessionClientConnection.ts"),
  ],
  [
    42,
    "ProjectionThreadLinkedPullRequest",
    () => import("./Migrations/042_ProjectionThreadLinkedPullRequest.ts"),
  ],
  [
    43,
    "ProjectionThreadsUnsettledAt",
    () => import("./Migrations/043_ProjectionThreadsUnsettledAt.ts"),
  ],
  [
    44,
    "ClearAutomaticProjectModelDefaults",
    () => import("./Migrations/044_ClearAutomaticProjectModelDefaults.ts"),
  ],
  [
    45,
    "ProjectionProjectsAutoPull",
    () => import("./Migrations/045_ProjectionProjectsAutoPull.ts"),
  ],
  [
    46,
    "RepairAutomaticSettlementTimestamps",
    () => import("./Migrations/046_RepairAutomaticSettlementTimestamps.ts"),
  ],
  [47, "ProjectionProjectIcon", () => import("./Migrations/047_ProjectionProjectIcon.ts")],
  [
    48,
    "ProjectionThreadBranchPullRequest",
    () => import("./Migrations/048_ProjectionThreadBranchPullRequest.ts"),
  ],
  [
    49,
    "ProjectionThreadsActiveOrderKey",
    () => import("./Migrations/049_ProjectionThreadsActiveOrderKey.ts"),
  ],
  [
    50,
    "ProjectionThreadPullRequests",
    () => import("./Migrations/050_ProjectionThreadPullRequests.ts"),
  ],
  [
    51,
    "ProjectionThreadMessageContext",
    () => import("./Migrations/051_ProjectionThreadMessageContext.ts"),
  ],
  [52, "PersonalBots", () => import("./Migrations/052_PersonalBots.ts")],
  [53, "PersonalTasks", () => import("./Migrations/053_PersonalTasks.ts")],
  [54, "PersonalSecretRequests", () => import("./Migrations/054_PersonalSecretRequests.ts")],
  [55, "PersonalBotTitle", () => import("./Migrations/055_PersonalBotTitle.ts")],
  [56, "PersonalBrowserLeases", () => import("./Migrations/056_PersonalBrowserLeases.ts")],
  [57, "PersonalRoutines", () => import("./Migrations/057_PersonalRoutines.ts")],
  [58, "PersonalMemory", () => import("./Migrations/058_PersonalMemory.ts")],
  [59, "PersonalNotifications", () => import("./Migrations/059_PersonalNotifications.ts")],
  [
    60,
    "ProjectionThreadSessionProviderRetry",
    () => import("./Migrations/060_ProjectionThreadSessionProviderRetry.ts"),
  ],
  [61, "PersonalHotPathIndexes", () => import("./Migrations/061_PersonalHotPathIndexes.ts")],
  [62, "PersonalBrowserRestoreUrl", () => import("./Migrations/062_PersonalBrowserRestoreUrl.ts")],
  [63, "PersonalLogins", () => import("./Migrations/063_PersonalLogins.ts")],
  [
    64,
    "PersonalRoutineEventTriggers",
    () => import("./Migrations/064_PersonalRoutineEventTriggers.ts"),
  ],
  [65, "PersonalBrowserProtection", () => import("./Migrations/065_PersonalBrowserProtection.ts")],
  [66, "DropPersonalLoginGrants", () => import("./Migrations/066_DropPersonalLoginGrants.ts")],
  // Upstream 052_ProjectionThreadTitleState, renumbered (see upstreamMigrationIds.ts).
  [
    67,
    "ProjectionThreadTitleState",
    () => import("./Migrations/052_ProjectionThreadTitleState.ts"),
  ],
  [68, "PersonalLoginSensitive", () => import("./Migrations/068_PersonalLoginSensitive.ts")],
  [69, "PersonalBotTeams", () => import("./Migrations/069_PersonalBotTeams.ts")],
  [70, "PersonalGroups", () => import("./Migrations/070_PersonalGroups.ts")],
  [71, "PersonalGroupVerdict", () => import("./Migrations/071_PersonalGroupVerdict.ts")],
  [72, "PersonalConnections", () => import("./Migrations/072_PersonalConnections.ts")],
  [
    73,
    "PersonalConnectionApprovals",
    () => import("./Migrations/073_PersonalConnectionApprovals.ts"),
  ],
  [74, "PersonalCreateAppRuns", () => import("./Migrations/074_PersonalCreateAppRuns.ts")],
  [75, "PersonalWhatsApp", () => import("./Migrations/075_PersonalWhatsApp.ts")],
  [
    76,
    "PersonalConnectionApprovalsWhatsApp",
    () => import("./Migrations/076_PersonalConnectionApprovalsWhatsApp.ts"),
  ],
  [
    77,
    "PersonalSensitiveExposures",
    () => import("./Migrations/077_PersonalSensitiveExposures.ts"),
  ],
  [78, "PersonalBotMemoryAutoSave", () => import("./Migrations/078_PersonalBotMemoryAutoSave.ts")],
  [79, "PersonalRoutineDelivery", () => import("./Migrations/079_PersonalRoutineDelivery.ts")],
  [
    80,
    "PersonalBotNotificationMute",
    () => import("./Migrations/080_PersonalBotNotificationMute.ts"),
  ],
  [81, "PersonalRoutineThread", () => import("./Migrations/081_PersonalRoutineThread.ts")],
  // Upstream 053_PullRequestFilesViewed, renumbered (see upstreamMigrationIds.ts).
  [82, "PullRequestFilesViewed", () => import("./Migrations/053_PullRequestFilesViewed.ts")],
  // Upstream 054_ProjectionThreadsAutoSettleDisabledAt, renumbered (see upstreamMigrationIds.ts).
  [
    83,
    "ProjectionThreadsAutoSettleDisabledAt",
    () => import("./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts"),
  ],
  [84, "PersonalChatResumes", () => import("./Migrations/084_PersonalChatResumes.ts")],
  [
    85,
    "PersonalTaskChatAutoArchive",
    () => import("./Migrations/085_PersonalTaskChatAutoArchive.ts"),
  ],
  [86, "PersonalGroupLimitResumes", () => import("./Migrations/086_PersonalGroupLimitResumes.ts")],
  [87, "PersonalLeadBotActions", () => import("./Migrations/087_PersonalLeadBotActions.ts")],
  [
    88,
    "PersonalLeadBotConfirmations",
    () => import("./Migrations/088_PersonalLeadBotConfirmations.ts"),
  ],
  [89, "PersonalLoginRequests", () => import("./Migrations/089_PersonalLoginRequests.ts")],
  [
    90,
    "PersonalBrowserLoginOrigins",
    () => import("./Migrations/090_PersonalBrowserLoginOrigins.ts"),
  ],
  [91, "PersonalMemorySupersede", () => import("./Migrations/091_PersonalMemorySupersede.ts")],
  [
    92,
    "PersonalMemoryTidySnapshots",
    () => import("./Migrations/092_PersonalMemoryTidySnapshots.ts"),
  ],
  [93, "PersonalMemoryApps", () => import("./Migrations/093_PersonalMemoryApps.ts")],
  [
    94,
    "PersonalMemoryContextAndWorkRecords",
    () => import("./Migrations/094_PersonalMemoryContextAndWorkRecords.ts"),
  ],
  [
    95,
    "PersonalMemoryFeedbackCleanup",
    () => import("./Migrations/095_PersonalMemoryFeedbackCleanup.ts"),
  ],
  [96, "PersonalMemoryTidyUndo", () => import("./Migrations/096_PersonalMemoryTidyUndo.ts")],
  [
    97,
    "ProjectionThreadActivityKindIndex",
    () => import("./Migrations/097_ProjectionThreadActivityKindIndex.ts"),
  ],
  [98, "PersonalRoutineNotifyMode", () => import("./Migrations/098_PersonalRoutineNotifyMode.ts")],
  [99, "PersonalBotHidePreviews", () => import("./Migrations/099_PersonalBotHidePreviews.ts")],
  [
    100,
    "PersonalChatPinSnoozeUnread",
    () => import("./Migrations/100_PersonalChatPinSnoozeUnread.ts"),
  ],
  [101, "PersonalModelFallback", () => import("./Migrations/101_PersonalModelFallback.ts")],
  [102, "PersonalSecretBrokering", () => import("./Migrations/102_PersonalSecretBrokering.ts")],
  [103, "PersonalSecretPlacement", () => import("./Migrations/103_PersonalSecretPlacement.ts")],
  [104, "PersonalMemoryEvidence", () => import("./Migrations/104_PersonalMemoryEvidence.ts")],
  [
    105,
    "ProjectionThreadMessagesRoleIndex",
    () => import("./Migrations/105_ProjectionThreadMessagesRoleIndex.ts"),
  ],
  [
    106,
    "StalePendingTurnStartCleanup",
    () => import("./Migrations/106_StalePendingTurnStartCleanup.ts"),
  ],
  [107, "FreezeLookupIndexes", () => import("./Migrations/107_FreezeLookupIndexes.ts")],
  [108, "PersonalBotModelSchedule", () => import("./Migrations/108_PersonalBotModelSchedule.ts")],
  [109, "PersonalVoiceCalls", () => import("./Migrations/109_PersonalVoiceCalls.ts")],
  [110, "PersonalVoiceCallLeases", () => import("./Migrations/110_PersonalVoiceCallLeases.ts")],
  [111, "PersonalVoiceCallSummary", () => import("./Migrations/111_PersonalVoiceCallSummary.ts")],
  [112, "ProviderSessionHistory", () => import("./Migrations/112_ProviderSessionHistory.ts")],
  [113, "LinuxPathRewrite", () => import("./Migrations/113_LinuxPathRewrite.ts")],
  [114, "LinuxInstructionPaths", () => import("./Migrations/114_LinuxInstructionPaths.ts")],
  // Upstream 055_OrchestrationV2, renumbered (see upstreamMigrationIds.ts).
  [115, "OrchestrationV2", () => import("./Migrations/055_OrchestrationV2.ts")],
  // Upstream 056_RemoveRedundantProjectionIndexes, renumbered (see upstreamMigrationIds.ts).
  [
    116,
    "RemoveRedundantProjectionIndexes",
    () => import("./Migrations/056_RemoveRedundantProjectionIndexes.ts"),
  ],
  // Upstream 057_ScheduledTaskWebhooks, renumbered (see upstreamMigrationIds.ts).
  [117, "ScheduledTaskWebhooks", () => import("./Migrations/057_ScheduledTaskWebhooks.ts")],
  // Upstream 058_WebhookRelayDeliveries, renumbered (see upstreamMigrationIds.ts).
  [118, "WebhookRelayDeliveries", () => import("./Migrations/058_WebhookRelayDeliveries.ts")],
  // Upstream 059_McpAppModelContext, renumbered (see upstreamMigrationIds.ts).
  [119, "McpAppModelContext", () => import("./Migrations/059_McpAppModelContext.ts")],
  // Upstream 060_ThreadSnapshotWindowIndexes, renumbered (see upstreamMigrationIds.ts).
  [
    120,
    "ThreadSnapshotWindowIndexes",
    () => import("./Migrations/060_ThreadSnapshotWindowIndexes.ts"),
  ],
  // Upstream 061_PullRequestReviewGuides, renumbered (see upstreamMigrationIds.ts).
  [121, "PullRequestReviewGuides", () => import("./Migrations/061_PullRequestReviewGuides.ts")],
  // Upstream 062_ThreadFailureLookupIndex, renumbered (see upstreamMigrationIds.ts).
  [122, "ThreadFailureLookupIndex", () => import("./Migrations/062_ThreadFailureLookupIndex.ts")],
  // Upstream 064_CanonicalizeThreadPullRequestLinks, renumbered (see upstreamMigrationIds.ts).
  [
    123,
    "CanonicalizeThreadPullRequestLinks",
    () => import("./Migrations/064_CanonicalizeThreadPullRequestLinks.ts"),
  ],
  // Upstream 065_CodexUsageNativeTurnIndex, renumbered (see upstreamMigrationIds.ts).
  [124, "CodexUsageNativeTurnIndex", () => import("./Migrations/065_CodexUsageNativeTurnIndex.ts")],
  // Upstream 066_RepairClientSettlementTimestamps, renumbered (see upstreamMigrationIds.ts).
  [
    125,
    "RepairClientSettlementTimestamps",
    () => import("./Migrations/066_RepairClientSettlementTimestamps.ts"),
  ],
  // Upstream 067_WebhookDedupe, renumbered (see upstreamMigrationIds.ts).
  [126, "WebhookDedupe", () => import("./Migrations/067_WebhookDedupe.ts")],
  // Upstream 068_ShellStopRequestIndex, renumbered (see upstreamMigrationIds.ts).
  [127, "ShellStopRequestIndex", () => import("./Migrations/068_ShellStopRequestIndex.ts")],
  // Upstream 069_ThreadMessageSearch, renumbered (see upstreamMigrationIds.ts).
  [128, "ThreadMessageSearch", () => import("./Migrations/069_ThreadMessageSearch.ts")],
  // Upstream 070_PeerLinks, renumbered (see upstreamMigrationIds.ts).
  [129, "PeerLinks", () => import("./Migrations/070_PeerLinks.ts")],
  // Upstream 071_PeerLinkFence, renumbered (see upstreamMigrationIds.ts).
  [130, "PeerLinkFence", () => import("./Migrations/071_PeerLinkFence.ts")],
  // Upstream 072_WaitingLinkRequestIndex, renumbered (see upstreamMigrationIds.ts).
  [131, "WaitingLinkRequestIndex", () => import("./Migrations/072_WaitingLinkRequestIndex.ts")],
  // Upstream 073_ActiveTurnItemIndexes, renumbered (see upstreamMigrationIds.ts).
  [132, "ActiveTurnItemIndexes", () => import("./Migrations/073_ActiveTurnItemIndexes.ts")],
  // Upstream 074_ExcludeAttachmentPlaceholdersFromSearch, renumbered (see upstreamMigrationIds.ts).
  [
    133,
    "ExcludeAttachmentPlaceholdersFromSearch",
    () => import("./Migrations/074_ExcludeAttachmentPlaceholdersFromSearch.ts"),
  ],
  // Upstream 075_SubagentDeliveryState, renumbered (see upstreamMigrationIds.ts).
  [134, "SubagentDeliveryState", () => import("./Migrations/075_SubagentDeliveryState.ts")],
  // Upstream 076_ProjectionProjectsPinArchive, renumbered (see upstreamMigrationIds.ts).
  [
    135,
    "ProjectionProjectsPinArchive",
    () => import("./Migrations/076_ProjectionProjectsPinArchive.ts"),
  ],
  // Upstream 077_RepairBooleanSettledOverride, renumbered (see upstreamMigrationIds.ts).
  [
    136,
    "RepairBooleanSettledOverride",
    () => import("./Migrations/077_RepairBooleanSettledOverride.ts"),
  ],
  // Upstream 078_DropOrchestrationEventCorrelationIndex, renumbered (see upstreamMigrationIds.ts).
  [
    137,
    "DropOrchestrationEventCorrelationIndex",
    () => import("./Migrations/078_DropOrchestrationEventCorrelationIndex.ts"),
  ],
  // Upstream 079_DelegatedRecoveryIndexes, renumbered (see upstreamMigrationIds.ts).
  [138, "DelegatedRecoveryIndexes", () => import("./Migrations/079_DelegatedRecoveryIndexes.ts")],
  // Upstream 080_ScheduledTaskThreadMode, renumbered (see upstreamMigrationIds.ts).
  [139, "ScheduledTaskThreadMode", () => import("./Migrations/080_ScheduledTaskThreadMode.ts")],
  [140, "PersonalThreadRetry", () => import("./Migrations/140_PersonalThreadRetry.ts")],
  [141, "PersonalNoticeChunks", () => import("./Migrations/141_PersonalNoticeChunks.ts")],
  [142, "PersonalThreadTitleState", () => import("./Migrations/142_PersonalThreadTitleState.ts")],
  [143, "PersonalFcmTokens", () => import("./Migrations/143_PersonalFcmTokens.ts")],
  [144, "PersonalPhoneCommands", () => import("./Migrations/144_PersonalPhoneCommands.ts")],
  [
    145,
    "PersonalPushSubscriptionSession",
    () => import("./Migrations/145_PersonalPushSubscriptionSession.ts"),
  ],
  [146, "PersonalSensitiveSites", () => import("./Migrations/146_PersonalSensitiveSites.ts")],
  [147, "PersonalBotPinOrder", () => import("./Migrations/147_PersonalBotPinOrder.ts")],
  [
    148,
    "OrchestrationV2CommandReadIndexes",
    () => import("./Migrations/148_OrchestrationV2CommandReadIndexes.ts"),
  ],
  // Upstream 081_ProjectionMessageSearchText, renumbered (see upstreamMigrationIds.ts).
  [
    149,
    "ProjectionMessageSearchText",
    () => import("./Migrations/081_ProjectionMessageSearchText.ts"),
  ],
  // Upstream 082_TurnItemConversationIndex, renumbered (see upstreamMigrationIds.ts).
  [150, "TurnItemConversationIndex", () => import("./Migrations/082_TurnItemConversationIndex.ts")],
  // Upstream 083_CommandReadIndexes, renumbered (see upstreamMigrationIds.ts).
  [151, "CommandReadIndexes", () => import("./Migrations/083_CommandReadIndexes.ts")],
  // Upstream 084_LastExecutedRunIndex, renumbered (see upstreamMigrationIds.ts).
  [152, "LastExecutedRunIndex", () => import("./Migrations/084_LastExecutedRunIndex.ts")],
  // Upstream 085_TurnItemCounts, renumbered (see upstreamMigrationIds.ts).
  [153, "TurnItemCounts", () => import("./Migrations/085_TurnItemCounts.ts")],
  // Upstream 086_QueuedTurnInputIndex, renumbered (see upstreamMigrationIds.ts).
  [154, "QueuedTurnInputIndex", () => import("./Migrations/086_QueuedTurnInputIndex.ts")],
  // Upstream 087_ProjectionProjectsCustomTitle, renumbered (see upstreamMigrationIds.ts).
  [
    155,
    "ProjectionProjectsCustomTitle",
    () => import("./Migrations/087_ProjectionProjectsCustomTitle.ts"),
  ],
  // Upstream 088_TurnItemTypeStatusIndex, renumbered (see upstreamMigrationIds.ts).
  [156, "TurnItemTypeStatusIndex", () => import("./Migrations/088_TurnItemTypeStatusIndex.ts")],
  // Upstream 089_ShellThreadReadIndexes, renumbered (see upstreamMigrationIds.ts).
  [157, "ShellThreadReadIndexes", () => import("./Migrations/089_ShellThreadReadIndexes.ts")],
  [158, "PersonalProjects", () => import("./Migrations/158_PersonalProjects.ts")],
  [
    159,
    "PersonalProjectsWhyHistory",
    () => import("./Migrations/159_PersonalProjectsWhyHistory.ts"),
  ],
  // Upstream 063_DropUnusedV1Projections, renumbered (see upstreamMigrationIds.ts).
  [160, "DropUnusedV1Projections", () => import("./Migrations/063_DropUnusedV1Projections.ts")],
  [161, "PersonalEmailConnections", () => import("./Migrations/161_PersonalEmailConnections.ts")],
  [
    162,
    "PersonalMemorySupersededByIndex",
    () => import("./Migrations/162_PersonalMemorySupersededByIndex.ts"),
  ],
  [163, "PersonalMemoryEmbeddings", () => import("./Migrations/163_PersonalMemoryEmbeddings.ts")],
  [
    164,
    "PersonalExternalMcpServers",
    () => import("./Migrations/164_PersonalExternalMcpServers.ts"),
  ],
  [165, "PersonalEcoMode", () => import("./Migrations/165_PersonalEcoMode.ts")],
  // Upstream 093_ProviderTurnAttemptIndex, renumbered (see upstreamMigrationIds.ts).
  [166, "ProviderTurnAttemptIndex", () => import("./Migrations/093_ProviderTurnAttemptIndex.ts")],
  // Upstream 094_TurnItemMessageOrdinalIndex, renumbered (see upstreamMigrationIds.ts).
  [
    167,
    "TurnItemMessageOrdinalIndex",
    () => import("./Migrations/094_TurnItemMessageOrdinalIndex.ts"),
  ],
  // Upstream 098_ActiveShellIndexIndexes, renumbered (see upstreamMigrationIds.ts).
  [168, "ActiveShellIndexIndexes", () => import("./Migrations/098_ActiveShellIndexIndexes.ts")],
  // Upstream 100_TurnStartReadIndexes, renumbered (see upstreamMigrationIds.ts).
  [169, "TurnStartReadIndexes", () => import("./Migrations/100_TurnStartReadIndexes.ts")],
  // Upstream 132_DropCommandReceiptSequenceIndex, renumbered (see upstreamMigrationIds.ts).
  [
    170,
    "DropCommandReceiptSequenceIndex",
    () => import("./Migrations/132_DropCommandReceiptSequenceIndex.ts"),
  ],
  // Upstream 133_StripStoredToolOutputImageBytes, renumbered (see upstreamMigrationIds.ts).
  [
    171,
    "StripStoredToolOutputImageBytes",
    () => import("./Migrations/133_StripStoredToolOutputImageBytes.ts"),
  ],
  // Upstream 090_AuthConnectDevices, renumbered (see upstreamMigrationIds.ts).
  [172, "AuthConnectDevices", () => import("./Migrations/090_AuthConnectDevices.ts")],
  // Upstream 091_AuthConnectDeniedRequests, renumbered (see upstreamMigrationIds.ts).
  [173, "AuthConnectDeniedRequests", () => import("./Migrations/091_AuthConnectDeniedRequests.ts")],
  // Upstream 092_QueuedTurnInputIndexJsonValid, renumbered (see upstreamMigrationIds.ts).
  [
    174,
    "QueuedTurnInputIndexJsonValid",
    () => import("./Migrations/092_QueuedTurnInputIndexJsonValid.ts"),
  ],
  // Upstream 095_TurnItemInlineWorkOutput, renumbered (see upstreamMigrationIds.ts).
  [175, "TurnItemInlineWorkOutput", () => import("./Migrations/095_TurnItemInlineWorkOutput.ts")],
  // Upstream 096_RepairStaleTitleRegeneration, renumbered (see upstreamMigrationIds.ts).
  [
    176,
    "RepairStaleTitleRegeneration",
    () => import("./Migrations/096_RepairStaleTitleRegeneration.ts"),
  ],
  // Upstream 097_IssueTrackerBindings, renumbered (see upstreamMigrationIds.ts).
  [177, "IssueTrackerBindings", () => import("./Migrations/097_IssueTrackerBindings.ts")],
  // Upstream 099_BackgroundRecoveryIndexes, renumbered (see upstreamMigrationIds.ts).
  [178, "BackgroundRecoveryIndexes", () => import("./Migrations/099_BackgroundRecoveryIndexes.ts")],
  // Upstream 101_DelegatedTaskReadIndexes, renumbered (see upstreamMigrationIds.ts).
  [179, "DelegatedTaskReadIndexes", () => import("./Migrations/101_DelegatedTaskReadIndexes.ts")],
  // Upstream 102_ThreadItemCounts, renumbered (see upstreamMigrationIds.ts).
  [180, "ThreadItemCounts", () => import("./Migrations/102_ThreadItemCounts.ts")],
  // Upstream 103_IssueTrackerAdditionalScopes, renumbered (see upstreamMigrationIds.ts).
  [
    181,
    "IssueTrackerAdditionalScopes",
    () => import("./Migrations/103_IssueTrackerAdditionalScopes.ts"),
  ],
  // Upstream 104_ProjectionProjectsTrackedFolders, renumbered (see upstreamMigrationIds.ts).
  [
    182,
    "ProjectionProjectsTrackedFolders",
    () => import("./Migrations/104_ProjectionProjectsTrackedFolders.ts"),
  ],
  // Upstream 105_TaskFolders, renumbered (see upstreamMigrationIds.ts).
  [183, "TaskFolders", () => import("./Migrations/105_TaskFolders.ts")],
  // Upstream 106_WorktreePathKeyIndex, renumbered (see upstreamMigrationIds.ts).
  [184, "WorktreePathKeyIndex", () => import("./Migrations/106_WorktreePathKeyIndex.ts")],
  // Upstream 107_DeferredSlashCommandIndex, renumbered (see upstreamMigrationIds.ts).
  [185, "DeferredSlashCommandIndex", () => import("./Migrations/107_DeferredSlashCommandIndex.ts")],
  // Upstream 108_AgentFeedback, renumbered (see upstreamMigrationIds.ts).
  [186, "AgentFeedback", () => import("./Migrations/108_AgentFeedback.ts")],
  // Upstream 109_IssueTrackerAccounts, renumbered (see upstreamMigrationIds.ts).
  [187, "IssueTrackerAccounts", () => import("./Migrations/109_IssueTrackerAccounts.ts")],
  // Upstream 110_Workflows, renumbered (see upstreamMigrationIds.ts).
  [188, "Workflows", () => import("./Migrations/110_Workflows.ts")],
  // Upstream 111_SupersededRunAttemptIndex, renumbered (see upstreamMigrationIds.ts).
  [189, "SupersededRunAttemptIndex", () => import("./Migrations/111_SupersededRunAttemptIndex.ts")],
  // Upstream 112_LayoutCommandApprovals, renumbered (see upstreamMigrationIds.ts).
  [190, "LayoutCommandApprovals", () => import("./Migrations/112_LayoutCommandApprovals.ts")],
  // Upstream 113_WorkflowSkippedRuns, renumbered (see upstreamMigrationIds.ts).
  [191, "WorkflowSkippedRuns", () => import("./Migrations/113_WorkflowSkippedRuns.ts")],
  // Upstream 114_WorkflowRunIndexes, renumbered (see upstreamMigrationIds.ts).
  [192, "WorkflowRunIndexes", () => import("./Migrations/114_WorkflowRunIndexes.ts")],
  // Upstream 115_WorkflowRunTags, renumbered (see upstreamMigrationIds.ts).
  [193, "WorkflowRunTags", () => import("./Migrations/115_WorkflowRunTags.ts")],
  // Upstream 116_ForkHistoryMembership, renumbered (see upstreamMigrationIds.ts).
  [194, "ForkHistoryMembership", () => import("./Migrations/116_ForkHistoryMembership.ts")],
  // Upstream 117_WorkflowMailSender, renumbered (see upstreamMigrationIds.ts).
  [195, "WorkflowMailSender", () => import("./Migrations/117_WorkflowMailSender.ts")],
  // Upstream 118_WorkflowPools, renumbered (see upstreamMigrationIds.ts).
  [196, "WorkflowPools", () => import("./Migrations/118_WorkflowPools.ts")],
  // Upstream 119_WorkflowRunSubject, renumbered (see upstreamMigrationIds.ts).
  [197, "WorkflowRunSubject", () => import("./Migrations/119_WorkflowRunSubject.ts")],
  // Upstream 120_PeerLinkReachabilityErrors, renumbered (see upstreamMigrationIds.ts).
  [
    198,
    "PeerLinkReachabilityErrors",
    () => import("./Migrations/120_PeerLinkReachabilityErrors.ts"),
  ],
  // Upstream 121_AgentFeedbackErrorCode, renumbered (see upstreamMigrationIds.ts).
  [199, "AgentFeedbackErrorCode", () => import("./Migrations/121_AgentFeedbackErrorCode.ts")],
  // Upstream 122_WorkflowOpenedRunReceipts, renumbered (see upstreamMigrationIds.ts).
  [200, "WorkflowOpenedRunReceipts", () => import("./Migrations/122_WorkflowOpenedRunReceipts.ts")],
  // Upstream 123_WorkflowRunTagIndex, renumbered (see upstreamMigrationIds.ts).
  [201, "WorkflowRunTagIndex", () => import("./Migrations/123_WorkflowRunTagIndex.ts")],
  // Upstream 124_PullRequestThreadIndex, renumbered (see upstreamMigrationIds.ts).
  [202, "PullRequestThreadIndex", () => import("./Migrations/124_PullRequestThreadIndex.ts")],
  // Upstream 125_WorkflowRunReferenceLookup, renumbered (see upstreamMigrationIds.ts).
  [
    203,
    "WorkflowRunReferenceLookup",
    () => import("./Migrations/125_WorkflowRunReferenceLookup.ts"),
  ],
  // Upstream 126_ScheduledTaskPendingOutcome, renumbered (see upstreamMigrationIds.ts).
  [
    204,
    "ScheduledTaskPendingOutcome",
    () => import("./Migrations/126_ScheduledTaskPendingOutcome.ts"),
  ],
  // Upstream 127_ScheduledRunPromptIndex, renumbered (see upstreamMigrationIds.ts).
  [205, "ScheduledRunPromptIndex", () => import("./Migrations/127_ScheduledRunPromptIndex.ts")],
  // Upstream 128_RunRestartContinuationIndex, renumbered (see upstreamMigrationIds.ts).
  [
    206,
    "RunRestartContinuationIndex",
    () => import("./Migrations/128_RunRestartContinuationIndex.ts"),
  ],
  // Upstream 129_PendingSettleScripts, renumbered (see upstreamMigrationIds.ts).
  [207, "PendingSettleScripts", () => import("./Migrations/129_PendingSettleScripts.ts")],
  // Upstream 130_CleanMessageSearchIndex, renumbered (see upstreamMigrationIds.ts).
  [208, "CleanMessageSearchIndex", () => import("./Migrations/130_CleanMessageSearchIndex.ts")],
  // Upstream 131_WorkflowRunResultPreviews, renumbered (see upstreamMigrationIds.ts).
  [209, "WorkflowRunResultPreviews", () => import("./Migrations/131_WorkflowRunResultPreviews.ts")],
  // Upstream 134_RefreshLinkLabelSearchText, renumbered (see upstreamMigrationIds.ts).
  [
    210,
    "RefreshLinkLabelSearchText",
    () => import("./Migrations/134_RefreshLinkLabelSearchText.ts"),
  ],
  // Upstream 135_ScheduledTaskGateScript, renumbered (see upstreamMigrationIds.ts).
  [211, "ScheduledTaskGateScript", () => import("./Migrations/135_ScheduledTaskGateScript.ts")],
  // Upstream 136_DropUnusedNodeAndTurnItemIndexes, renumbered (see upstreamMigrationIds.ts).
  [
    212,
    "DropUnusedNodeAndTurnItemIndexes",
    () => import("./Migrations/136_DropUnusedNodeAndTurnItemIndexes.ts"),
  ],
  // Upstream 137_EffectClaimIndex, renumbered (see upstreamMigrationIds.ts).
  [213, "EffectClaimIndex", () => import("./Migrations/137_EffectClaimIndex.ts")],
  // Upstream 138_ActiveShellIndexDelegatedFrom, renumbered (see upstreamMigrationIds.ts).
  [
    214,
    "ActiveShellIndexDelegatedFrom",
    () => import("./Migrations/138_ActiveShellIndexDelegatedFrom.ts"),
  ],
  // Upstream 139_TurnItemFoldPlanningIndexes, renumbered (see upstreamMigrationIds.ts).
  [
    215,
    "TurnItemFoldPlanningIndexes",
    () => import("./Migrations/139_TurnItemFoldPlanningIndexes.ts"),
  ],
  // Upstream 140_LimitRecoveryWakeIndex, renumbered (see upstreamMigrationIds.ts).
  [216, "LimitRecoveryWakeIndex", () => import("./Migrations/140_LimitRecoveryWakeIndex.ts")],
  // Upstream 141_PendingHandoffIndex, renumbered (see upstreamMigrationIds.ts).
  [217, "PendingHandoffIndex", () => import("./Migrations/141_PendingHandoffIndex.ts")],
  // Upstream 142_ThreadWorktreeLookupIndex, renumbered (see upstreamMigrationIds.ts).
  [218, "ThreadWorktreeLookupIndex", () => import("./Migrations/142_ThreadWorktreeLookupIndex.ts")],
  // Upstream 143_IssueThreadIndex, renumbered (see upstreamMigrationIds.ts).
  [219, "IssueThreadIndex", () => import("./Migrations/143_IssueThreadIndex.ts")],
  // Upstream 144_ScheduledTaskSendMode, renumbered (see upstreamMigrationIds.ts).
  [220, "ScheduledTaskSendMode", () => import("./Migrations/144_ScheduledTaskSendMode.ts")],
  // Upstream 145_SubagentResultTransferIndex, renumbered (see upstreamMigrationIds.ts).
  [
    221,
    "SubagentResultTransferIndex",
    () => import("./Migrations/145_SubagentResultTransferIndex.ts"),
  ],
  // Upstream 146_EffectOutboxPruneIndex, renumbered (see upstreamMigrationIds.ts).
  [222, "EffectOutboxPruneIndex", () => import("./Migrations/146_EffectOutboxPruneIndex.ts")],
  // Upstream 147_WorkflowStepThreadIndex, renumbered (see upstreamMigrationIds.ts).
  [223, "WorkflowStepThreadIndex", () => import("./Migrations/147_WorkflowStepThreadIndex.ts")],
  // Upstream 148_HomeWidgets, renumbered (see upstreamMigrationIds.ts).
  [224, "HomeWidgets", () => import("./Migrations/148_HomeWidgets.ts")],
  // Upstream 149_HomeWidgetInlineWorkOutput, renumbered (see upstreamMigrationIds.ts).
  [
    225,
    "HomeWidgetInlineWorkOutput",
    () => import("./Migrations/149_HomeWidgetInlineWorkOutput.ts"),
  ],
  // Upstream 150_ActiveThreadGroupIndex, renumbered (see upstreamMigrationIds.ts).
  [226, "ActiveThreadGroupIndex", () => import("./Migrations/150_ActiveThreadGroupIndex.ts")],
  // Upstream 151_WebhookTaskDueIndex, renumbered (see upstreamMigrationIds.ts).
  [227, "WebhookTaskDueIndex", () => import("./Migrations/151_WebhookTaskDueIndex.ts")],
  // Upstream 152_GuestShareLookupIndex, renumbered (see upstreamMigrationIds.ts).
  [228, "GuestShareLookupIndex", () => import("./Migrations/152_GuestShareLookupIndex.ts")],
  // Upstream 153_RunUpdatedEventIndex, renumbered (see upstreamMigrationIds.ts).
  [229, "RunUpdatedEventIndex", () => import("./Migrations/153_RunUpdatedEventIndex.ts")],
  // Upstream 154_WorkflowRunsByWorkflowIndex, renumbered (see upstreamMigrationIds.ts).
  [
    230,
    "WorkflowRunsByWorkflowIndex",
    () => import("./Migrations/154_WorkflowRunsByWorkflowIndex.ts"),
  ],
  // Upstream 155_WorkflowExpiryIndexes, renumbered (see upstreamMigrationIds.ts).
  [231, "WorkflowExpiryIndexes", () => import("./Migrations/155_WorkflowExpiryIndexes.ts")],
  // Upstream 156_WorkflowRunningStepIndex, renumbered (see upstreamMigrationIds.ts).
  [232, "WorkflowRunningStepIndex", () => import("./Migrations/156_WorkflowRunningStepIndex.ts")],
  // Upstream 157_FreshContextRunIndex, renumbered (see upstreamMigrationIds.ts).
  [233, "FreshContextRunIndex", () => import("./Migrations/157_FreshContextRunIndex.ts")],
  // Upstream 158_WorkflowRunsParentWaitIndex, renumbered (see upstreamMigrationIds.ts).
  [
    234,
    "WorkflowRunsParentWaitIndex",
    () => import("./Migrations/158_WorkflowRunsParentWaitIndex.ts"),
  ],
  // Upstream 159_LiveRunForkIndex, renumbered (see upstreamMigrationIds.ts).
  [235, "LiveRunForkIndex", () => import("./Migrations/159_LiveRunForkIndex.ts")],
  // Upstream 160_ProjectSettledThreadsIndex, renumbered (see upstreamMigrationIds.ts).
  [
    236,
    "ProjectSettledThreadsIndex",
    () => import("./Migrations/160_ProjectSettledThreadsIndex.ts"),
  ],
  // Upstream 161_TimelineHistoryReadIndexes, renumbered (see upstreamMigrationIds.ts).
  [
    237,
    "TimelineHistoryReadIndexes",
    () => import("./Migrations/161_TimelineHistoryReadIndexes.ts"),
  ],
  // Upstream 162_LegacyCommandReceiptsIndex, renumbered (see upstreamMigrationIds.ts).
  [
    238,
    "LegacyCommandReceiptsIndex",
    () => import("./Migrations/162_LegacyCommandReceiptsIndex.ts"),
  ],
  // Upstream 163_ThreadMessageCjkSearch, renumbered (see upstreamMigrationIds.ts).
  [239, "ThreadMessageCjkSearch", () => import("./Migrations/163_ThreadMessageCjkSearch.ts")],
  // Upstream 164_ProviderThreadNativeIdIndex, renumbered (see upstreamMigrationIds.ts).
  [
    240,
    "ProviderThreadNativeIdIndex",
    () => import("./Migrations/164_ProviderThreadNativeIdIndex.ts"),
  ],
  // Upstream 165_ProviderTurnUsageIndex, renumbered (see upstreamMigrationIds.ts).
  [241, "ProviderTurnUsageIndex", () => import("./Migrations/165_ProviderTurnUsageIndex.ts")],
  // Upstream 166_PendingMergeBackTransferIndex, renumbered (see upstreamMigrationIds.ts).
  [
    242,
    "PendingMergeBackTransferIndex",
    () => import("./Migrations/166_PendingMergeBackTransferIndex.ts"),
  ],
  // Upstream 167_RemoteDelegatedTaskIndex, renumbered (see upstreamMigrationIds.ts).
  [243, "RemoteDelegatedTaskIndex", () => import("./Migrations/167_RemoteDelegatedTaskIndex.ts")],
  // Upstream 168_TurnPlanningIndexes, renumbered (see upstreamMigrationIds.ts).
  [244, "TurnPlanningIndexes", () => import("./Migrations/168_TurnPlanningIndexes.ts")],
  // Upstream 169_LiveWindowReadIndexes, renumbered (see upstreamMigrationIds.ts).
  [245, "LiveWindowReadIndexes", () => import("./Migrations/169_LiveWindowReadIndexes.ts")],
  // Upstream 170_TaskFolderBaseBranch, renumbered (see upstreamMigrationIds.ts).
  [246, "TaskFolderBaseBranch", () => import("./Migrations/170_TaskFolderBaseBranch.ts")],
  // Upstream 171_DeletedThreadWorktreeIndex, renumbered (see upstreamMigrationIds.ts).
  [
    247,
    "DeletedThreadWorktreeIndex",
    () => import("./Migrations/171_DeletedThreadWorktreeIndex.ts"),
  ],
  // Upstream 172_PullRequestWatchCandidateIndex, renumbered (see upstreamMigrationIds.ts).
  [
    248,
    "PullRequestWatchCandidateIndex",
    () => import("./Migrations/172_PullRequestWatchCandidateIndex.ts"),
  ],
  // Upstream 173_RemoteResultIndex, renumbered (see upstreamMigrationIds.ts).
  [249, "RemoteResultIndex", () => import("./Migrations/173_RemoteResultIndex.ts")],
  // Upstream 174_DeletedThreadIndex, renumbered (see upstreamMigrationIds.ts).
  [250, "DeletedThreadIndex", () => import("./Migrations/174_DeletedThreadIndex.ts")],
  // Upstream 175_RunProviderInstanceIndex, renumbered (see upstreamMigrationIds.ts).
  [251, "RunProviderInstanceIndex", () => import("./Migrations/175_RunProviderInstanceIndex.ts")],
  // Upstream 176_WorkflowStepThreadIndexes, renumbered (see upstreamMigrationIds.ts).
  [252, "WorkflowStepThreadIndexes", () => import("./Migrations/176_WorkflowStepThreadIndexes.ts")],
  // Upstream 177_ProviderAutoUpdateReleases, renumbered (see upstreamMigrationIds.ts).
  [
    253,
    "ProviderAutoUpdateReleases",
    () => import("./Migrations/177_ProviderAutoUpdateReleases.ts"),
  ],
  // Upstream 178_ScheduledTaskCreatedFrom, renumbered (see upstreamMigrationIds.ts).
  [254, "ScheduledTaskCreatedFrom", () => import("./Migrations/178_ScheduledTaskCreatedFrom.ts")],
  // Upstream 179_ContextHandoffWindowIndex, renumbered (see upstreamMigrationIds.ts).
  [255, "ContextHandoffWindowIndex", () => import("./Migrations/179_ContextHandoffWindowIndex.ts")],
  // Upstream 180_ScopedMessageSearchThreadTriggers, renumbered (see upstreamMigrationIds.ts).
  [
    256,
    "ScopedMessageSearchThreadTriggers",
    () => import("./Migrations/180_ScopedMessageSearchThreadTriggers.ts"),
  ],
  // Upstream 181_RefreshEscapeSearchText, renumbered (see upstreamMigrationIds.ts).
  [257, "RefreshEscapeSearchText", () => import("./Migrations/181_RefreshEscapeSearchText.ts")],
  // Upstream 182_WorkflowStepMessage, renumbered (see upstreamMigrationIds.ts).
  [258, "WorkflowStepMessage", () => import("./Migrations/182_WorkflowStepMessage.ts")],
  // Upstream 183_DeletedThreadCleanupClaims, renumbered (see upstreamMigrationIds.ts).
  [
    259,
    "DeletedThreadCleanupClaims",
    () => import("./Migrations/183_DeletedThreadCleanupClaims.ts"),
  ],
  // Upstream 184_LatestAuthoredMessageIndex, renumbered (see upstreamMigrationIds.ts).
  [
    260,
    "LatestAuthoredMessageIndex",
    () => import("./Migrations/184_LatestAuthoredMessageIndex.ts"),
  ],
  // Upstream 185_FewerEventIndexWrites, renumbered (see upstreamMigrationIds.ts).
  [261, "FewerEventIndexWrites", () => import("./Migrations/185_FewerEventIndexWrites.ts")],
  // Upstream 186_ResumingMessageIndex, renumbered (see upstreamMigrationIds.ts).
  [262, "ResumingMessageIndex", () => import("./Migrations/186_ResumingMessageIndex.ts")],
  // Upstream 187_RunningNativeSubagentIndex, renumbered (see upstreamMigrationIds.ts).
  [
    263,
    "RunningNativeSubagentIndex",
    () => import("./Migrations/187_RunningNativeSubagentIndex.ts"),
  ],
  // Upstream 188_RefreshMultilineInlineCodeSearchText, renumbered (see upstreamMigrationIds.ts).
  [
    264,
    "RefreshMultilineInlineCodeSearchText",
    () => import("./Migrations/188_RefreshMultilineInlineCodeSearchText.ts"),
  ],
  // Upstream 189_SharedSessionSubagentIndexes, renumbered (see upstreamMigrationIds.ts).
  [
    265,
    "SharedSessionSubagentIndexes",
    () => import("./Migrations/189_SharedSessionSubagentIndexes.ts"),
  ],
  // Upstream 190_LaunchNotices, renumbered (see upstreamMigrationIds.ts).
  [266, "LaunchNotices", () => import("./Migrations/190_LaunchNotices.ts")],
  // Ids are contiguous. The migrator runs only ids above the latest applied
  // one, so every new migration (ours or upstream's) takes the next free id;
  // never deploy a gap. Upstream migrations keep their file name and are
  // recorded in upstreamMigrationIds.ts. Migrations.registry.test.ts enforces this.
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

// Startup screens warn before steps that scan or rewrite every turn item, event, or message.
// hbots ids: upstream's list (60, 62, 64, 66, 68, 69, 72, 73, 81, 82, 85, 86, 88, 92, 94, 95, 99,
// 130, 133, 134, 139, 149, 153, 161, 163, 165, 168, 181, 184, 185, 186, 188) mapped through UPSTREAM_MIGRATION_IDS.
const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([
  120, 122, 123, 125, 127, 128, 131, 132, 149, 150, 153, 154, 156, 167, 171, 174, 175, 178, 208,
  210, 215, 225, 229, 237, 239, 241, 244, 257, 260, 261, 262, 264,
]);

// The newest migration that can outlast the fixed 30-minute deadline of older service launchers on
// a large database. Under one, a remote update refuses a large database with it pending. Move this
// to a newer migration that rebuilds indexes over every turn item, event, or message.
// hbots id of upstream 139_TurnItemFoldPlanningIndexes.
export const LATEST_DEADLINE_BREAKING_MIGRATION_ID = 215;

// Node accounts for the process's cgroup limit. Leave room for the WAL and other allocations.
export const migrationPrefetchBytes = (availableBytes: number) => Math.floor(availableBytes * 0.75);

// SQLite skips overflow pages during index builds, defeating filesystem read-ahead.
// Closing another descriptor here would drop SQLite's POSIX locks. Only a child opens the file.
const migrationPrefetch = Effect.fn("migrationPrefetch")(
  function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin" && platform !== "linux") return;
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    if (Option.isNone(spawner)) return;
    const sql = yield* SqlClient.SqlClient;
    const [db] = yield* sql<{ file: string; bytes: number }>`
      SELECT file, page_count * page_size AS bytes
      FROM pragma_database_list, pragma_page_count, pragma_page_size
      WHERE name = 'main'
    `;
    const MiB = 1024 * 1024;
    if (!db?.file || db.bytes < 128 * MiB) return;
    const readCommand = (skip: number, count: number) =>
      ChildProcess.make(
        "/bin/dd",
        [`if=${db.file}`, "of=/dev/null", `bs=${MiB}`, `skip=${skip}`, `count=${count}`],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          ...(platform === "linux" ? { forceKillAfter: "2 seconds" } : {}),
        },
      );

    if (platform === "darwin") {
      const totalMemory = yield* HostProcess.TotalMemoryBytes;
      yield* spawner.value.spawn(readCommand(0, Math.floor(totalMemory() / 2 / MiB)));
      return;
    }

    const available = yield* HostProcess.AvailableMemoryBytes;
    const count = Math.min(
      Math.ceil(db.bytes / (4 * MiB)),
      Math.floor(migrationPrefetchBytes(available()) / (4 * MiB)),
    );
    if (count < 1) return;
    // exitCode scopes each child to its read so a failure stops the other readers before migrations run.
    const read = Effect.fn("Migrations.readRange")(function* (skip: number) {
      const code = yield* spawner.value.exitCode(readCommand(skip, count));
      if (code !== 0) return yield* Effect.fail(code);
    });
    return Effect.forEach([0, count, 2 * count, 3 * count], read, {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.ignore);
  },
  Effect.catch(() => Effect.undefined),
);

const makeMigrationLoader = (throughId?: number): Migrator.Loader<never> =>
  Effect.succeed(
    migrationEntries
      .filter(([id]) => throughId === undefined || id <= throughId)
      .map(([id, name, load]) => [id, name, Effect.promise(load)] as const),
  );

// The first id that is not in a v1 database's history (upstream's 055_OrchestrationV2 is our
// 115); v1 divergences below it are expected and are logged, but skipping a V2 migration is refused.
const FIRST_V2_MIGRATION_ID = 115;
const manifestNames = new Map<number, string>(migrationManifest);
export const BUILD_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));
type MigrationRow = { readonly id: number; readonly name: string };

// A track switch is safe only when this build knows the recorded V2 history. Older
// databases can have site-local migrations before V2, so those remain warnings.
export function checkMigrationHistory(
  recorded: ReadonlyArray<MigrationRow>,
  throughId = BUILD_MIGRATION_HEAD,
) {
  // hbots hold `binary-rollback-unknown-migrations` (keep_ours, 1.68.0): upstream refuses a
  // database that recorded a migration this build does not know (335a33ed708). hbots rolls a
  // failed release back by binary only, onto a database the newer release already migrated, so
  // the older build must start on it: unknown later ids are logged as divergent, never refused.
  // Our migrations are additive, so an older build ignores the newer tables and columns.

  // Preview ids move before the migrator skips everything up to the highest recorded id.
  const history =
    throughId < FIRST_V2_MIGRATION_ID ? recorded : reconciledV2PreviewHistory(recorded);
  if (history === null) {
    return {
      reason:
        "Cannot upgrade V2 preview with unexpected later migrations. Start the build that wrote this database.",
    };
  }
  const latest = history.at(-1)?.id ?? 0;
  const names = new Map(history.map(({ id, name }) => [id, name]));
  for (const [id, name] of migrationManifest) {
    if (id < FIRST_V2_MIGRATION_ID || id > latest || id > throughId) continue;
    const actual = names.get(id);
    if (actual !== name) {
      return {
        reason: `This database's migration history would skip ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      };
    }
  }
  return { history, latest, preview: history !== recorded };
}

export const checkMigrations = Effect.fn("checkMigrations")(function* (
  throughId?: number,
  options?: {
    /**
     * hbots hold `binary-rollback-unknown-migrations`: startup only warns about migrations this
     * build does not know, but an offline repair rewrites the file, so it still refuses them.
     */
    readonly refuseUnknown?: boolean;
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return { latest: 0, preview: false };
  const recorded = yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  const result = checkMigrationHistory(recorded, throughId);
  if (result.reason !== undefined) {
    return yield* new Migrator.MigrationError({ kind: "BadState", message: result.reason });
  }
  if (options?.refuseUnknown === true) {
    const unknown = result.history.filter(
      ({ id }) => !manifestNames.has(id) && id > BUILD_MIGRATION_HEAD,
    );
    if (unknown.length > 0) {
      return yield* new Migrator.MigrationError({
        kind: "BadState",
        message: `This database recorded migrations this build does not know (${unknown
          .map(({ id, name }) => `${id}_${name}`)
          .join(", ")}). Repair it with the build that wrote it.`,
      });
    }
  }
  const divergent = result.history.flatMap(({ id, name }) => {
    const expected = manifestNames.get(id);
    if (expected === undefined) return [`${id}:${name} (unknown to this build)`];
    return expected === name ? [] : [`${id}:${name} (this build: ${expected})`];
  });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }
  return { latest: result.latest, preview: result.preview };
});

export const isDatabaseBusy = (cause: unknown) =>
  SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError";

// Closing a writer can checkpoint a WAL left by a crashed server, even without a single write.
export const checkDatabaseFile = Effect.fn("checkDatabaseFile")(function* (
  filename: string,
  options?: {
    readonly writerWorker?: boolean;
    readonly refuseUnknown?: boolean;
    readonly sqliteClientLayer?: typeof NodeSqliteClient.layer;
  },
) {
  const clientLayer = options?.sqliteClientLayer ?? NodeSqliteClient.layer;
  yield* checkMigrations(undefined, { refuseUnknown: options?.refuseUnknown === true }).pipe(
    Effect.provide(
      clientLayer({
        ...(options?.writerWorker === undefined ? {} : { writerWorker: options.writerWorker }),
        filename,
        readonly: true,
      }),
    ),
  );
});

const run = Migrator.make({});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const { latest: latestRecordedId, preview } = yield* checkMigrations(toMigrationInclusive);
  // The desktop waits past its readiness budget until the finished line follows this one.
  if (preview || latestRecordedId < (toMigrationInclusive ?? BUILD_MIGRATION_HEAD)) {
    yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  }
  const previewMigrations = preview ? yield* reconcileV2PreviewMigration() : [];
  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  const executedMigrations: Array<readonly [id: number, name: string]> = [...previewMigrations];
  yield* Effect.gen(function* () {
    const prefetch =
      latestRecordedId > 0 &&
      pending.some(([id]) => id === 215 || id === 225 || id === 229 || id === 261) // upstream 139, 149, 153, 185
        ? yield* migrationPrefetch()
        : undefined;
    for (const [index, [id, name]] of pending.entries()) {
      const step = {
        current: index + 1,
        total: pending.length,
        ...(LONG_MIGRATION_IDS.has(id) || (index === 0 && prefetch) ? { long: true } : {}),
      };
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, step);
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(formatDatabaseMigrationProgress(step)).pipe(
          Effect.annotateLogs({
            migration: `${id}_${name}`,
            progress: `${index + 1} of ${pending.length}`,
          }),
        );
      }
      if (index === 0 && prefetch) yield* prefetch;
      executedMigrations.push(...(yield* run({ loader: makeMigrationLoader(id) })));
    }
  }).pipe(
    Effect.scoped,
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  return executedMigrations;
});
