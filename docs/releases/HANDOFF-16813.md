# 1.68.13: catch-up with T3 Code nightly 6656 (23 Dec) on top of 1.68.12

Branch `sync/nightly-6656` from `b7d9d2156e9` (personal-bots/main). Merged by hand on 23 Dec (merge commit `eddf3e7e9df`, second parent `513119bf6dd`, tag `v0.1.18-nightly.20261223.6656`), then built with the daily sync job's candidate mode (`scripts/personal/linux/hbots-upstream-sync/sync.mjs`, run 20261223T071116Z), which never restarts or arms hbots.

- Release `86bd3c9a2064`, rollback `679152e0ecdd` (live).

- Schema migration 254 -> 254 (none in this release): rehearsed on the 2.33 GB snapshot, integrity ok, row counts unchanged; the live release opens the same copy afterwards (exit 0).
- Track: full (new APK).

## What changes for Harout

190 upstream commits, mostly fixes and speed work. The phone app's own code is unchanged apart from the version number, and the web app is parked here, so what reaches him is the server:

- After a restart, a chat finishes the turn that was cut off before it takes a delegated result, and a follow-up waits for the command the restart cut.
- Claude: reports sent with its SendUserMessage tool stay in the chat, and held or expired messages from another session are shown.
- Antigravity: a message sent while a subagent works stays above its reply, and its error texts are clearer.
- Less database work when opening saved chats, loading earlier messages, searching messages and committing. Not measured on hbots.
- The Cloudflare tunnel behind T3 Connect retries sooner after Cloudflare rejects it.

Claude Opus 5.6 stays the default for new Claude bots, and everything from 1.68.7 to 1.68.12 is still in.

## Decisions (Harout, 23 Dec)

| Upstream change                                           | What we do                                                                             | Record                                    |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------- |
| File links in the web coding chat open in a dialog        | Kept the feature and its setting; the side panel stays the default                     | held `file-links-open-in-dialog`          |
| Delegated Claude tasks start without the Artifact tools   | Taken. The chat that delegates keeps them; `CLAUDE_CODE_ARTIFACT` on the provider wins | accepted `claude-delegate-artifact-tools` |
| Tool texts over 128 \* 1024 characters are cut when saved | Left out. The rest of that commit is in, with "Delete old tool calls" off              | held `tool-output-storage-cap`            |
| One line telling Claude who moved a command to background | Taken, bots get it. Other new upstream guidance stays off for bots                     | accepted `bot-background-move-note`       |

All four are in `scripts/personal/sync/held-upstream.json`. Earlier holds are unchanged. If "Delete old tool calls" is ever turned on (Settings, Labs), it permanently deletes old tool calls and reasoning once the database passes 1 GiB; the live one is 2.33 GB.

## Known and not fixed

These fail on the 1.68.12 code too. No release check runs them:

- `SessionStore.test.ts` "takes scopes from the session record", and `ManagedPolicy.test.ts` "covers every manageable setting" (its fixture lacks deepseek).
- Web test files that import `@effect/vitest` cannot load ("failed to find the current suite").
- A type error in `packages/client-runtime/src/personal/state/threads-sync.test.ts` (`saveThreadIfNewer`).

## Held and risks

- Phone compatibility with the live app: no holds. The live phone app 1.68.12 passed its basic flows against this server (below).
- Going back to 1.68.12 works: no schema change, and it opened the copy this release had used.
- The new Cloudflare address form (`words.z1.trycloudflare.com`), accepted since `2771bebafe3`, has not turned up in a real phone check yet: both runs got the classic form.
- Release tool: the installed copy already has the i18n-audit rule and the new `verify.mjs`. Do NOT run the full `install.sh`: it would put back an older `heavy-job.sh`.

## Verification

