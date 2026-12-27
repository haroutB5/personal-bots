# 1.68.22: T3 Code nightly 20261227.6859 (328 changes)

Branch `release/hbots-16822` from `00c79b198ad` (personal-bots/main, 1.68.21). Merge commit `68f20be624d`. Prepared by Opuser on 27 Dec 2026 with `hbots ship`. **Staged, not released: Harout has not approved the ship yet.**

- Release `5fcfd0c4df6b`, rollback `5ab257b9a9b6` (live 1.68.21).
- Schema migration 261 -> 264: two new indexes. Nothing removed or changed.
- Track: full (new APK).

## What changes for Harout

- **Results are not lost when the server restarts**, and chats stuck on Starting recover (upstream).
- **A stopping server also stops its agents.** Before, a leftover agent could work on until the next start. Bots' chats are picked up again after the restart, as before.
- **A chat a bot opens for a task always shows in the phone's list.** On 1.68.21 it can stay missing until the app reconnects (1 of 48 in a test loop).
- **A blocked action** shows as "Needs you" in the web lists. The phone shows that chat as finished, not as Working. It is rare for bots, which run without permission prompts.
- **Archiving a running chat stops it.** Our own archive button already did.
- **Kept as it was (two holds, in `held-upstream.json`):** every turn keeps its restore point whatever its size, and the Cursor editor keeps its name.

## The database and the way back

- Measured on a copy of the live database: the first start takes about 3 s longer than the next one (4.0 s against 0.75 s). Row counts are equal before and after.
- **1.68.21 opens the upgraded database.** Going back needs no restore. Checked twice: opened once directly, and in a full run 1.68.21 -> 1.68.22 -> 1.68.21 where old chats open and answer at each step.

## Merged by hand

- `ws`: 8.23.0 still lacks our fix, so the patch moved to `patches/ws@8.23.0.patch`.
- ACP/Antigravity prompt order: the bot rules block after T3's own block is now recognised, so it never shows up as the user's text. Without the fix it does.
- Old phones: the new switch `foldBackgroundUpdates` is never sent as a server setting, and unknown switch names are dropped. Test: `oldClient16821.test.ts`, checked against the source of phone 1.66.110.
- Built-in Linux browser on Playwright 1.60: the staged server starts Chromium with Playwright's own feature list plus `WebAssemblyTrapHandler`. A page with a WebAssembly fault keeps its tab; the same page kills the tab on 1.68.21. The bots' shared browser is Brave, which does not have the fault.
- Our own lines in the seven risky files, and in all 126 files both sides changed, were compared one by one: none lost by accident.

## Faults found and fixed

- Saved keys could have shown unmasked in recovered command output. Masked again, with tests that fail without the fix.
- Older than this merge: when a new chat's bot link and an event of that chat fell in one 250 ms group, the phone's list never got the chat. Phone flow 14 caught it. Fixed in `PersonalBotShellStream.ts`, with a test that fails without the fix.
- Every DeepSeek usage read would have failed. Fixed, with a test.
- Upstream's new "quitting stops the agents" left every agent running when one of them had ended in the last 15 seconds: systemd refuses a joint stop when one unit is gone. Each agent is now stopped alone in that case. A unit test and the restart check both fail without the fix. (The next start of `hbots.service` would have cleaned them up, as it does on 1.68.21.)
- The first full gate run on this branch's fixes failed one test in `ServerBrowser.test.ts`: Chromium refused one screenshot while the PC was busy (0 failures in 118 later tries, and the other machine passed). The built-in browser now captures once more instead of failing the recording. Tests fail without the fix. The gate's result reuse switched itself off because of that failure (`gate-results/DISABLED`); it was left off.

## Not proven

- The refused capture itself could not be reproduced on purpose; its fix is proven with a simulated refusal.
- The phone checks ran on emulators with a throwaway server, not on Harout's phone, and installed the app fresh, not over 1.68.21.
- The restart was tested with a fake Claude CLI on a copy, not with real agents under `hbots.service`.
- Three older test files fail here and on 1.68.21 alike: `EnvironmentAuth`, `ServerSecretStore` and `SessionStore` (one test each). The web test `backgroundActivityReporter` does not load on either. The release gates do not run these.
- Phone flow 9 (long press to reply) failed once on this release and passed on its retry; the whole set was run again. The press landed on the "Worked" row at y=1933 because the check read the reply's position before the last rows arrived. A fault in the check, not in the app; `drive.py` still needs to wait for Idle there.
- `redactionFuzz.test.ts` hit its 5 s limit once while the PC was busy and passed alone. It is a time limit, not a leak.

