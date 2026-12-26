# 1.68.19: catch-up with T3 Code nightly 6805 (26 Dec), on top of 1.68.18

Branch `sync/nightly-6805` from `2f343cd2658` (personal-bots/main). Merged by hand on 26 Dec 2026 (merge commit `dc7e590e397`, second parent `54edf6af83e`, tag `v0.1.18-nightly.20261226.6805`), prepared by Opuser for Opusito's review. **Staged, not released: Harout has not approved the ship yet.**

- Release `fdda2e6c1678`, rollback `8fdad96f402d` (live 1.68.18).
- Schema migration 257 -> 261: 4.1 s on a 2.70 GB copy of the live database. The runner backs the database up before it migrates.
- Track: full (new APK).

## What changes for Harout

449 upstream commits: 346 fixes, 58 speed changes, 24 features. The phone app looks and works the same. What reaches him is mostly the server:

- Claude: a command that finishes after a new message starts no longer shows as failed, a failed turn shows Claude Code's own reason, and background agents keep reporting after an API error.
- Antigravity: a blank answer no longer ends the turn without a word.
- Codex: Stop also ends helpers that are still working, and streamed text survives a message sent in the middle of an answer.
- Scheduled jobs keep running after the clock was briefly ahead, and follow a time zone change without a restart.
- A new chat's first message is kept when the server stops while preparing it.
- A failed save on a full disk keeps the old file. Deleting a chat with gigabytes of tool output no longer crashes the server.
- Less database work when long chats are stopped, steered or handed over. Not measured on hbots.

In the web app only (parked here): a redesigned provider settings page with Update all, a Wrapped 2026 gift button in the sidebar with a `/wrapped` page, and GitHub Copilot in the provider list, switched off.

## Kept as today

| Upstream change                                                              | What we do                                                                                           | Record                                          |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Storage cleanup deletes node_modules in worktrees it keeps for local changes | Off. A kept worktree is not touched at all. The code is taken and sits behind one constant           | held `cleanup-frees-packages-in-kept-worktrees` |
| GitHub Copilot as a built-in provider                                        | Taken, off by default. Its adapter does not pass a bot's instructions, and the coverage test says so | `botInstructionCoverage.test.ts`                |
| Upstream's guidance text and new agent tools for bots                        | Off. Bots see the same 88 tools; the list is 2 bytes shorter                                         | `agentContextBudget.json`                       |
| `idx_orch_events_stream_sequence` dropped                                    | Kept for this release, because 1.68.18 reads through it after a rollback                             | migration 261                                   |

The 13 earlier entries in `scripts/personal/sync/held-upstream.json` were checked one by one and still hold. `node-pty-beta` is out of date: main and the live release already use `^1.2.0-beta.15`.

## Risky conflicts

- **Adapters** (`ClaudeAdapter.ts`, `CodexAdapter.ts`, ACP, OpenCode): both sides kept. Saved rules, bot instructions and our Claude auto-decline are wired in the same places as before.
- **Database**: upstream migrations 182 to 185 are ours 258 to 261. 261 adds the partial command_id index and keeps the stream index. `rollback16818Reads.test.ts` proves that 1.68.18's two event reads still use an index.
- **MCP exposure**: gateway hold only. No new tool reaches a bot; `t3_submit_output` stays hidden.
- **Device sessions**: a bot closing a device with nothing open gets upstream's clearer error; automatic closes stay silent.
- **Effect 4.2.2** with its patches; `tar` in `apps/server` stays 8.1.12.

## Checks

- **Typecheck** server, web, hbots-mobile, personal-client: 0 errors. Lint clean on the changed files.
- **Migration rehearsal**: 142 tables, all row counts unchanged except the migration list itself (257 -> 261), integrity ok. `dev-team/qa/hbots-16819-sync/row-counts.log`, `rehearse.log`.
- **Upgrade and rollback on a copy** (`upgrade.mjs`): 1.68.19 opens 7 of 7 existing chats and answers in 2 with the saved rules in the prompt. Then 1.68.18 opens the migrated copy and answers too. No ERROR line. One check fails on the live 1.68.18 step before the upgrade (it expects one usage row for a chat whose Claude session cannot be resumed; 1.68.18 writes 2). That is the documented 1.68.18 behaviour.
- **Saved rules** (`e2e-rules.mjs`): a rule saved in one chat was in the next bot, task and routine turn.
- **Older phone app**: `oldClient16818.test.ts` decodes what the new server sends with 1.68.18's rules. On the emulator (Android 17) the 1.68.18 app passed flows 1, 7, 9 and 12 against this server (`emulator-old-1.68.18.out`).
- **New phone app**: 19 of 19 emulator flows PASS on the first run, Android 17, 484 s (`emulator-new-1.68.19.out`). The x86_64 build is from `9b7f63ed4707`; the phone app itself is unchanged since.
- **Signed phone app**: 1.68.19, versionCode 1068019, 55,472,529 bytes, sha256 `250cad0535234affd82bc45ffbbdc4fcf74e70e861c84fe41db918a7a1f978f5`, pinned signer `bf2aaabe...af76f`.
- **Gates** on `fdda2e6c1678`: all 10 PASS. See the next section for what was rerun and why.