- Gates on `86bd3c9a2064`: PASS (1058 s, budget 5 cores; `/home/harout/Claude/AI/dev-team/qa/hbots-sync-1.68.13/gates-86bd3c9a2064.log`). An earlier run on `b61b149c47b8` was red on the parity ledger and the golden test selection only; both were updated to match upstream.
- New phone app 1.68.13 on the emulator: 19 of 19 flows pass (`/home/harout/Claude/AI/dev-team/qa/hbots-sync-1.68.13/emulator-new-1.68.13.out`). An x86_64 build of `b61b149c47b8`; the release commit after it changes only a test ledger and a test fixture.
- Live phone app 1.68.12 against this server: flows 1, 7, 9 and 12 pass (`/home/harout/Claude/AI/dev-team/qa/hbots-sync-1.68.13/emulator-old-phone.out`). The first try stopped at setup because the new phone app's run held the same ports.
- Migration rehearsal: `/home/harout/.personal-bots/upstream-sync-linux/runs/20261223T071116Z/rehearsal.log`.
- Sync run: `/home/harout/.personal-bots/upstream-sync-linux/runs/20261223T071116Z`.

## Ship (needs Harout's OK)

Ship folder `/home/harout/Claude/AI/dev-team/qa/hbots-sync-1.68.13/ship`: `prep-runner.sh` runs prepare, guards and dry run (results in `*.log` there); `arm.sh` arms the release waiter and `finish-launch.sh` starts the finisher. Nothing is armed.

## Gate evidence

<!-- gate-evidence:begin sha=86bd3c9a2064b2f37a9399d304a88ba2ced04d92 release=86bd3c9a2064 json-sha256=ec248cba46ef514f65099ae0e352a26eb0af141d0de2e6999d9ff882c97ed98f result=PASS -->

