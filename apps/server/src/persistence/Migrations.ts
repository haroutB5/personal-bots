/**
 * Migration runner with an inline loader.
 *
 * Uses Migrator.make with fromRecord to define migrations inline.
 * All migrations are statically imported - no dynamic file system loading.
 *
 * `runMigrations` is called by the SQLite persistence layer at startup, so the
 * schema is always up to date before the application starts.
 */

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Option from "effect/Option";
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

// Import all migrations statically
import Migration0001 from "./Migrations/001_OrchestrationEvents.ts";
import Migration0002 from "./Migrations/002_OrchestrationCommandReceipts.ts";
import Migration0003 from "./Migrations/003_CheckpointDiffBlobs.ts";
import Migration0004 from "./Migrations/004_ProviderSessionRuntime.ts";
import Migration0005 from "./Migrations/005_Projections.ts";
import Migration0006 from "./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts";
import Migration0007 from "./Migrations/007_ProjectionThreadMessageAttachments.ts";
import Migration0008 from "./Migrations/008_ProjectionThreadActivitySequence.ts";
import Migration0009 from "./Migrations/009_ProviderSessionRuntimeMode.ts";
import Migration0010 from "./Migrations/010_ProjectionThreadsRuntimeMode.ts";
import Migration0011 from "./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts";
import Migration0012 from "./Migrations/012_ProjectionThreadsInteractionMode.ts";
import Migration0013 from "./Migrations/013_ProjectionThreadProposedPlans.ts";
import Migration0014 from "./Migrations/014_ProjectionThreadProposedPlanImplementation.ts";
import Migration0015 from "./Migrations/015_ProjectionTurnsSourceProposedPlan.ts";
import Migration0016 from "./Migrations/016_CanonicalizeModelSelections.ts";
import Migration0017 from "./Migrations/017_ProjectionThreadsArchivedAt.ts";
import Migration0018 from "./Migrations/018_ProjectionThreadsArchivedAtIndex.ts";
import Migration0019 from "./Migrations/019_ProjectionSnapshotLookupIndexes.ts";
import Migration0020 from "./Migrations/020_AuthAccessManagement.ts";
import Migration0021 from "./Migrations/021_AuthSessionClientMetadata.ts";
import Migration0022 from "./Migrations/022_AuthSessionLastConnectedAt.ts";
import Migration0023 from "./Migrations/023_ProjectionThreadShellSummary.ts";
import Migration0024 from "./Migrations/024_BackfillProjectionThreadShellSummary.ts";
import Migration0025 from "./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts";
import Migration0026 from "./Migrations/026_CanonicalizeModelSelectionOptions.ts";
import Migration0027 from "./Migrations/027_ProviderSessionRuntimeInstanceId.ts";
import Migration0028 from "./Migrations/028_ProjectionThreadSessionInstanceId.ts";
import Migration0029 from "./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts";
import Migration0030 from "./Migrations/030_ProjectionThreadShellArchiveIndexes.ts";
import Migration0031 from "./Migrations/031_AuthAuthorizationScopes.ts";
import Migration0032 from "./Migrations/032_AuthPairingProofKeyThumbprint.ts";
import Migration0033 from "./Migrations/033_ProjectionThreadsSettled.ts";
import Migration0034 from "./Migrations/034_ProjectionThreadsSnoozed.ts";
import Migration0035 from "./Migrations/035_ProjectionThreadTitleRegeneration.ts";
import Migration0036 from "./Migrations/036_ProjectionThreadsPinned.ts";
import Migration0037 from "./Migrations/037_ProjectionTurnsKeysetIndex.ts";
import Migration0038 from "./Migrations/038_ProjectionThreadsPinOrderKey.ts";
import Migration0039 from "./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts";
import Migration0040 from "./Migrations/040_ProjectionProjectFaviconPath.ts";
import Migration0041 from "./Migrations/041_AuthSessionClientConnection.ts";
import Migration0042 from "./Migrations/042_ProjectionThreadLinkedPullRequest.ts";
import Migration0043 from "./Migrations/043_ProjectionThreadsUnsettledAt.ts";
import Migration0044 from "./Migrations/044_ClearAutomaticProjectModelDefaults.ts";
import Migration0045 from "./Migrations/045_ProjectionProjectsAutoPull.ts";
import Migration0046 from "./Migrations/046_RepairAutomaticSettlementTimestamps.ts";
import Migration0047 from "./Migrations/047_ProjectionProjectIcon.ts";
import Migration0048 from "./Migrations/048_ProjectionThreadBranchPullRequest.ts";
import Migration0049 from "./Migrations/049_ProjectionThreadsActiveOrderKey.ts";
import Migration0050 from "./Migrations/050_ProjectionThreadPullRequests.ts";
import Migration0051 from "./Migrations/051_ProjectionThreadMessageContext.ts";
import Migration0052 from "./Migrations/052_PersonalBots.ts";
import Migration0053 from "./Migrations/053_PersonalTasks.ts";
import Migration0054 from "./Migrations/054_PersonalSecretRequests.ts";
import Migration0055 from "./Migrations/055_PersonalBotTitle.ts";
import Migration0056 from "./Migrations/056_PersonalBrowserLeases.ts";
import Migration0057 from "./Migrations/057_PersonalRoutines.ts";
import Migration0058 from "./Migrations/058_PersonalMemory.ts";
import Migration0059 from "./Migrations/059_PersonalNotifications.ts";
import Migration0060 from "./Migrations/060_ProjectionThreadSessionProviderRetry.ts";
import Migration0061 from "./Migrations/061_PersonalHotPathIndexes.ts";
import Migration0062 from "./Migrations/062_PersonalBrowserRestoreUrl.ts";
import Migration0063 from "./Migrations/063_PersonalLogins.ts";
import Migration0064 from "./Migrations/064_PersonalRoutineEventTriggers.ts";
import Migration0065 from "./Migrations/065_PersonalBrowserProtection.ts";
import Migration0066 from "./Migrations/066_DropPersonalLoginGrants.ts";
// Upstream T3 Code migrations, appended at our next free id. The id map lives in
// ./upstreamMigrationIds.ts; the file keeps upstream's name so later merges stay clean.
import MigrationUpstream0052 from "./Migrations/052_ProjectionThreadTitleState.ts";
import Migration0068 from "./Migrations/068_PersonalLoginSensitive.ts";
import Migration0069 from "./Migrations/069_PersonalBotTeams.ts";
import Migration0070 from "./Migrations/070_PersonalGroups.ts";
import Migration0071 from "./Migrations/071_PersonalGroupVerdict.ts";
import Migration0072 from "./Migrations/072_PersonalConnections.ts";
import Migration0073 from "./Migrations/073_PersonalConnectionApprovals.ts";
import Migration0074 from "./Migrations/074_PersonalCreateAppRuns.ts";
import Migration0075 from "./Migrations/075_PersonalWhatsApp.ts";
import Migration0076 from "./Migrations/076_PersonalConnectionApprovalsWhatsApp.ts";
import Migration0077 from "./Migrations/077_PersonalSensitiveExposures.ts";
import Migration0078 from "./Migrations/078_PersonalBotMemoryAutoSave.ts";
import Migration0079 from "./Migrations/079_PersonalRoutineDelivery.ts";
import Migration0080 from "./Migrations/080_PersonalBotNotificationMute.ts";
import Migration0081 from "./Migrations/081_PersonalRoutineThread.ts";
import Migration0084 from "./Migrations/084_PersonalChatResumes.ts";
import Migration0085 from "./Migrations/085_PersonalTaskChatAutoArchive.ts";
import Migration0086 from "./Migrations/086_PersonalGroupLimitResumes.ts";
import Migration0087 from "./Migrations/087_PersonalLeadBotActions.ts";
import Migration0088 from "./Migrations/088_PersonalLeadBotConfirmations.ts";
import Migration0089 from "./Migrations/089_PersonalLoginRequests.ts";
import Migration0090 from "./Migrations/090_PersonalBrowserLoginOrigins.ts";
import Migration0091 from "./Migrations/091_PersonalMemorySupersede.ts";
import Migration0092 from "./Migrations/092_PersonalMemoryTidySnapshots.ts";
import Migration0093 from "./Migrations/093_PersonalMemoryApps.ts";
import Migration0094 from "./Migrations/094_PersonalMemoryContextAndWorkRecords.ts";
import Migration0095 from "./Migrations/095_PersonalMemoryFeedbackCleanup.ts";
import Migration0096 from "./Migrations/096_PersonalMemoryTidyUndo.ts";
import Migration0097 from "./Migrations/097_ProjectionThreadActivityKindIndex.ts";
import Migration0098 from "./Migrations/098_PersonalRoutineNotifyMode.ts";
import Migration0099 from "./Migrations/099_PersonalBotHidePreviews.ts";
import Migration0100 from "./Migrations/100_PersonalChatPinSnoozeUnread.ts";
import Migration0101 from "./Migrations/101_PersonalModelFallback.ts";
import Migration0102 from "./Migrations/102_PersonalSecretBrokering.ts";
import Migration0103 from "./Migrations/103_PersonalSecretPlacement.ts";
import Migration0104 from "./Migrations/104_PersonalMemoryEvidence.ts";
import Migration0105 from "./Migrations/105_ProjectionThreadMessagesRoleIndex.ts";
import Migration0106 from "./Migrations/106_StalePendingTurnStartCleanup.ts";
import Migration0107 from "./Migrations/107_FreezeLookupIndexes.ts";
import Migration0108 from "./Migrations/108_PersonalBotModelSchedule.ts";
import Migration0109 from "./Migrations/109_PersonalVoiceCalls.ts";
import Migration0110 from "./Migrations/110_PersonalVoiceCallLeases.ts";
import Migration0111 from "./Migrations/111_PersonalVoiceCallSummary.ts";
import Migration0112 from "./Migrations/112_ProviderSessionHistory.ts";
import Migration0113 from "./Migrations/113_LinuxPathRewrite.ts";
import Migration0114 from "./Migrations/114_LinuxInstructionPaths.ts";
import Migration0140 from "./Migrations/140_PersonalThreadRetry.ts";
import Migration0141 from "./Migrations/141_PersonalNoticeChunks.ts";
import Migration0142 from "./Migrations/142_PersonalThreadTitleState.ts";
import Migration0143 from "./Migrations/143_PersonalFcmTokens.ts";
import Migration0144 from "./Migrations/144_PersonalPhoneCommands.ts";
import Migration0145 from "./Migrations/145_PersonalPushSubscriptionSession.ts";
import Migration0146 from "./Migrations/146_PersonalSensitiveSites.ts";
import Migration0147 from "./Migrations/147_PersonalBotPinOrder.ts";
import Migration0148 from "./Migrations/148_OrchestrationV2CommandReadIndexes.ts";
import Migration0158 from "./Migrations/158_PersonalProjects.ts";
import Migration0159 from "./Migrations/159_PersonalProjectsWhyHistory.ts";
import Migration0161 from "./Migrations/161_PersonalEmailConnections.ts";
import Migration0162 from "./Migrations/162_PersonalMemorySupersededByIndex.ts";
import Migration0163 from "./Migrations/163_PersonalMemoryEmbeddings.ts";
import Migration0164 from "./Migrations/164_PersonalExternalMcpServers.ts";
import Migration0165 from "./Migrations/165_PersonalEcoMode.ts";
import MigrationUpstream0053 from "./Migrations/053_PullRequestFilesViewed.ts";
import MigrationUpstream0054 from "./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts";
import MigrationUpstream0055 from "./Migrations/055_OrchestrationV2.ts";
import MigrationUpstream0056 from "./Migrations/056_RemoveRedundantProjectionIndexes.ts";
import MigrationUpstream0057 from "./Migrations/057_ScheduledTaskWebhooks.ts";
import MigrationUpstream0058 from "./Migrations/058_WebhookRelayDeliveries.ts";
import MigrationUpstream0059 from "./Migrations/059_McpAppModelContext.ts";
import MigrationUpstream0060 from "./Migrations/060_ThreadSnapshotWindowIndexes.ts";
import MigrationUpstream0061 from "./Migrations/061_PullRequestReviewGuides.ts";
import MigrationUpstream0062 from "./Migrations/062_ThreadFailureLookupIndex.ts";
import MigrationUpstream0063 from "./Migrations/063_DropUnusedV1Projections.ts";
import MigrationUpstream0064 from "./Migrations/064_CanonicalizeThreadPullRequestLinks.ts";
import MigrationUpstream0065 from "./Migrations/065_CodexUsageNativeTurnIndex.ts";
import MigrationUpstream0066 from "./Migrations/066_RepairClientSettlementTimestamps.ts";
import MigrationUpstream0067 from "./Migrations/067_WebhookDedupe.ts";
import MigrationUpstream0068 from "./Migrations/068_ShellStopRequestIndex.ts";
import MigrationUpstream0069 from "./Migrations/069_ThreadMessageSearch.ts";
import MigrationUpstream0070 from "./Migrations/070_PeerLinks.ts";
import MigrationUpstream0071 from "./Migrations/071_PeerLinkFence.ts";
import MigrationUpstream0072 from "./Migrations/072_WaitingLinkRequestIndex.ts";
import MigrationUpstream0073 from "./Migrations/073_ActiveTurnItemIndexes.ts";
import MigrationUpstream0074 from "./Migrations/074_ExcludeAttachmentPlaceholdersFromSearch.ts";
import MigrationUpstream0075 from "./Migrations/075_SubagentDeliveryState.ts";
import MigrationUpstream0076 from "./Migrations/076_ProjectionProjectsPinArchive.ts";
import MigrationUpstream0077 from "./Migrations/077_RepairBooleanSettledOverride.ts";
import MigrationUpstream0078 from "./Migrations/078_DropOrchestrationEventCorrelationIndex.ts";
import MigrationUpstream0079 from "./Migrations/079_DelegatedRecoveryIndexes.ts";
import MigrationUpstream0080 from "./Migrations/080_ScheduledTaskThreadMode.ts";
import MigrationUpstream0081 from "./Migrations/081_ProjectionMessageSearchText.ts";
import MigrationUpstream0082 from "./Migrations/082_TurnItemConversationIndex.ts";
import MigrationUpstream0083 from "./Migrations/083_CommandReadIndexes.ts";
import MigrationUpstream0084 from "./Migrations/084_LastExecutedRunIndex.ts";
import MigrationUpstream0085 from "./Migrations/085_TurnItemCounts.ts";
import MigrationUpstream0086 from "./Migrations/086_QueuedTurnInputIndex.ts";
import MigrationUpstream0087 from "./Migrations/087_ProjectionProjectsCustomTitle.ts";
import MigrationUpstream0088 from "./Migrations/088_TurnItemTypeStatusIndex.ts";
import MigrationUpstream0089 from "./Migrations/089_ShellThreadReadIndexes.ts";
import MigrationUpstream0093 from "./Migrations/093_ProviderTurnAttemptIndex.ts";
import MigrationUpstream0094 from "./Migrations/094_TurnItemMessageOrdinalIndex.ts";
import MigrationUpstream0098 from "./Migrations/098_ActiveShellIndexIndexes.ts";
import MigrationUpstream0100 from "./Migrations/100_TurnStartReadIndexes.ts";
import MigrationUpstream0132 from "./Migrations/132_DropCommandReceiptSequenceIndex.ts";
import MigrationUpstream0133 from "./Migrations/133_StripStoredToolOutputImageBytes.ts";
import MigrationUpstream0090 from "./Migrations/090_AuthConnectDevices.ts";
import MigrationUpstream0091 from "./Migrations/091_AuthConnectDeniedRequests.ts";
import MigrationUpstream0092 from "./Migrations/092_QueuedTurnInputIndexJsonValid.ts";
import MigrationUpstream0095 from "./Migrations/095_TurnItemInlineWorkOutput.ts";
import MigrationUpstream0096 from "./Migrations/096_RepairStaleTitleRegeneration.ts";
import MigrationUpstream0097 from "./Migrations/097_IssueTrackerBindings.ts";
import MigrationUpstream0099 from "./Migrations/099_BackgroundRecoveryIndexes.ts";
import MigrationUpstream0101 from "./Migrations/101_DelegatedTaskReadIndexes.ts";
import MigrationUpstream0102 from "./Migrations/102_ThreadItemCounts.ts";
import MigrationUpstream0103 from "./Migrations/103_IssueTrackerAdditionalScopes.ts";
import MigrationUpstream0104 from "./Migrations/104_ProjectionProjectsTrackedFolders.ts";
import MigrationUpstream0105 from "./Migrations/105_TaskFolders.ts";
import MigrationUpstream0106 from "./Migrations/106_WorktreePathKeyIndex.ts";
import MigrationUpstream0107 from "./Migrations/107_DeferredSlashCommandIndex.ts";
import MigrationUpstream0108 from "./Migrations/108_AgentFeedback.ts";
import MigrationUpstream0109 from "./Migrations/109_IssueTrackerAccounts.ts";
import MigrationUpstream0110 from "./Migrations/110_Workflows.ts";
import MigrationUpstream0111 from "./Migrations/111_SupersededRunAttemptIndex.ts";
import MigrationUpstream0112 from "./Migrations/112_LayoutCommandApprovals.ts";
import MigrationUpstream0113 from "./Migrations/113_WorkflowSkippedRuns.ts";
import MigrationUpstream0114 from "./Migrations/114_WorkflowRunIndexes.ts";
import MigrationUpstream0115 from "./Migrations/115_WorkflowRunTags.ts";
import MigrationUpstream0116 from "./Migrations/116_ForkHistoryMembership.ts";
import MigrationUpstream0117 from "./Migrations/117_WorkflowMailSender.ts";
import MigrationUpstream0118 from "./Migrations/118_WorkflowPools.ts";
import MigrationUpstream0119 from "./Migrations/119_WorkflowRunSubject.ts";
import MigrationUpstream0120 from "./Migrations/120_PeerLinkReachabilityErrors.ts";
import MigrationUpstream0121 from "./Migrations/121_AgentFeedbackErrorCode.ts";
import MigrationUpstream0122 from "./Migrations/122_WorkflowOpenedRunReceipts.ts";
import MigrationUpstream0123 from "./Migrations/123_WorkflowRunTagIndex.ts";
import MigrationUpstream0124 from "./Migrations/124_PullRequestThreadIndex.ts";
import MigrationUpstream0125 from "./Migrations/125_WorkflowRunReferenceLookup.ts";
import MigrationUpstream0126 from "./Migrations/126_ScheduledTaskPendingOutcome.ts";
import MigrationUpstream0127 from "./Migrations/127_ScheduledRunPromptIndex.ts";
import MigrationUpstream0128 from "./Migrations/128_RunRestartContinuationIndex.ts";
import MigrationUpstream0129 from "./Migrations/129_PendingSettleScripts.ts";
import MigrationUpstream0130 from "./Migrations/130_CleanMessageSearchIndex.ts";
import MigrationUpstream0131 from "./Migrations/131_WorkflowRunResultPreviews.ts";
import MigrationUpstream0134 from "./Migrations/134_RefreshLinkLabelSearchText.ts";
import MigrationUpstream0135 from "./Migrations/135_ScheduledTaskGateScript.ts";
import MigrationUpstream0136 from "./Migrations/136_DropUnusedNodeAndTurnItemIndexes.ts";
import MigrationUpstream0137 from "./Migrations/137_EffectClaimIndex.ts";
import MigrationUpstream0138 from "./Migrations/138_ActiveShellIndexDelegatedFrom.ts";
import MigrationUpstream0139 from "./Migrations/139_TurnItemFoldPlanningIndexes.ts";
import MigrationUpstream0140 from "./Migrations/140_LimitRecoveryWakeIndex.ts";
import MigrationUpstream0141 from "./Migrations/141_PendingHandoffIndex.ts";
import MigrationUpstream0142 from "./Migrations/142_ThreadWorktreeLookupIndex.ts";
import MigrationUpstream0143 from "./Migrations/143_IssueThreadIndex.ts";
import MigrationUpstream0144 from "./Migrations/144_ScheduledTaskSendMode.ts";
import MigrationUpstream0145 from "./Migrations/145_SubagentResultTransferIndex.ts";
import MigrationUpstream0146 from "./Migrations/146_EffectOutboxPruneIndex.ts";
import MigrationUpstream0147 from "./Migrations/147_WorkflowStepThreadIndex.ts";
import MigrationUpstream0148 from "./Migrations/148_HomeWidgets.ts";
import MigrationUpstream0149 from "./Migrations/149_HomeWidgetInlineWorkOutput.ts";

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
  [1, "OrchestrationEvents", Migration0001],
  [2, "OrchestrationCommandReceipts", Migration0002],
  [3, "CheckpointDiffBlobs", Migration0003],
  [4, "ProviderSessionRuntime", Migration0004],
  [5, "Projections", Migration0005],
  [6, "ProjectionThreadSessionRuntimeModeColumns", Migration0006],
  [7, "ProjectionThreadMessageAttachments", Migration0007],
  [8, "ProjectionThreadActivitySequence", Migration0008],
  [9, "ProviderSessionRuntimeMode", Migration0009],
  [10, "ProjectionThreadsRuntimeMode", Migration0010],
  [11, "OrchestrationThreadCreatedRuntimeMode", Migration0011],
  [12, "ProjectionThreadsInteractionMode", Migration0012],
  [13, "ProjectionThreadProposedPlans", Migration0013],
  [14, "ProjectionThreadProposedPlanImplementation", Migration0014],
  [15, "ProjectionTurnsSourceProposedPlan", Migration0015],
  [16, "CanonicalizeModelSelections", Migration0016],
  [17, "ProjectionThreadsArchivedAt", Migration0017],
  [18, "ProjectionThreadsArchivedAtIndex", Migration0018],
  [19, "ProjectionSnapshotLookupIndexes", Migration0019],
  [20, "AuthAccessManagement", Migration0020],
  [21, "AuthSessionClientMetadata", Migration0021],
  [22, "AuthSessionLastConnectedAt", Migration0022],
  [23, "ProjectionThreadShellSummary", Migration0023],
  [24, "BackfillProjectionThreadShellSummary", Migration0024],
  [25, "CleanupInvalidProjectionPendingApprovals", Migration0025],
  [26, "CanonicalizeModelSelectionOptions", Migration0026],
  [27, "ProviderSessionRuntimeInstanceId", Migration0027],
  [28, "ProjectionThreadSessionInstanceId", Migration0028],
  [29, "ProjectionThreadDetailOrderingIndexes", Migration0029],
  [30, "ProjectionThreadShellArchiveIndexes", Migration0030],
  [31, "AuthAuthorizationScopes", Migration0031],
  [32, "AuthPairingProofKeyThumbprint", Migration0032],
  [33, "ProjectionThreadsSettled", Migration0033],
  [34, "ProjectionThreadsSnoozed", Migration0034],
  [35, "ProjectionThreadTitleRegeneration", Migration0035],
  [36, "ProjectionThreadsPinned", Migration0036],
  [37, "ProjectionTurnsKeysetIndex", Migration0037],
  [38, "ProjectionThreadsPinOrderKey", Migration0038],
  [39, "ProjectionProjectsDefaultThreadEnvMode", Migration0039],
  [40, "ProjectionProjectFaviconPath", Migration0040],
  [41, "AuthSessionClientConnection", Migration0041],
  [42, "ProjectionThreadLinkedPullRequest", Migration0042],
  [43, "ProjectionThreadsUnsettledAt", Migration0043],
  [44, "ClearAutomaticProjectModelDefaults", Migration0044],
  [45, "ProjectionProjectsAutoPull", Migration0045],
  [46, "RepairAutomaticSettlementTimestamps", Migration0046],
  [47, "ProjectionProjectIcon", Migration0047],
  [48, "ProjectionThreadBranchPullRequest", Migration0048],
  [49, "ProjectionThreadsActiveOrderKey", Migration0049],
  [50, "ProjectionThreadPullRequests", Migration0050],
  [51, "ProjectionThreadMessageContext", Migration0051],
  [52, "PersonalBots", Migration0052],
  [53, "PersonalTasks", Migration0053],
  [54, "PersonalSecretRequests", Migration0054],
  [55, "PersonalBotTitle", Migration0055],
  [56, "PersonalBrowserLeases", Migration0056],
  [57, "PersonalRoutines", Migration0057],
  [58, "PersonalMemory", Migration0058],
  [59, "PersonalNotifications", Migration0059],
  [60, "ProjectionThreadSessionProviderRetry", Migration0060],
  [61, "PersonalHotPathIndexes", Migration0061],
  [62, "PersonalBrowserRestoreUrl", Migration0062],
  [63, "PersonalLogins", Migration0063],
  [64, "PersonalRoutineEventTriggers", Migration0064],
  [65, "PersonalBrowserProtection", Migration0065],
  [66, "DropPersonalLoginGrants", Migration0066],
  // Upstream 052_ProjectionThreadTitleState, renumbered (see upstreamMigrationIds.ts).
  [67, "ProjectionThreadTitleState", MigrationUpstream0052],
  [68, "PersonalLoginSensitive", Migration0068],
  [69, "PersonalBotTeams", Migration0069],
  [70, "PersonalGroups", Migration0070],
  [71, "PersonalGroupVerdict", Migration0071],
  [72, "PersonalConnections", Migration0072],
  [73, "PersonalConnectionApprovals", Migration0073],
  [74, "PersonalCreateAppRuns", Migration0074],
  [75, "PersonalWhatsApp", Migration0075],
  [76, "PersonalConnectionApprovalsWhatsApp", Migration0076],
  [77, "PersonalSensitiveExposures", Migration0077],
  [78, "PersonalBotMemoryAutoSave", Migration0078],
  [79, "PersonalRoutineDelivery", Migration0079],
  [80, "PersonalBotNotificationMute", Migration0080],
  [81, "PersonalRoutineThread", Migration0081],
  // Upstream 053_PullRequestFilesViewed, renumbered (see upstreamMigrationIds.ts).
  [82, "PullRequestFilesViewed", MigrationUpstream0053],
  // Upstream 054_ProjectionThreadsAutoSettleDisabledAt, renumbered (see upstreamMigrationIds.ts).
  [83, "ProjectionThreadsAutoSettleDisabledAt", MigrationUpstream0054],
  [84, "PersonalChatResumes", Migration0084],
  [85, "PersonalTaskChatAutoArchive", Migration0085],
  [86, "PersonalGroupLimitResumes", Migration0086],
  [87, "PersonalLeadBotActions", Migration0087],
  [88, "PersonalLeadBotConfirmations", Migration0088],
  [89, "PersonalLoginRequests", Migration0089],
  [90, "PersonalBrowserLoginOrigins", Migration0090],
  [91, "PersonalMemorySupersede", Migration0091],
  [92, "PersonalMemoryTidySnapshots", Migration0092],
  [93, "PersonalMemoryApps", Migration0093],
  [94, "PersonalMemoryContextAndWorkRecords", Migration0094],
  [95, "PersonalMemoryFeedbackCleanup", Migration0095],
  [96, "PersonalMemoryTidyUndo", Migration0096],
  [97, "ProjectionThreadActivityKindIndex", Migration0097],
  [98, "PersonalRoutineNotifyMode", Migration0098],
  [99, "PersonalBotHidePreviews", Migration0099],
  [100, "PersonalChatPinSnoozeUnread", Migration0100],
  [101, "PersonalModelFallback", Migration0101],
  [102, "PersonalSecretBrokering", Migration0102],
  [103, "PersonalSecretPlacement", Migration0103],
  [104, "PersonalMemoryEvidence", Migration0104],
  [105, "ProjectionThreadMessagesRoleIndex", Migration0105],
  [106, "StalePendingTurnStartCleanup", Migration0106],
  [107, "FreezeLookupIndexes", Migration0107],
  [108, "PersonalBotModelSchedule", Migration0108],
  [109, "PersonalVoiceCalls", Migration0109],
  [110, "PersonalVoiceCallLeases", Migration0110],
  [111, "PersonalVoiceCallSummary", Migration0111],
  [112, "ProviderSessionHistory", Migration0112],
  [113, "LinuxPathRewrite", Migration0113],
  [114, "LinuxInstructionPaths", Migration0114],
  // Upstream 055_OrchestrationV2, renumbered (see upstreamMigrationIds.ts).
  [115, "OrchestrationV2", MigrationUpstream0055],
  // Upstream 056_RemoveRedundantProjectionIndexes, renumbered (see upstreamMigrationIds.ts).
  [116, "RemoveRedundantProjectionIndexes", MigrationUpstream0056],
  // Upstream 057_ScheduledTaskWebhooks, renumbered (see upstreamMigrationIds.ts).
  [117, "ScheduledTaskWebhooks", MigrationUpstream0057],
  // Upstream 058_WebhookRelayDeliveries, renumbered (see upstreamMigrationIds.ts).
  [118, "WebhookRelayDeliveries", MigrationUpstream0058],
  // Upstream 059_McpAppModelContext, renumbered (see upstreamMigrationIds.ts).
  [119, "McpAppModelContext", MigrationUpstream0059],
  // Upstream 060_ThreadSnapshotWindowIndexes, renumbered (see upstreamMigrationIds.ts).
  [120, "ThreadSnapshotWindowIndexes", MigrationUpstream0060],
  // Upstream 061_PullRequestReviewGuides, renumbered (see upstreamMigrationIds.ts).
  [121, "PullRequestReviewGuides", MigrationUpstream0061],
  // Upstream 062_ThreadFailureLookupIndex, renumbered (see upstreamMigrationIds.ts).
  [122, "ThreadFailureLookupIndex", MigrationUpstream0062],
  // Upstream 064_CanonicalizeThreadPullRequestLinks, renumbered (see upstreamMigrationIds.ts).
  [123, "CanonicalizeThreadPullRequestLinks", MigrationUpstream0064],
  // Upstream 065_CodexUsageNativeTurnIndex, renumbered (see upstreamMigrationIds.ts).
  [124, "CodexUsageNativeTurnIndex", MigrationUpstream0065],
  // Upstream 066_RepairClientSettlementTimestamps, renumbered (see upstreamMigrationIds.ts).
  [125, "RepairClientSettlementTimestamps", MigrationUpstream0066],
  // Upstream 067_WebhookDedupe, renumbered (see upstreamMigrationIds.ts).
  [126, "WebhookDedupe", MigrationUpstream0067],
  // Upstream 068_ShellStopRequestIndex, renumbered (see upstreamMigrationIds.ts).
  [127, "ShellStopRequestIndex", MigrationUpstream0068],
  // Upstream 069_ThreadMessageSearch, renumbered (see upstreamMigrationIds.ts).
  [128, "ThreadMessageSearch", MigrationUpstream0069],
  // Upstream 070_PeerLinks, renumbered (see upstreamMigrationIds.ts).
  [129, "PeerLinks", MigrationUpstream0070],
  // Upstream 071_PeerLinkFence, renumbered (see upstreamMigrationIds.ts).
  [130, "PeerLinkFence", MigrationUpstream0071],
  // Upstream 072_WaitingLinkRequestIndex, renumbered (see upstreamMigrationIds.ts).
  [131, "WaitingLinkRequestIndex", MigrationUpstream0072],
  // Upstream 073_ActiveTurnItemIndexes, renumbered (see upstreamMigrationIds.ts).
  [132, "ActiveTurnItemIndexes", MigrationUpstream0073],
  // Upstream 074_ExcludeAttachmentPlaceholdersFromSearch, renumbered (see upstreamMigrationIds.ts).
  [133, "ExcludeAttachmentPlaceholdersFromSearch", MigrationUpstream0074],
  // Upstream 075_SubagentDeliveryState, renumbered (see upstreamMigrationIds.ts).
  [134, "SubagentDeliveryState", MigrationUpstream0075],
  // Upstream 076_ProjectionProjectsPinArchive, renumbered (see upstreamMigrationIds.ts).
  [135, "ProjectionProjectsPinArchive", MigrationUpstream0076],
  // Upstream 077_RepairBooleanSettledOverride, renumbered (see upstreamMigrationIds.ts).
  [136, "RepairBooleanSettledOverride", MigrationUpstream0077],
  // Upstream 078_DropOrchestrationEventCorrelationIndex, renumbered (see upstreamMigrationIds.ts).
  [137, "DropOrchestrationEventCorrelationIndex", MigrationUpstream0078],
  // Upstream 079_DelegatedRecoveryIndexes, renumbered (see upstreamMigrationIds.ts).
  [138, "DelegatedRecoveryIndexes", MigrationUpstream0079],
  // Upstream 080_ScheduledTaskThreadMode, renumbered (see upstreamMigrationIds.ts).
  [139, "ScheduledTaskThreadMode", MigrationUpstream0080],
  [140, "PersonalThreadRetry", Migration0140],
  [141, "PersonalNoticeChunks", Migration0141],
  [142, "PersonalThreadTitleState", Migration0142],
  [143, "PersonalFcmTokens", Migration0143],
  [144, "PersonalPhoneCommands", Migration0144],
  [145, "PersonalPushSubscriptionSession", Migration0145],
  [146, "PersonalSensitiveSites", Migration0146],
  [147, "PersonalBotPinOrder", Migration0147],
  [148, "OrchestrationV2CommandReadIndexes", Migration0148],
  // Upstream 081_ProjectionMessageSearchText, renumbered (see upstreamMigrationIds.ts).
  [149, "ProjectionMessageSearchText", MigrationUpstream0081],
  // Upstream 082_TurnItemConversationIndex, renumbered (see upstreamMigrationIds.ts).
  [150, "TurnItemConversationIndex", MigrationUpstream0082],
  // Upstream 083_CommandReadIndexes, renumbered (see upstreamMigrationIds.ts).
  [151, "CommandReadIndexes", MigrationUpstream0083],
  // Upstream 084_LastExecutedRunIndex, renumbered (see upstreamMigrationIds.ts).
  [152, "LastExecutedRunIndex", MigrationUpstream0084],
  // Upstream 085_TurnItemCounts, renumbered (see upstreamMigrationIds.ts).
  [153, "TurnItemCounts", MigrationUpstream0085],
  // Upstream 086_QueuedTurnInputIndex, renumbered (see upstreamMigrationIds.ts).
  [154, "QueuedTurnInputIndex", MigrationUpstream0086],
  // Upstream 087_ProjectionProjectsCustomTitle, renumbered (see upstreamMigrationIds.ts).
  [155, "ProjectionProjectsCustomTitle", MigrationUpstream0087],
  // Upstream 088_TurnItemTypeStatusIndex, renumbered (see upstreamMigrationIds.ts).
  [156, "TurnItemTypeStatusIndex", MigrationUpstream0088],
  // Upstream 089_ShellThreadReadIndexes, renumbered (see upstreamMigrationIds.ts).
  [157, "ShellThreadReadIndexes", MigrationUpstream0089],
  [158, "PersonalProjects", Migration0158],
  [159, "PersonalProjectsWhyHistory", Migration0159],
  // Upstream 063_DropUnusedV1Projections, renumbered (see upstreamMigrationIds.ts).
  [160, "DropUnusedV1Projections", MigrationUpstream0063],
  [161, "PersonalEmailConnections", Migration0161],
  [162, "PersonalMemorySupersededByIndex", Migration0162],
  [163, "PersonalMemoryEmbeddings", Migration0163],
  [164, "PersonalExternalMcpServers", Migration0164],
  [165, "PersonalEcoMode", Migration0165],
  // Upstream 093_ProviderTurnAttemptIndex, renumbered (see upstreamMigrationIds.ts).
  [166, "ProviderTurnAttemptIndex", MigrationUpstream0093],
  // Upstream 094_TurnItemMessageOrdinalIndex, renumbered (see upstreamMigrationIds.ts).
  [167, "TurnItemMessageOrdinalIndex", MigrationUpstream0094],
  // Upstream 098_ActiveShellIndexIndexes, renumbered (see upstreamMigrationIds.ts).
  [168, "ActiveShellIndexIndexes", MigrationUpstream0098],
  // Upstream 100_TurnStartReadIndexes, renumbered (see upstreamMigrationIds.ts).
  [169, "TurnStartReadIndexes", MigrationUpstream0100],
  // Upstream 132_DropCommandReceiptSequenceIndex, renumbered (see upstreamMigrationIds.ts).
  [170, "DropCommandReceiptSequenceIndex", MigrationUpstream0132],
  // Upstream 133_StripStoredToolOutputImageBytes, renumbered (see upstreamMigrationIds.ts).
  [171, "StripStoredToolOutputImageBytes", MigrationUpstream0133],
  // Upstream 090_AuthConnectDevices, renumbered (see upstreamMigrationIds.ts).
  [172, "AuthConnectDevices", MigrationUpstream0090],
  // Upstream 091_AuthConnectDeniedRequests, renumbered (see upstreamMigrationIds.ts).
  [173, "AuthConnectDeniedRequests", MigrationUpstream0091],
  // Upstream 092_QueuedTurnInputIndexJsonValid, renumbered (see upstreamMigrationIds.ts).
  [174, "QueuedTurnInputIndexJsonValid", MigrationUpstream0092],
  // Upstream 095_TurnItemInlineWorkOutput, renumbered (see upstreamMigrationIds.ts).
  [175, "TurnItemInlineWorkOutput", MigrationUpstream0095],
  // Upstream 096_RepairStaleTitleRegeneration, renumbered (see upstreamMigrationIds.ts).
  [176, "RepairStaleTitleRegeneration", MigrationUpstream0096],
  // Upstream 097_IssueTrackerBindings, renumbered (see upstreamMigrationIds.ts).
  [177, "IssueTrackerBindings", MigrationUpstream0097],
  // Upstream 099_BackgroundRecoveryIndexes, renumbered (see upstreamMigrationIds.ts).
  [178, "BackgroundRecoveryIndexes", MigrationUpstream0099],
  // Upstream 101_DelegatedTaskReadIndexes, renumbered (see upstreamMigrationIds.ts).
  [179, "DelegatedTaskReadIndexes", MigrationUpstream0101],
  // Upstream 102_ThreadItemCounts, renumbered (see upstreamMigrationIds.ts).
  [180, "ThreadItemCounts", MigrationUpstream0102],
  // Upstream 103_IssueTrackerAdditionalScopes, renumbered (see upstreamMigrationIds.ts).
  [181, "IssueTrackerAdditionalScopes", MigrationUpstream0103],
  // Upstream 104_ProjectionProjectsTrackedFolders, renumbered (see upstreamMigrationIds.ts).
  [182, "ProjectionProjectsTrackedFolders", MigrationUpstream0104],
  // Upstream 105_TaskFolders, renumbered (see upstreamMigrationIds.ts).
  [183, "TaskFolders", MigrationUpstream0105],
  // Upstream 106_WorktreePathKeyIndex, renumbered (see upstreamMigrationIds.ts).
  [184, "WorktreePathKeyIndex", MigrationUpstream0106],
  // Upstream 107_DeferredSlashCommandIndex, renumbered (see upstreamMigrationIds.ts).
  [185, "DeferredSlashCommandIndex", MigrationUpstream0107],
  // Upstream 108_AgentFeedback, renumbered (see upstreamMigrationIds.ts).
  [186, "AgentFeedback", MigrationUpstream0108],
  // Upstream 109_IssueTrackerAccounts, renumbered (see upstreamMigrationIds.ts).
  [187, "IssueTrackerAccounts", MigrationUpstream0109],
  // Upstream 110_Workflows, renumbered (see upstreamMigrationIds.ts).
  [188, "Workflows", MigrationUpstream0110],
  // Upstream 111_SupersededRunAttemptIndex, renumbered (see upstreamMigrationIds.ts).
  [189, "SupersededRunAttemptIndex", MigrationUpstream0111],
  // Upstream 112_LayoutCommandApprovals, renumbered (see upstreamMigrationIds.ts).
  [190, "LayoutCommandApprovals", MigrationUpstream0112],
  // Upstream 113_WorkflowSkippedRuns, renumbered (see upstreamMigrationIds.ts).
  [191, "WorkflowSkippedRuns", MigrationUpstream0113],
  // Upstream 114_WorkflowRunIndexes, renumbered (see upstreamMigrationIds.ts).
  [192, "WorkflowRunIndexes", MigrationUpstream0114],
  // Upstream 115_WorkflowRunTags, renumbered (see upstreamMigrationIds.ts).
  [193, "WorkflowRunTags", MigrationUpstream0115],
  // Upstream 116_ForkHistoryMembership, renumbered (see upstreamMigrationIds.ts).
  [194, "ForkHistoryMembership", MigrationUpstream0116],
  // Upstream 117_WorkflowMailSender, renumbered (see upstreamMigrationIds.ts).
  [195, "WorkflowMailSender", MigrationUpstream0117],
  // Upstream 118_WorkflowPools, renumbered (see upstreamMigrationIds.ts).
  [196, "WorkflowPools", MigrationUpstream0118],
  // Upstream 119_WorkflowRunSubject, renumbered (see upstreamMigrationIds.ts).
  [197, "WorkflowRunSubject", MigrationUpstream0119],
  // Upstream 120_PeerLinkReachabilityErrors, renumbered (see upstreamMigrationIds.ts).
  [198, "PeerLinkReachabilityErrors", MigrationUpstream0120],
  // Upstream 121_AgentFeedbackErrorCode, renumbered (see upstreamMigrationIds.ts).
  [199, "AgentFeedbackErrorCode", MigrationUpstream0121],
  // Upstream 122_WorkflowOpenedRunReceipts, renumbered (see upstreamMigrationIds.ts).
  [200, "WorkflowOpenedRunReceipts", MigrationUpstream0122],
  // Upstream 123_WorkflowRunTagIndex, renumbered (see upstreamMigrationIds.ts).
  [201, "WorkflowRunTagIndex", MigrationUpstream0123],
  // Upstream 124_PullRequestThreadIndex, renumbered (see upstreamMigrationIds.ts).
  [202, "PullRequestThreadIndex", MigrationUpstream0124],
  // Upstream 125_WorkflowRunReferenceLookup, renumbered (see upstreamMigrationIds.ts).
  [203, "WorkflowRunReferenceLookup", MigrationUpstream0125],
  // Upstream 126_ScheduledTaskPendingOutcome, renumbered (see upstreamMigrationIds.ts).
  [204, "ScheduledTaskPendingOutcome", MigrationUpstream0126],
  // Upstream 127_ScheduledRunPromptIndex, renumbered (see upstreamMigrationIds.ts).
  [205, "ScheduledRunPromptIndex", MigrationUpstream0127],
  // Upstream 128_RunRestartContinuationIndex, renumbered (see upstreamMigrationIds.ts).
  [206, "RunRestartContinuationIndex", MigrationUpstream0128],
  // Upstream 129_PendingSettleScripts, renumbered (see upstreamMigrationIds.ts).
  [207, "PendingSettleScripts", MigrationUpstream0129],
  // Upstream 130_CleanMessageSearchIndex, renumbered (see upstreamMigrationIds.ts).
  [208, "CleanMessageSearchIndex", MigrationUpstream0130],
  // Upstream 131_WorkflowRunResultPreviews, renumbered (see upstreamMigrationIds.ts).
  [209, "WorkflowRunResultPreviews", MigrationUpstream0131],
  // Upstream 134_RefreshLinkLabelSearchText, renumbered (see upstreamMigrationIds.ts).
  [210, "RefreshLinkLabelSearchText", MigrationUpstream0134],
  // Upstream 135_ScheduledTaskGateScript, renumbered (see upstreamMigrationIds.ts).
  [211, "ScheduledTaskGateScript", MigrationUpstream0135],
  // Upstream 136_DropUnusedNodeAndTurnItemIndexes, renumbered (see upstreamMigrationIds.ts).
  [212, "DropUnusedNodeAndTurnItemIndexes", MigrationUpstream0136],
  // Upstream 137_EffectClaimIndex, renumbered (see upstreamMigrationIds.ts).
  [213, "EffectClaimIndex", MigrationUpstream0137],
  // Upstream 138_ActiveShellIndexDelegatedFrom, renumbered (see upstreamMigrationIds.ts).
  [214, "ActiveShellIndexDelegatedFrom", MigrationUpstream0138],
  // Upstream 139_TurnItemFoldPlanningIndexes, renumbered (see upstreamMigrationIds.ts).
  [215, "TurnItemFoldPlanningIndexes", MigrationUpstream0139],
  // Upstream 140_LimitRecoveryWakeIndex, renumbered (see upstreamMigrationIds.ts).
  [216, "LimitRecoveryWakeIndex", MigrationUpstream0140],
  // Upstream 141_PendingHandoffIndex, renumbered (see upstreamMigrationIds.ts).
  [217, "PendingHandoffIndex", MigrationUpstream0141],
  // Upstream 142_ThreadWorktreeLookupIndex, renumbered (see upstreamMigrationIds.ts).
  [218, "ThreadWorktreeLookupIndex", MigrationUpstream0142],
  // Upstream 143_IssueThreadIndex, renumbered (see upstreamMigrationIds.ts).
  [219, "IssueThreadIndex", MigrationUpstream0143],
  // Upstream 144_ScheduledTaskSendMode, renumbered (see upstreamMigrationIds.ts).
  [220, "ScheduledTaskSendMode", MigrationUpstream0144],
  // Upstream 145_SubagentResultTransferIndex, renumbered (see upstreamMigrationIds.ts).
  [221, "SubagentResultTransferIndex", MigrationUpstream0145],
  // Upstream 146_EffectOutboxPruneIndex, renumbered (see upstreamMigrationIds.ts).
  [222, "EffectOutboxPruneIndex", MigrationUpstream0146],
  // Upstream 147_WorkflowStepThreadIndex, renumbered (see upstreamMigrationIds.ts).
  [223, "WorkflowStepThreadIndex", MigrationUpstream0147],
  // Upstream 148_HomeWidgets, renumbered (see upstreamMigrationIds.ts).
  [224, "HomeWidgets", MigrationUpstream0148],
  // Upstream 149_HomeWidgetInlineWorkOutput, renumbered (see upstreamMigrationIds.ts).
  [225, "HomeWidgetInlineWorkOutput", MigrationUpstream0149],
  // Ids are contiguous. The migrator runs only ids above the latest applied
  // one, so every new migration (ours or upstream's) takes the next free id;
  // never deploy a gap. Upstream migrations keep their file name and are
  // recorded in upstreamMigrationIds.ts. Migrations.registry.test.ts enforces this.
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

// Each of these scans or rewrites every turn item, event, or message: 139 took 38s on a 10 GB
// database while the rest took milliseconds. Startup screens warn before these, so tag new ones.
// hbots ids: upstream's list (60, 62, 64, 66, 68, 69, 72, 73, 81, 82, 85, 86, 88, 92, 94, 95, 99,
// 130, 133, 134, 139, 149) mapped through UPSTREAM_MIGRATION_IDS.
const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([
  120, 122, 123, 125, 127, 128, 131, 132, 149, 150, 153, 154, 156, 167, 171, 174, 175, 178, 208,
  210, 215, 225,
]);

const makeMigrationLoader = (throughId?: number) =>
  Migrator.fromRecord(
    Object.fromEntries(
      migrationEntries
        .filter(([id]) => throughId === undefined || id <= throughId)
        .map(([id, name, migration]) => [`${id}_${name}`, migration]),
    ),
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
    for (const [index, [id, name]] of pending.entries()) {
      const step = {
        current: index + 1,
        total: pending.length,
        ...(LONG_MIGRATION_IDS.has(id) ? { long: true } : {}),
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
      executedMigrations.push(...(yield* run({ loader: makeMigrationLoader(id) })));
    }
  }).pipe(
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  return executedMigrations;
});