## Gate evidence

<!-- gate-evidence:begin sha=5fcfd0c4df6b352f3b9e8827d80e5bffdf2d4a72 release=5fcfd0c4df6b json-sha256=281e0a7e0a97ad7b06dc32c9054ecc522028c6cca3a76bceb43559ea74d38c1b result=PASS -->

- server-tests: PASS, exit 0
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, exit 0
- personal-client: PASS (FLAKY), exit 0; FLAKY: src/conversation/redactionFuzz.test.ts failed, then passed alone
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: PASS, exit 0
- parity: PASS, exit 0
- release-tools: PASS, exit 0
- not run by any gate: apps/desktop/src/app/DesktopEarlyElectronStartup.test.ts
- not run by any gate: apps/desktop/src/app/DesktopEnvironment.test.ts
- not run by any gate: apps/desktop/src/app/DesktopPreReadyPlatform.test.ts
- not run by any gate: apps/desktop/src/backend/tailscaleEndpointProvider.test.ts
- not run by any gate: apps/desktop/src/electron/ElectronHttpExecutor.test.ts
- not run by any gate: apps/desktop/src/preview/Manager.test.ts
- not run by any gate: apps/desktop/src/shell/DesktopShellEnvironment.test.ts
- not run by any gate: apps/desktop/src/updates/DesktopUpdates.test.ts
- not run by any gate: apps/desktop/src/window/DesktopApplicationMenu.test.ts
- not run by any gate: apps/desktop/src/window/DesktopWindow.test.ts
- not run by any gate: apps/mobile-nitro/src/features/markdown/markdownDocument.test.ts
- not run by any gate: apps/mobile-nitro/src/features/thread/messageImageSource.test.ts
- not run by any gate: apps/mobile-nitro/src/features/thread/runFoldExpansion.test.ts
- not run by any gate: apps/mobile-nitro/src/i18n/messages.test.ts
- not run by any gate: apps/mobile-nitro/src/navigation/appLinks.test.ts
- not run by any gate: apps/mobile-nitro/src/state/composerAttachments.test.ts
- not run by any gate: apps/mobile-nitro/src/state/newChat.test.ts
- not run by any gate: apps/mobile-nitro/src/state/preferences.logic.test.ts
- not run by any gate: apps/mobile/src/features/agent-awareness/notificationNavigation.test.ts
- not run by any gate: apps/mobile/src/features/settings/settings-search.test.ts
- not run by any gate: apps/mobile/src/features/threads/new-task-context-presentation.test.ts
- not run by any gate: apps/mobile/src/features/threads/new-task-flow-provider.test.tsx
- not run by any gate: apps/mobile/src/features/threads/threadList.test.ts
- not run by any gate: apps/mobile/src/lib/nativeMarkdownStream.test.ts
- not run by any gate: apps/mobile/src/state/thread-task-permissions.test.ts
- not run by any gate: apps/mobile/src/state/use-composer-drafts.test.ts
- not run by any gate: apps/server/replays/Codex.replay.test.ts
- not run by any gate: apps/server/src/auth/EnvironmentAuth.test.ts
- not run by any gate: apps/server/src/background/KeepAwake.test.ts
- not run by any gate: apps/server/src/checkpointing/CheckpointStore.test.ts
- not run by any gate: apps/server/src/cli/environment.test.ts
- not run by any gate: apps/server/src/cli/pair.test.ts
- not run by any gate: apps/server/src/cli/thread.test.ts
- not run by any gate: apps/server/src/environment/DirectEndpoints.test.ts
- not run by any gate: apps/server/src/git/GitManager.test.ts
- not run by any gate: apps/server/src/peer/PeerForwarding.test.ts
- not run by any gate: apps/server/src/peer/PeerLinkRequests.test.ts
- not run by any gate: apps/server/src/peer/PeerLinks.test.ts
- not run by any gate: apps/server/src/peer/PeerMcpClient.test.ts
- not run by any gate: apps/server/src/peer/RemoteDelegation.test.ts
- not run by any gate: apps/server/src/project/ProjectService.test.ts
- not run by any gate: apps/server/src/scheduledTasks/ScheduledTaskService.interval.test.ts
- not run by any gate: apps/server/src/scheduledTasks/ScheduledTaskService.test.ts
- not run by any gate: apps/server/src/serverRuntimeStartup.test.ts
- not run by any gate: apps/server/src/sourceControl/sourceControlDefinitions.test.ts
- not run by any gate: apps/server/src/storageCleanup.test.ts
- not run by any gate: apps/server/src/terminal/Manager.test.ts
- not run by any gate: apps/server/src/usage/UsageService.test.ts
- not run by any gate: apps/server/src/usage/usageTranscriptReader.test.ts
- not run by any gate: apps/server/src/vcs/GitVcsDriver.test.ts
- not run by any gate: apps/server/src/vcs/GitVcsDriverCore.test.ts
- not run by any gate: apps/server/src/vcs/VcsDriverRegistry.test.ts
- not run by any gate: apps/server/src/watchDirectoryReplacements.test.ts
- not run by any gate: apps/server/src/workflows/WorkflowAgentLinks.test.ts
- not run by any gate: apps/server/src/workflows/Workflows.test.ts
- not run by any gate: apps/server/src/ws.test.ts
- not run by any gate: apps/web/src/components/ChatMarkdown.permissions.browser.test.tsx
- not run by any gate: apps/web/src/components/ChatView.browser.test.tsx
- not run by any gate: apps/web/src/components/CommandPalette.browser.test.tsx
- not run by any gate: apps/web/src/components/CommandPalette.composition.browser.test.tsx
- not run by any gate: apps/web/src/components/ComposerPromptEditorTiptap.input.browser.test.tsx
- not run by any gate: apps/web/src/components/ProviderUpdatesAction.browser.test.tsx
- not run by any gate: apps/web/src/components/Sidebar.drag.test.ts
- not run by any gate: apps/web/src/components/Sidebar.search.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/AssistantCitationChip.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/ComposerAttachmentStrip.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/ComposerPendingUserInputPanel.navigation.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/MessagesTimeline.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/MessagesTimeline.logic.test.ts
- not run by any gate: apps/web/src/components/chat/ThreadRelationshipsControl.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/markdownStreamBlocks.test.ts
- not run by any gate: apps/web/src/components/chat/queuedMessageEdit.test.ts
- not run by any gate: apps/web/src/components/chat/useChatShortcuts.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/useComposerStash.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/useQueuedRunEdit.browser.test.tsx
- not run by any gate: apps/web/src/components/diffs/DiffFileTree.browser.test.tsx
- not run by any gate: apps/web/src/components/files/AttachmentFilePreview.browser.test.tsx
- not run by any gate: apps/web/src/components/files/BrowserDocumentFrame.browser.test.tsx
- not run by any gate: apps/web/src/components/files/ChunkedMarkdown.test.ts
- not run by any gate: apps/web/src/components/files/FilePreviewPanel.test.ts
- not run by any gate: apps/web/src/components/search/ProjectContentSearchDialog.composition.browser.test.tsx
- not run by any gate: apps/web/src/components/settings/AboutSettingsPanel.browser.test.tsx
- not run by any gate: apps/web/src/components/settings/KeybindingsSettings.browser.test.tsx
- not run by any gate: apps/web/src/components/settings/ProjectSettingsPanel.browser.test.tsx
- not run by any gate: apps/web/src/components/settings/ProjectSettingsPanel.logic.test.ts
- not run by any gate: apps/web/src/components/settings/ProviderSettingsPanel.environment.browser.test.tsx
- not run by any gate: apps/web/src/components/settings/settingsSearch.test.ts
- not run by any gate: apps/web/src/components/sidebar/SidebarUpdatePill.browser.test.tsx
- not run by any gate: apps/web/src/components/sidebar/updateEverything.logic.test.ts
- not run by any gate: apps/web/src/components/ui/sidebar.browser.test.tsx
- not run by any gate: apps/web/src/components/ui/tooltip.browser.test.tsx
- not run by any gate: apps/web/src/contextMenuFallback.keyboard.browser.test.ts
- not run by any gate: apps/web/src/editorLabels.test.ts
- not run by any gate: apps/web/src/hooks/useThreadActionMenu.test.ts
- not run by any gate: apps/web/src/lib/backgroundActivityReporter.test.ts
- not run by any gate: apps/web/src/lib/diffRendering.test.ts
- not run by any gate: apps/web/src/lib/incrementalHighlighting.test.ts
- not run by any gate: apps/web/src/lib/moveDraftToProject.test.ts
- not run by any gate: apps/web/src/lib/terminalFocus.browser.test.ts
- not run by any gate: apps/web/src/lib/terminalFocus.test.ts
- not run by any gate: apps/web/src/lib/visibleClock.test.ts
- not run by any gate: apps/web/src/markdown/wordsHast.test.ts
- not run by any gate: apps/web/src/pierre-icons.test.ts
- not run by any gate: apps/web/src/questionAttachments.test.ts
- not run by any gate: apps/web/src/speech/browserPcmCapture.browser.test.ts
- not run by any gate: apps/web/src/speech/pcmWorklet.test.ts
- not run by any gate: apps/web/src/terminal/ghostty/surface.test.ts
- not run by any gate: apps/web/src/threadSelectionStore.test.ts
- not run by any gate: evals/mcp-tool-use/run.test.ts
- not run by any gate: packages/provider-copilot/src/server/adapter.test.ts
- not run by any gate: packages/provider-core/src/server/maintenanceResolver.test.ts
- not run by any gate: packages/provider-core/src/server/orchestrationInstructions.test.ts
- not run by any gate: packages/provider-muse/src/server/adapter.test.ts
- not run by any gate: packages/provider-opencode/src/server/adapter.test.ts
- not run by any gate: packages/provider-opencode/src/server/driver.test.ts
- not run by any gate: packages/provider-opencode/src/server/toolItems.test.ts
- not run by any gate: packages/provider-pi/src/server/adapter.test.ts
- not run by any gate: packages/source-control-gitcafe/src/shared/definition.test.ts
- not run by any gate: packages/source-control-github/src/server/GitHubIssueTracker.test.ts
- not run by any gate: packages/source-control-github/src/server/GitHubPullRequestApi.test.ts
- not run by any gate: packages/source-control-github/src/server/GitHubPullRequestProvider.test.ts
- not run by any gate: packages/source-control-github/src/shared/definition.test.ts
- not run by any gate: packages/source-control-gitlab/src/shared/referenceAutolinks.test.ts
- not run by any gate: packages/source-control-tanstack-source/src/shared/definition.test.ts
- not run by any gate: packages/ssh/src/tunnel.test.ts
- not run by any gate: packages/tailscale/src/tailscale.test.ts
- not run by any gate: scripts/install.test.ts

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 749 s wall, 1582 s if serial; budget 5 of 12 cores, server lanes 7; min MemAvailable 14516 MB, swap growth 0 MB, peak load 8.8
  pre-gate             checks   start    0 s     19 s   9 jobs PASS  |#
  server-tests         whole    start   40 s    310 s   8 jobs PASS  |   #########################
  server-tsc           whole    start  351 s      2 s   1 job  PASS  |                            #
  web-tests            whole    start  645 s     92 s   1 job  PASS  |                                                    #######
  web-tsc              whole    start  245 s      8 s   1 job  PASS  |                    #
  e2e                  whole    start  554 s     91 s   1 job  PASS  |                                            #######
  personal-client      whole    start   22 s    412 s   3 jobs FLAKY  |  #################################
  hbots-mobile         whole    start   22 s    532 s   3 jobs PASS  |  ###########################################
  hbots-mobile-kotlin  whole    start  253 s     35 s   1 job  PASS  |                    ###
  parity               whole    start  248 s      5 s   1 job  PASS  |                    #
  release-tools        whole    start  288 s     77 s   1 job  PASS  |                       ######
  arm64 build (bg)     android  start  554 s    195 s   1 job  PASS  |                                            ################
```

<!-- gate-timing:end -->