The migration, upgrade and rules runs were made on `9b7f63ed4707`. The four commits after it change only tests, test helpers and generated ledgers, not the server or the phone app.

## How the gates were run

`/tmp` was at its user quota all afternoon: 8.5 GB of it is the scratch folder of another, finished session (`dddd4f5f`), which I did not delete. Earlier runs used a sandbox with its own `/tmp`, which broke three tests by itself, or hit the quota. The final runs put the gate temp folders in `/dev/shm`, and server-test shards 3 and 4 in `/var/tmp`, with `shm-tmp.mjs`. The gate tool itself was not changed.

- Nine gates passed in one run on the final commit (`gates-fdda2e6c1678-run1.log`).
- `server-tests` needed four tries on that commit and was merged into the same evidence with the tool's `--merge`:
  1. 43 file-serving tests failed, because the app refuses to serve files under `/dev`.
  2. `WorkspaceSearchIndex.test.ts`, "rereads the folders that changed", failed once. It then passed 16 of 16 times alone and in both later runs. The test file is unchanged from main, so I call it flaky; I did not find the cause.
  3. 22 desktop-control tests failed, because they write to `/tmp/opencode` and the quota was full.
  4. All passed: 745 test files, 7 skipped (`gates-fdda2e6c1678-server-try3.log`).
- Real failures found on the way and fixed: the coverage scan did not know GitHub Copilot, the context budget is 2 bytes lower, the parity ledger lacked `/wrapped`, one web test expected the old text Not authenticated, and one release-tool count was already out of date on main (44, main selects 47 since 1.68.18).

## Needs the lead's OK

- **Phone bundle scan.** Two upstream help links (the server update guide, and the prefix that recognises it) now sit in shared code and so in the phone bundle. The phone never calls either. I added both exact strings to the allow list in `apps/hbots-mobile/scripts/bundleScan.ts`; no rule was loosened. That list is a lead decision, so please confirm it.

## Not proven

- No real Claude, Codex, Antigravity or Copilot session: every check used the fake CLI.
- Upstream's speed claims were not measured on hbots.
- The signed arm64 APK was not seen running. The x86_64 build stands in for it.

## Known and not fixed

- `apps/web` `reactCompilerCoverage.test.ts` has 28 failures, all in our own files. No gate runs it and HANDOFF-1679 names it.
- `packages/shared` `vscodeThemeImport.test.ts` fails when run alone (needs translation set-up). The file is identical to upstream's and no gate runs it.
- A Copilot sign-in on a machine without a keychain asks a question the phone app cannot show; finish it on the web.
- The usage scan cache version changes, so the first usage scan after the update, and after a rollback, is a full one.

## Next release

- Drop `idx_orch_events_stream_sequence` once 1.68.18 is no longer the rollback.

## Ship (needs Harout's OK)

Ship folder `/home/harout/Claude/AI/dev-team/qa/hbots-16819-sync/ship`: `prep-runner.sh` has run (prepare, guards, dry run); `arm.sh` arms the release waiter and `finish-launch.sh` starts the finisher. Nothing is armed. **Do not run the runner's `install.sh`**: it would put back an older `heavy-job.sh`.

## Gate evidence

<!-- gate-evidence:begin sha=fdda2e6c16789240fba2b5e43642ec435af1611d release=fdda2e6c1678 json-sha256=78771930603bc8fb1dd78528904ccc18aac749dfa45ba95a6a5db441ebde411a result=PASS -->

- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, exit 0
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: PASS, exit 0
- parity: PASS, exit 0
- release-tools: PASS, exit 0
- server-tests: PASS, exit 0
- not run by any gate: .github/scripts/publish-release.test.cjs
- not run by any gate: .github/scripts/release-version.test.cjs
- not run by any gate: apps/desktop/scripts/main-process-bundle.test.mjs
- not run by any gate: apps/desktop/src/app/DesktopApp.test.ts
- not run by any gate: apps/desktop/src/app/DesktopClerk.test.ts
- not run by any gate: apps/desktop/src/app/DesktopEarlyElectronStartup.test.ts
- not run by any gate: apps/desktop/src/app/stdioErrors.test.ts
- not run by any gate: apps/desktop/src/backend/DesktopLocalEnvironmentAuth.test.ts
- not run by any gate: apps/desktop/src/electron/ElectronWindow.test.ts
- not run by any gate: apps/desktop/src/preview/DesktopBrowserHost.test.ts
- not run by any gate: apps/desktop/src/preview/Manager.test.ts
- not run by any gate: apps/desktop/src/settings/DesktopClientSettings.test.ts
- not run by any gate: apps/desktop/src/updates/DesktopUpdates.test.ts
- not run by any gate: apps/desktop/src/window/ContextMenuImage.test.ts
- not run by any gate: apps/desktop/src/window/DesktopWindow.test.ts
- not run by any gate: apps/desktop/src/wsl/DesktopWslEnvironment.test.ts
- not run by any gate: apps/mobile-nitro/src/features/markdown/markdownDocument.test.ts
- not run by any gate: apps/mobile-nitro/src/state/composerAttachments.test.ts
- not run by any gate: apps/mobile-nitro/src/state/composerDrafts.test.ts
- not run by any gate: apps/mobile-nitro/src/state/newChat.test.ts
- not run by any gate: apps/mobile-nitro/src/state/preferences.logic.test.ts
- not run by any gate: apps/mobile/src/features/files/ZipArchiveView.test.tsx
- not run by any gate: apps/mobile/src/features/keyboard/keyboardControllerState.test.tsx
- not run by any gate: apps/mobile/src/features/read-aloud/playback.test.ts
- not run by any gate: apps/mobile/src/features/settings/ReadAloudSection.test.tsx
- not run by any gate: apps/mobile/src/features/settings/SettingsScheduledTasksRouteScreen.test.tsx
- not run by any gate: apps/mobile/src/features/threads/NewTaskDraftRouteScreen.test.tsx
- not run by any gate: apps/mobile/src/features/threads/incomingShareImport.test.ts
- not run by any gate: apps/mobile/src/features/threads/thread-settings-sheet-state.test.ts
- not run by any gate: apps/mobile/src/features/threads/use-composer-command-menu.select.test.tsx
- not run by any gate: apps/mobile/src/lib/composerFiles.test.ts
- not run by any gate: apps/mobile/src/lib/markdownInlineFileLinks.test.ts
- not run by any gate: apps/mobile/src/reactCompilerCoverage.test.ts
- not run by any gate: apps/mobile/src/state/queued-run-edit.test.ts
- not run by any gate: apps/mobile/src/state/thread-task-permissions.test.ts
- not run by any gate: apps/mobile/src/state/threadOutboxDelivery.test.ts
- not run by any gate: apps/mobile/src/state/use-composer-drafts.test.ts
- not run by any gate: apps/mobile/src/state/use-selected-thread-git-actions.test.ts
- not run by any gate: apps/server/replays/Claude.replay.test.ts
- not run by any gate: apps/server/replays/Codex.replay.test.ts
- not run by any gate: apps/server/replays/OpenCode.replay.test.ts
- not run by any gate: apps/server/src/background/KeepAwake.test.ts
- not run by any gate: apps/server/src/checkpointing/CheckpointStore.test.ts
- not run by any gate: apps/server/src/cli/deferredImports.test.ts
- not run by any gate: apps/server/src/cli/doctor.test.ts
- not run by any gate: apps/server/src/cli/thread.test.ts
- not run by any gate: apps/server/src/cli/uninstall.test.ts
- not run by any gate: apps/server/src/cli/update.test.ts
- not run by any gate: apps/server/src/device/DeviceService.test.ts
- not run by any gate: apps/server/src/device/SimlockDeviceHost.test.ts
- not run by any gate: apps/server/src/git/GitManager.test.ts
- not run by any gate: apps/server/src/http.test.ts
- not run by any gate: apps/server/src/issue/IssueService.test.ts
- not run by any gate: apps/server/src/keybindings.test.ts
- not run by any gate: apps/server/src/peer/PeerForwarding.test.ts
- not run by any gate: apps/server/src/peer/RemoteDelegation.test.ts
- not run by any gate: apps/server/src/processRunner.test.ts
- not run by any gate: apps/server/src/project/AgentSessionImporter.test.ts
- not run by any gate: apps/server/src/project/AgentSessionScanner.test.ts
- not run by any gate: apps/server/src/project/ManagedProjectFolders.test.ts
- not run by any gate: apps/server/src/pullRequest/PullRequestService.test.ts
- not run by any gate: apps/server/src/pullRequest/PullRequestWatchService.test.ts
- not run by any gate: apps/server/src/resourceTelemetry/HostResources.test.ts
- not run by any gate: apps/server/src/resourceTelemetry/windowsFixedDrives.test.ts
- not run by any gate: apps/server/src/scheduledTasks/Schedule.test.ts
- not run by any gate: apps/server/src/scheduledTasks/ScheduledTaskService.schedule.test.ts
- not run by any gate: apps/server/src/serverRuntimeStartup.test.ts
- not run by any gate: apps/server/src/serviceLauncher.test.ts
- not run by any gate: apps/server/src/speech/LocalSpeechSynthesis.test.ts
- not run by any gate: apps/server/src/speech/synthesisStreams.test.ts
- not run by any gate: apps/server/src/storageCleanup.test.ts
- not run by any gate: apps/server/src/usage/UsageService.test.ts
- not run by any gate: apps/server/src/usage/usageAggregation.test.ts
- not run by any gate: apps/server/src/usage/usageScanCache.test.ts
- not run by any gate: apps/server/src/vcs/GitVcsDriver.test.ts
- not run by any gate: apps/server/src/vcs/GitVcsDriverCore.test.ts
- not run by any gate: apps/server/src/vcs/VcsProcess.test.ts
- not run by any gate: apps/server/src/vcs/VcsStatusBroadcaster.test.ts
- not run by any gate: apps/server/src/vcs/gitIndexStat.test.ts
- not run by any gate: apps/server/src/vcs/worktreeCheckoutCache.test.ts
- not run by any gate: apps/server/src/workflows/WorkflowRuntime.test.ts
- not run by any gate: apps/server/src/workflows/WorkflowStore.test.ts
- not run by any gate: apps/server/src/workflows/Workflows.test.ts
- not run by any gate: apps/server/src/ws.test.ts
- not run by any gate: apps/web/src/cloud/useCloudLinkController.browser.test.tsx
- not run by any gate: apps/web/src/components/ChatMarkdown.browser.test.tsx
- not run by any gate: apps/web/src/components/ChatView.browser.test.tsx
- not run by any gate: apps/web/src/components/ChatView.logic.test.ts
- not run by any gate: apps/web/src/components/CommandPalette.browser.test.tsx
- not run by any gate: apps/web/src/components/DiffPanel.browser.test.tsx
- not run by any gate: apps/web/src/components/ProviderUpdateLaunchNotification.logic.test.ts
- not run by any gate: apps/web/src/components/Sidebar.browser.test.tsx
- not run by any gate: apps/web/src/components/Sidebar.logic.test.ts
- not run by any gate: apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts
- not run by any gate: apps/web/src/components/chat/ChatHeader.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/ComposerPendingUserInputPanel.navigation.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/MarkdownCodeBlock.logic.test.ts
- not run by any gate: apps/web/src/components/chat/MessagesTimeline.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/ThreadDetailsPanel.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/ThreadDetailsPrRow.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/composerCommandKey.test.ts
- not run by any gate: apps/web/src/components/chat/queuedMessageEdit.test.ts
- not run by any gate: apps/web/src/components/composerAttachmentInsertion.test.ts
- not run by any gate: apps/web/src/components/device/DevicePanel.browser.test.tsx
- not run by any gate: apps/web/src/components/diffs/StyledDiffCodeView.browser.test.tsx
- not run by any gate: apps/web/src/components/files/AttachmentFilePreview.browser.test.tsx
- not run by any gate: apps/web/src/components/files/BrowserDocumentFrame.browser.test.tsx
- not run by any gate: apps/web/src/components/files/ChunkedMarkdown.test.ts
- not run by any gate: apps/web/src/components/files/FileBrowserPanel.browser.test.tsx
- not run by any gate: apps/web/src/components/files/FilePreviewPanel.browser.test.tsx
- not run by any gate: apps/web/src/components/files/FilePreviewPanel.test.ts
- not run by any gate: apps/web/src/components/files/fileSaveSessions.browser.test.tsx
- not run by any gate: apps/web/src/components/pullRequest/PullRequestReviewAnnotation.browser.test.tsx
- not run by any gate: apps/web/src/components/pullRequest/PullRequestTimelineTab.browser.test.tsx
- not run by any gate: apps/web/src/components/pullRequest/pullRequestDetail.logic.test.ts
- not run by any gate: apps/web/src/components/settings/AddProviderInstanceDialog.environment.browser.test.tsx
- not run by any gate: apps/web/src/components/settings/AuthorizedClientsSettings.browser.test.tsx
- not run by any gate: apps/web/src/components/settings/ProjectSettingsPanel.browser.test.tsx
- not run by any gate: apps/web/src/components/settings/ProviderEnvironmentSection.browser.test.tsx
- not run by any gate: apps/web/src/components/settings/ProviderModelsSection.browser.test.tsx
- not run by any gate: apps/web/src/components/settings/ProviderSettingsPanel.environment.browser.test.tsx
- not run by any gate: apps/web/src/components/settings/ProviderSetupSection.browser.test.tsx
- not run by any gate: apps/web/src/components/settings/ScheduledTasksSettings.browser.test.tsx
- not run by any gate: apps/web/src/components/settings/StorageSettings.browser.test.tsx
- not run by any gate: apps/web/src/components/settings/settingsSearch.test.ts
- not run by any gate: apps/web/src/components/sidebar/SidebarUpdatePill.browser.test.tsx
- not run by any gate: apps/web/src/components/ui/tooltip.browser.test.tsx
- not run by any gate: apps/web/src/components/usage/UsageAccessDialog.browser.test.tsx
- not run by any gate: apps/web/src/composer-rich-text-doc.test.ts
- not run by any gate: apps/web/src/composerDraftStore.test.ts
- not run by any gate: apps/web/src/connection/platform.test.ts
- not run by any gate: apps/web/src/connection/storage.browser.test.ts
- not run by any gate: apps/web/src/environments/primary/httpLayer.test.ts
- not run by any gate: apps/web/src/hooks/useEnvironmentTheme.test.ts
- not run by any gate: apps/web/src/hooks/useHandleNewThread.test.ts
- not run by any gate: apps/web/src/lib/addProjectToMachine.test.ts
- not run by any gate: apps/web/src/lib/workspaceFocus.browser.test.ts
- not run by any gate: apps/web/src/markdown-clipboard.browser.test.ts
- not run by any gate: apps/web/src/markdown/wordsHast.test.ts
- not run by any gate: apps/web/src/reactCompilerCoverage.test.ts
- not run by any gate: apps/web/src/reopenClosedView.test.ts
- not run by any gate: apps/web/src/rightPanelStore.test.ts
- not run by any gate: apps/web/src/session-logic.runtime-diagnostics.test.ts
- not run by any gate: apps/web/src/shortcuts/chatRouteCommands.browser.test.ts
- not run by any gate: apps/web/src/terminal-links.test.ts
- not run by any gate: apps/web/src/terminal/ghostty/core.test.ts
- not run by any gate: apps/web/src/workspaceBasenameLookup.test.ts
- not run by any gate: packages/client-runtime/src/accessMatrix.test.ts
- not run by any gate: packages/client-runtime/src/accessSettings.test.ts
- not run by any gate: packages/client-runtime/src/cloudLink.test.ts
- not run by any gate: packages/client-runtime/src/composerEditor/triggerContinuation.test.ts
- not run by any gate: packages/client-runtime/src/createdPairingLinks.test.ts
- not run by any gate: packages/client-runtime/src/customModelEditor.test.ts
- not run by any gate: packages/client-runtime/src/iconSearch.test.ts
- not run by any gate: packages/client-runtime/src/newProvider.test.ts
- not run by any gate: packages/client-runtime/src/operations/commands.test.ts
- not run by any gate: packages/client-runtime/src/operations/projects.test.ts
- not run by any gate: packages/client-runtime/src/platform/threadCacheEncoding.test.ts
- not run by any gate: packages/client-runtime/src/providerInstall.test.ts
- not run by any gate: packages/client-runtime/src/providerInstanceSaves.test.ts
- not run by any gate: packages/client-runtime/src/providerModels.test.ts
- not run by any gate: packages/client-runtime/src/providerStatus.test.ts
- not run by any gate: packages/client-runtime/src/providerUpdate.test.ts
- not run by any gate: packages/client-runtime/src/providersMatrix.test.ts
- not run by any gate: packages/client-runtime/src/pullRequestReviewDrafts.test.ts
- not run by any gate: packages/client-runtime/src/readAloud.test.ts
- not run by any gate: packages/client-runtime/src/scheduledTaskModel.test.ts
- not run by any gate: packages/client-runtime/src/secretRequest.test.ts
- not run by any gate: packages/client-runtime/src/state/attachments.test.ts
- not run by any gate: packages/client-runtime/src/state/server.test.ts
- not run by any gate: packages/client-runtime/src/state/threadCommands.test.ts
- not run by any gate: packages/client-runtime/src/state/threadGroups.test.ts
- not run by any gate: packages/client-runtime/src/state/threads-sync.test.ts
- not run by any gate: packages/client-runtime/src/t3ConnectState.test.ts
- not run by any gate: packages/client-runtime/src/textGenerators.test.ts
- not run by any gate: packages/client-runtime/src/unconfirmedSideChatFork.test.ts
- not run by any gate: packages/client-runtime/src/usageSources.test.ts
- not run by any gate: packages/client-runtime/src/work-log/threadFeed.test.ts
- not run by any gate: packages/contracts/src/orchestrationV2.test.ts
- not run by any gate: packages/provider-copilot/src/server/adapter.test.ts
- not run by any gate: packages/provider-copilot/src/server/adapterContract.test.ts
- not run by any gate: packages/provider-copilot/src/server/auth.test.ts
- not run by any gate: packages/provider-core/src/server/maintenanceResolver.test.ts
- not run by any gate: packages/provider-core/src/server/usageLimits.test.ts
- not run by any gate: packages/provider-cursor/src/server/adapter.test.ts
- not run by any gate: packages/provider-kiro/src/server/driver.test.ts
- not run by any gate: packages/provider-opencode/src/server/OpenCodeServerOwner.test.ts
- not run by any gate: packages/provider-opencode/src/server/adapter.test.ts
- not run by any gate: packages/shared/src/changedFileKind.test.ts
- not run by any gate: packages/shared/src/codexArtifactTemplates.test.ts
- not run by any gate: packages/shared/src/composerTrigger.test.ts
- not run by any gate: packages/shared/src/filePreview.test.ts
- not run by any gate: packages/shared/src/git.test.ts
- not run by any gate: packages/shared/src/markdownChunks.test.ts
- not run by any gate: packages/shared/src/markdownLinks.test.ts
- not run by any gate: packages/shared/src/markdownPipeline.test.ts
- not run by any gate: packages/shared/src/shell.test.ts
- not run by any gate: packages/shared/src/terminalOutput.test.ts
- not run by any gate: packages/shared/src/threadFindText.test.ts
- not run by any gate: packages/shared/src/usageLimits.test.ts
- not run by any gate: packages/shared/src/video.test.ts
- not run by any gate: packages/shared/src/vscodeThemeImport.test.ts
- not run by any gate: packages/source-control-bitbucket-data-center/src/server/BitbucketDataCenter.test.ts
- not run by any gate: packages/source-control-bitbucket-data-center/src/shared/definition.test.ts
- not run by any gate: packages/source-control-bitbucket/src/server/BitbucketPullRequestApi.test.ts
- not run by any gate: packages/source-control-github/src/server/GitHubIssueTracker.test.ts
- not run by any gate: packages/source-control-github/src/server/GitHubPullRequestApi.test.ts
- not run by any gate: packages/source-control-github/src/server/GitHubPullRequestProvider.test.ts
- not run by any gate: packages/source-control-github/src/server/GitHubSourceControlProvider.test.ts
- not run by any gate: packages/source-control-github/src/server/gitHubPullRequestJson.test.ts
- not run by any gate: packages/source-control-github/src/server/gitHubRepositoryResolution.test.ts
- not run by any gate: packages/source-control-github/src/shared/definition.test.ts
- not run by any gate: packages/source-control-gitlab/src/server/GitLabCli.test.ts
- not run by any gate: packages/source-control-gitlab/src/server/GitLabPullRequestProvider.test.ts
- not run by any gate: packages/source-control-gitlab/src/server/GitLabSourceControlProvider.test.ts
- not run by any gate: packages/source-control-gitlab/src/server/gitLabMergeRequestJson.test.ts
- not run by any gate: scripts/lib/windows-jsign.test.ts

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 521 s wall, 521 s if serial; budget 7 of 12 cores, server lanes 4; min MemAvailable 11395 MB, swap growth 2 MB, peak load 5.1
  preflight            guards   start    0 s      4 s   1 job  PASS  |#
  server-tests         whole    start    4 s    517 s   4 jobs PASS  |############################################################
```

<!-- gate-timing:end -->