- server-tests: PASS, exit 0
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, exit 0
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: PASS, exit 0
- parity: PASS, exit 0
- release-tools: PASS, exit 0
- not run by any gate: apps/desktop/src/app/DesktopAppIdentity.test.ts
- not run by any gate: apps/desktop/src/app/DesktopClerk.test.ts
- not run by any gate: apps/desktop/src/app/DesktopLifecycle.test.ts
- not run by any gate: apps/desktop/src/app/DesktopLinuxUrlHandler.test.ts
- not run by any gate: apps/desktop/src/app/DesktopPreReadyPlatform.test.ts
- not run by any gate: apps/desktop/src/backend/DesktopBackendConfiguration.test.ts
- not run by any gate: apps/desktop/src/electron/ElectronProtocol.test.ts
- not run by any gate: apps/desktop/src/preview/DesktopBrowserHost.test.ts
- not run by any gate: apps/desktop/src/preview/Manager.test.ts
- not run by any gate: apps/desktop/src/shell/DesktopShellEnvironment.test.ts
- not run by any gate: apps/desktop/src/snapShot/ActiveWindow.test.ts
- not run by any gate: apps/desktop/src/snapShot/DesktopSnapShot.test.ts
- not run by any gate: apps/desktop/src/telemetry/DesktopTelemetryPublisher.test.ts
- not run by any gate: apps/desktop/src/window/DesktopApplicationMenu.test.ts
- not run by any gate: apps/mobile-nitro/src/features/keyboard/commandPaletteItems.test.ts
- not run by any gate: apps/mobile-nitro/src/state/composerDrafts.test.ts
- not run by any gate: apps/mobile/src/connection/environment-cache-store.test.ts
- not run by any gate: apps/mobile/src/features/files/WorkspaceFileWebPreview.test.tsx
- not run by any gate: apps/mobile/src/features/files/ZipArchiveView.test.tsx
- not run by any gate: apps/mobile/src/features/home/homeThreadList.test.ts
- not run by any gate: apps/mobile/src/features/review/reviewModel.test.ts
- not run by any gate: apps/mobile/src/features/settings/SettingsServerControlsRouteScreen.test.tsx
- not run by any gate: apps/mobile/src/features/sharing/incoming-share-model.test.ts
- not run by any gate: apps/mobile/src/features/terminal/NativeTerminalSurface.test.tsx
- not run by any gate: apps/mobile/src/features/threads/new-task-flow-provider.test.tsx
- not run by any gate: apps/mobile/src/features/threads/pending-thread-feed.test.ts
- not run by any gate: apps/mobile/src/features/threads/threadList.test.ts
- not run by any gate: apps/mobile/src/features/threads/useThreadList.test.tsx
- not run by any gate: apps/mobile/src/lib/composerFiles.test.ts
- not run by any gate: apps/mobile/src/lib/composerImages.test.ts
- not run by any gate: apps/mobile/src/lib/filePreview.test.ts
- not run by any gate: apps/mobile/src/state/queries.filesystem.test.ts
- not run by any gate: apps/mobile/src/state/thread-task-permissions.test.ts
- not run by any gate: apps/mobile/src/state/use-composer-drafts.test.ts
- not run by any gate: apps/server/replays/AcpRegistry.replay.test.ts
- not run by any gate: apps/server/replays/Cursor.replay.test.ts
- not run by any gate: apps/server/replays/RestartBackgroundNote.replay.test.ts
- not run by any gate: apps/server/src/auth/SessionStore.test.ts
- not run by any gate: apps/server/src/cli/app.test.ts
- not run by any gate: apps/server/src/cli/automaticPort.test.ts
- not run by any gate: apps/server/src/cli/connect.test.ts
- not run by any gate: apps/server/src/cli/project.test.ts
- not run by any gate: apps/server/src/cli/service.test.ts
- not run by any gate: apps/server/src/cli/thread.test.ts
- not run by any gate: apps/server/src/device/EasDeviceHost.test.ts
- not run by any gate: apps/server/src/device/LocalDeviceHost.test.ts
- not run by any gate: apps/server/src/device/SimlockDeviceHost.test.ts
- not run by any gate: apps/server/src/device/localSshDeviceHost.test.ts
- not run by any gate: apps/server/src/environment/DirectEndpoints.test.ts
- not run by any gate: apps/server/src/git/GitManager.test.ts
- not run by any gate: apps/server/src/htmlRender/HtmlRender.test.ts
- not run by any gate: apps/server/src/mcpApps/McpAppRequests.test.ts
- not run by any gate: apps/server/src/os-jank.test.ts
- not run by any gate: apps/server/src/peer/PeerThreadRelay.test.ts
- not run by any gate: apps/server/src/peer/RemoteDelegation.test.ts
- not run by any gate: apps/server/src/policy/ManagedPolicy.test.ts
- not run by any gate: apps/server/src/project/AgentSessionImporter.test.ts
- not run by any gate: apps/server/src/project/ProjectService.deletion.test.ts
- not run by any gate: apps/server/src/pullRequest/PullRequestReviewGuideService.test.ts
- not run by any gate: apps/server/src/pullRequest/PullRequestService.test.ts
- not run by any gate: apps/server/src/secrets/SecretCheck.test.ts
- not run by any gate: apps/server/src/serverRuntimeState.test.ts
- not run by any gate: apps/server/src/serverSettings.test.ts
- not run by any gate: apps/server/src/storageCleanup.test.ts
- not run by any gate: apps/server/src/telemetry/HealthTelemetry.test.ts
- not run by any gate: apps/server/src/telemetry/Identify.test.ts
- not run by any gate: apps/server/src/telemetry/ProviderDimensions.test.ts
- not run by any gate: apps/server/src/usage/UsageService.sessionUsage.test.ts
- not run by any gate: apps/server/src/usage/UsageService.test.ts
- not run by any gate: apps/server/src/usage/botUsage.test.ts
- not run by any gate: apps/server/src/usage/usageAggregation.test.ts
- not run by any gate: apps/server/src/usage/usagePricing.test.ts
- not run by any gate: apps/server/src/usage/usageScanCache.test.ts
- not run by any gate: apps/server/src/vcs/GitVcsDriver.test.ts
- not run by any gate: apps/server/src/vcs/GitVcsDriverCore.test.ts
- not run by any gate: apps/server/src/vcs/VcsStatusBroadcaster.test.ts
- not run by any gate: apps/server/src/vcs/worktreeCheckoutCache.test.ts
- not run by any gate: apps/server/src/ws.test.ts
- not run by any gate: apps/web/src/components/ChatView.browser.test.tsx
- not run by any gate: apps/web/src/components/ChatView.logic.test.ts
- not run by any gate: apps/web/src/components/ChatView.previewAttach.browser.test.tsx
- not run by any gate: apps/web/src/components/ComposerPromptEditorTiptap.input.browser.test.tsx
- not run by any gate: apps/web/src/components/Sidebar.browser.test.tsx
- not run by any gate: apps/web/src/components/Sidebar.search.browser.test.tsx
- not run by any gate: apps/web/src/components/Sidebar.shortcuts.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/BackgroundWorkDetails.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/ComposerStashMenu.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/DraftHeroHeadline.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/ExpandedImageDialog.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/MarkdownThreadLink.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/MessagesTimeline.logic.test.ts
- not run by any gate: apps/web/src/components/chat/ProviderStatusBanner.test.ts
- not run by any gate: apps/web/src/components/chat/timelineViewport.browser.test.tsx
- not run by any gate: apps/web/src/components/desktop/SnapShotCoordinator.browser.test.ts
- not run by any gate: apps/web/src/components/diffs/StyledDiffCodeView.browser.test.tsx
- not run by any gate: apps/web/src/components/files/AttachmentFilePreview.browser.test.tsx
- not run by any gate: apps/web/src/components/files/AttachmentFilePreview.office.browser.test.tsx
- not run by any gate: apps/web/src/components/files/FilePreviewPanel.browser.test.tsx
- not run by any gate: apps/web/src/components/files/FilePreviewPanel.test.ts
- not run by any gate: apps/web/src/components/files/PdfViewer.browser.test.tsx
- not run by any gate: apps/web/src/components/issue/IssuesPage.browser.test.tsx
- not run by any gate: apps/web/src/components/pullRequest/pullRequestDetail.logic.test.ts
- not run by any gate: apps/web/src/components/settings/VoiceSettingsPanel.browser.test.tsx
- not run by any gate: apps/web/src/hooks/useThreadActions.undo.test.ts
- not run by any gate: apps/web/src/lib/clientErrorReporting.test.ts
- not run by any gate: apps/web/src/lib/workspaceFocus.browser.test.ts
- not run by any gate: apps/web/src/markdown-clipboard.browser.test.ts
- not run by any gate: apps/web/src/markdown/wordsHast.test.ts
- not run by any gate: apps/web/src/pendingUserInput.test.ts
- not run by any gate: apps/web/src/questionAttachments.test.ts
- not run by any gate: evals/thread-search/run.test.ts
- not run by any gate: infra/relay/src/agentActivity/ApnsClient.test.ts
- not run by any gate: infra/relay/src/agentActivity/agentActivityPolicy.test.ts
- not run by any gate: oxlint-plugin-t3code/rules/no-manual-effect-runtime-in-tests.test.ts
- not run by any gate: oxlint-plugin-t3code/rules/no-mock-soup-in-tests.test.ts
- not run by any gate: packages/client-runtime/src/diffFileOrder.test.ts
- not run by any gate: packages/client-runtime/src/filePreview.test.ts
- not run by any gate: packages/client-runtime/src/mcpServerForm.test.ts
- not run by any gate: packages/client-runtime/src/platform/shellCacheEncoding.test.ts
- not run by any gate: packages/client-runtime/src/platform/threadCacheEncoding.test.ts
- not run by any gate: packages/client-runtime/src/pullRequestMarkdown.test.ts
- not run by any gate: packages/client-runtime/src/pullRequestReactions.test.ts
- not run by any gate: packages/client-runtime/src/reviewDiffReuse.test.ts
- not run by any gate: packages/client-runtime/src/state/filesystem.test.ts
- not run by any gate: packages/client-runtime/src/state/issues.test.ts
- not run by any gate: packages/client-runtime/src/state/orchestrationV2Projection.test.ts
- not run by any gate: packages/client-runtime/src/state/runtime.test.ts
- not run by any gate: packages/client-runtime/src/state/threadRequests.test.ts
- not run by any gate: packages/client-runtime/src/state/threadSearch.test.ts
- not run by any gate: packages/client-runtime/src/state/threadSnoozed.test.ts
- not run by any gate: packages/client-runtime/src/state/threads-sync.test.ts
- not run by any gate: packages/client-runtime/src/state/triageTarget.test.ts
- not run by any gate: packages/client-runtime/src/unconfirmedSideChatFork.test.ts
- not run by any gate: packages/client-runtime/src/work-log/commandLabel.test.ts
- not run by any gate: packages/client-runtime/src/work-log/threadFeed.test.ts
- not run by any gate: packages/client-runtime/src/workflows.test.ts
- not run by any gate: packages/contracts/src/orchestrationV2.test.ts
- not run by any gate: packages/contracts/src/settings.test.ts
- not run by any gate: packages/effect-codex-app-server/src/schema.test.ts
- not run by any gate: packages/provider-acp/src/server/runtimeModel.test.ts
- not run by any gate: packages/provider-core/src/server/managedProvider.test.ts
- not run by any gate: packages/provider-pi/src/server/adapter.test.ts
- not run by any gate: packages/provider-pi/src/server/maintenance.test.ts
- not run by any gate: packages/shared/src/assistantCitations.test.ts
- not run by any gate: packages/shared/src/changedFileKind.test.ts
- not run by any gate: packages/shared/src/codexQuestionBlocks.test.ts
- not run by any gate: packages/shared/src/composerTrigger.test.ts
- not run by any gate: packages/shared/src/managedPolicyFile.test.ts
- not run by any gate: packages/shared/src/markdownChunks.test.ts
- not run by any gate: packages/shared/src/readAloud.test.ts
- not run by any gate: packages/shared/src/shell.test.ts
- not run by any gate: packages/shared/src/t3McpToolPresentation.test.ts
- not run by any gate: packages/shared/src/usageFormat.test.ts
- not run by any gate: packages/source-control-forgejo/src/server/ForgejoIssueTracker.test.ts
- not run by any gate: packages/source-control-github/src/server/GitHubPullRequestApi.test.ts
- not run by any gate: packages/source-control-github/src/server/GitHubRest.test.ts
- not run by any gate: packages/source-control-gitlab/src/server/GitLabCli.test.ts

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 1057 s wall, 2402 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 17738 MB, swap growth 0 MB, peak load 7.3
  preflight            guards   start    0 s      4 s   1 job  PASS  |#
  server-tests         whole    start    4 s   1034 s   4 jobs PASS  |###########################################################
  server-tsc           whole    start  402 s     33 s   1 job  PASS  |                       ##
  web-tests            whole    start  622 s    121 s   1 job  PASS  |                                   #######
  web-tsc              whole    start  434 s     18 s   1 job  PASS  |                         #
  e2e                  whole    start    4 s    288 s   1 job  PASS  |################
  personal-client      whole    start  347 s     55 s   1 job  PASS  |                    ###
  hbots-mobile         whole    start  743 s    104 s   1 job  PASS  |                                          ######
  hbots-mobile-kotlin  whole    start  473 s    112 s   1 job  PASS  |                           ######
  parity               whole    start  452 s     11 s   1 job  PASS  |                          #
  release-tools        whole    start    0 s    622 s   1 job  PASS  |###################################
  arm64 build (bg)     android  start  847 s    210 s   1 job  PASS  |                                                ############
```

<!-- gate-timing:end -->
