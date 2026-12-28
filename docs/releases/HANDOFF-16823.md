# 1.68.23: answers in the middle of a turn, and T3 Code nightly 20261228.6911 (262 changes)

Branch `release/hbots-16823` from `9b7b3e9b908` (`fix/hbots-midturn-reply`, which sits on 1.68.22 and holds `fix/hbots-test-fixes`). Merge commit `a83fd1eae72`. Prepared by Opuser on 28 Dec 2026 with `hbots ship`. **Staged, not released: Harout has not approved the ship yet.**

- Release `6882833e3226`, rollback `5fcfd0c4df6b` (live 1.68.22).
- Schema migration 264 -> 266: two indexes rebuilt with one more column, one new table. No row changes.
- Track: full (new APK).

## What changes for Harout

- **A bot answers a message you send while it works at once**, in the chat, and then carries on. You get one alert for that answer and one for the final reply.
- **A chat keeps waiting for a command that moved to the background when you wrote mid-turn** (upstream). The bot shows "Working in background" until the command ends, and the alert for the final reply comes then, not before.
- **Stop is more reliable** (upstream): it reaches running subagents in busy chats, a turn that starts just after Stop, and OpenCode work that was just starting.
- **A `/compact` cut off by a restart is tried again**, and the messages waiting behind it are then sent in order (upstream).
- **The live browser picture on the phone no longer stays dark and blurred** on a page that does not move, most often after turning the phone back from landscape. "Take control" shows again (our own fault, also in 1.68.22).
- Coding chats only: "create a new worktree and do X there" moves the chat into that worktree, and OpenCode's own subagents get T3 Code's instructions. Bots get neither.

## Decisions, in `held-upstream.json`

- Held `connect-session-lifetime-spread`: a T3 Connect sign-in lasts exactly 60 minutes on every device. Test with 20 devices.
- Held, added to `cleanup-frees-packages-in-kept-worktrees`: `a0a80c4911d` (deletes packages in place when the disk is full). Its only caller is the held path, so a kept worktree stays untouched.
- Accepted `codex-config-default-effort`: no `config.toml` exists for the Codex that hbots uses, and that provider is off, so nothing changes today. A `~/.codex/config.toml` written later would set the starting effort.
- Accepted `new-worktree-request-moves-thread` and `opencode-subagent-instructions` for coding chats only, each with a test that a bot is left out.
- Accepted migrations 189 and 190 as 265 and 266.

## The database and the way back

- On a copy of the live database the upgrade takes 1.1 s; the first start took 2.6 s against 1.8 s for the next one. All 141 tables keep their row counts; only the migration list grows by two. `launch_notices` is new.
- **1.68.22 opens the upgraded database.** Going back needs no restore. All 81 index names its queries force still exist, and the two rebuilt ones are still full indexes. A full run 1.68.22 -> 1.68.23 -> restart in the middle of a turn -> 1.68.22 passed: old chats open and answer at each step.

## Merged by hand (12 files)

- `EnvironmentAuth.ts` and its test: our session policy stays, upstream's 50 to 60 minute spread is out.
- `Orchestrator.ts`: both sides' imports; upstream's body merged by itself.
- `RestartContinuation.ts`: upstream's restart note plus our check for a turn lost with its provider server.
- `Migrations.ts`: renumbered by the script.
- `CodexManagedProvider.ts`: our maintenance import plus upstream's config watcher.
- `provider-opencode` v2 `adapter.ts`: our extra MCP servers now go through upstream's add and remove queue. One whose add failed or came late is still removed afterwards; before, it could stay registered.
- `OpenCode2Adapter.test.ts`: both sides' tests. `sheet.tsx`: both sides' props. `appInit.tsx`: our bot history around upstream's embedded-page skip.
- `agentContextBudget.json` measured again. `pnpm-lock.yaml`: ours, with upstream's four patch hashes and the new `infra/status` package.
- All 93 files both sides changed were compared line by line: none of our lines lost by accident.

## Fault found and fixed

- The browser driver took a 16 px test screenshot right after a screencast started, and Chrome sent it to the viewer as a frame. On a still page it was often the only one. Phone flow 15 failed on it twice. In real Brave it was the only frame in 21 of 40 openings before the fix and in none of 60 after. The scale is now read off the sharp frame itself. Three new tests, one in a real Brave; all fail on the old code.
- The release launcher could report REFUSED for a dry run that had just passed: it read the status before it looked whether the runner still ran. **The installed copy gets the fix with the next `release-install.mjs --apply`, after this release is on main.**
- Two tests that failed only now and then: the phone's translation set-up tests shared a worker, and the release tool's test server could lose its port to another program. No app code.

## Budgets (measured)

- Bots: app rules 8,647 bytes and 89 tools, both unchanged. Tool list 71,394 -> 71,393 bytes.
- Coding chats: Claude 6,968 -> 6,965, Codex 8,759 -> 8,756, tool list 67,097 -> 67,231 bytes.

## Checks on `6882833e3226`

- All release gates pass: server 9,795 tests (770 files run, 768 planned, none missing), web 3,066, client packages 5,660, phone 2,541, end-to-end journeys 12 of 12, plus typechecks, Kotlin, parity, release tools and the arm64 build.
- Database rehearsal 264 -> 266 and back; restart in the middle of a turn and way back 35 of 35; shared browser; new chats reach the phone; phone flows 19 of 19 on Android 17.
- The mid-turn answer on the merged build: on screen 0.9 s after the message while the bot still works, still there after reopening the app, there once when the turn ends. Away: one alert for it and one for the final reply.
- By hand: `src/auth` with the migration list 155 passed, `backgroundActivityReporter` 12 passed.

## Needs an OK before it can be sealed

- `fix/hbots-test-fixes` adds `src/auth` to the server gate, and the gates ran with it. The **installed** release tool still has the old folder list, so `prepare` refuses the evidence ("gate server-tests args differ from the recomputed plan"). That is the only complaint; the new list accepts the evidence in full.
- Way out: install the three runner files of this branch first, as was done with an OK for 1.68.12. `qa/hbots-16823/to-ready.sh` does that with a backup and goes to READY; nothing is tested again. Undo: `release-install.mjs --undo`.

## Not proven

- `hbots.service` does not set `T3_BOOT_SERVICE_UNIT`, the name upstream looks for. So apps opened with "Open in" still close when the service restarts. The live unit was not changed.
- The phone checks ran on emulators with a throwaway server and a fake Claude CLI, not on Harout's phone, and installed the app fresh.
- A command that really moves to the background when a message arrives was tested with the adapter's own tests, not with a real Claude session.

## Gate evidence

<!-- gate-evidence:begin sha=6882833e322608c38b66bbf6123593c48db89bf1 release=6882833e3226 json-sha256=9d9d39e3a013fc3bfa7c0cd601c5d943684658c3e54f9d4171b06f9a08ce855f result=PASS -->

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
- not run by any gate: apps/desktop/src/snapShot/DesktopSnapShot.test.ts
- not run by any gate: apps/desktop/src/updates/DesktopUpdates.test.ts
- not run by any gate: apps/desktop/src/window/DesktopWindow.test.ts
- not run by any gate: apps/mobile-nitro/src/navigation/appLinks.test.ts
- not run by any gate: apps/mobile/src/components/ui/Dialog.android.test.tsx
- not run by any gate: apps/mobile/src/features/layout/deferred-navigation.test.ts
- not run by any gate: apps/mobile/src/features/settings/SettingsScheduledTasksRouteScreen.test.tsx
- not run by any gate: apps/mobile/src/features/threads/UsageLimitRecoveryCard.test.tsx
- not run by any gate: apps/mobile/src/features/threads/git/GitBranchesSheet.pagination.test.tsx
- not run by any gate: apps/mobile/src/features/threads/use-composer-command-menu.select.test.tsx
- not run by any gate: apps/mobile/src/reactCompilerCoverage.test.ts
- not run by any gate: apps/server/src/cli/app.test.ts
- not run by any gate: apps/server/src/cli/pair.test.ts
- not run by any gate: apps/server/src/cli/project.test.ts
- not run by any gate: apps/server/src/cli/thread.test.ts
- not run by any gate: apps/server/src/git/GitManager.test.ts
- not run by any gate: apps/server/src/project/ProjectService.test.ts
- not run by any gate: apps/server/src/scheduledTasks/ScheduledTaskService.test.ts
- not run by any gate: apps/server/src/storageCleanup.test.ts
- not run by any gate: apps/server/src/usage/UsageService.test.ts
- not run by any gate: apps/server/src/vcs/GitVcsDriver.test.ts
- not run by any gate: apps/server/src/vcs/GitVcsDriverCore.test.ts
- not run by any gate: apps/server/src/workflows/WorkflowAgentLinks.test.ts
- not run by any gate: apps/server/src/workflows/WorkflowStore.test.ts
- not run by any gate: apps/web/src/components/ChatView.browser.test.tsx
- not run by any gate: apps/web/src/components/CommandPalette.browser.test.tsx
- not run by any gate: apps/web/src/components/ComposerPromptEditorTiptap.input.browser.test.tsx
- not run by any gate: apps/web/src/components/DiffPanel.browser.test.tsx
- not run by any gate: apps/web/src/components/Sidebar.motion.browser.test.ts
- not run by any gate: apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts
- not run by any gate: apps/web/src/components/chat/MessagesTimeline.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/ThreadRelationshipsControl.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/ThreadRelationshipsControl.remote-parent.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/useChatShortcuts.browser.test.tsx
- not run by any gate: apps/web/src/components/chat/useComposerAttachmentIntake.browser.test.tsx
- not run by any gate: apps/web/src/components/diffs/useCodeViewScrollRestore.test.ts
- not run by any gate: apps/web/src/components/files/AttachmentFilePreview.browser.test.tsx
- not run by any gate: apps/web/src/components/files/AttachmentFilePreview.office.browser.test.tsx
- not run by any gate: apps/web/src/components/files/AudioPreview.browser.test.tsx
- not run by any gate: apps/web/src/components/files/FilePreviewPanel.test.ts
- not run by any gate: apps/web/src/components/files/PdfViewer.browser.test.tsx
- not run by any gate: apps/web/src/components/files/PreviewImageContent.browser.test.tsx
- not run by any gate: apps/web/src/components/files/office/sheet-cells.test.ts
- not run by any gate: apps/web/src/components/media/MediaActions.test.tsx
- not run by any gate: apps/web/src/components/media/MediaVideoPlayer.browser.test.tsx
- not run by any gate: apps/web/src/components/pullRequest/PullRequestCodeTab.browser.test.tsx
- not run by any gate: apps/web/src/components/pullRequest/usePullRequestActions.browser.test.tsx
- not run by any gate: apps/web/src/components/settings/KeybindingsSettings.logic.test.ts
- not run by any gate: apps/web/src/components/settings/settingsSearch.test.ts
- not run by any gate: apps/web/src/components/sidebar/updateEverythingRun.test.ts
- not run by any gate: apps/web/src/composer-list-continuation.test.ts
- not run by any gate: apps/web/src/composer-list-split.browser.test.ts
- not run by any gate: apps/web/src/composer-rich-text-doc.test.ts
- not run by any gate: apps/web/src/composerDraftStore.test.ts
- not run by any gate: apps/web/src/hooks/useHandleNewThread.test.ts
- not run by any gate: apps/web/src/lib/baseRefChoices.test.ts
- not run by any gate: apps/web/src/lib/selectionActions.browser.test.ts
- not run by any gate: apps/web/src/markdown/wordsHast.test.ts
- not run by any gate: apps/web/src/pierre-icons.test.ts
- not run by any gate: apps/web/src/terminalUiStateStore.test.ts
- not run by any gate: infra/relay/src/SharedCache.test.ts
- not run by any gate: infra/relay/src/agentActivity/publishShedding.test.ts
- not run by any gate: infra/relay/stories/LiveStage.e2e.test.ts
- not run by any gate: infra/status/src/status.test.ts
- not run by any gate: packages/provider-acp/src/server/clientTerminals.test.ts
- not run by any gate: packages/provider-copilot/src/server/adapter.test.ts
- not run by any gate: packages/provider-core/src/server/McpProviderSessions.test.ts
- not run by any gate: packages/provider-core/src/server/failure.test.ts
- not run by any gate: packages/provider-core/src/server/orchestrationInstructions.test.ts
- not run by any gate: packages/provider-cursor/src/server/adapter.test.ts
- not run by any gate: packages/provider-opencode/src/server/usage.test.ts
- not run by any gate: packages/provider-pi/src/server/adapter.test.ts
- not run by any gate: packages/provider-pi/src/server/mcpExtensionSource.test.ts
- not run by any gate: packages/source-control-forgejo/src/server/ForgejoSourceControlProvider.test.ts
- not run by any gate: packages/source-control-github/src/server/GitHubPullRequestApi.test.ts
- not run by any gate: packages/source-control-github/src/server/GitHubPullRequestProvider.test.ts
- not run by any gate: packages/source-control-github/src/server/GitHubSourceControlProvider.test.ts
- not run by any gate: scripts/install.test.ts
- not run by any gate: scripts/personal/testing/fake-claude/cli.test.mjs
- gate command changed in this change: server-tests; the base command runs
- gate command changed in this change: web-tests; the base command runs

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 900 s wall, 1949 s if serial; budget 5 of 12 cores, server lanes 7; min MemAvailable 6593 MB, swap growth 164 MB, peak load 21.9
  pre-gate             checks   start    0 s     25 s  11 jobs PASS  |##
  server-tests         whole    start   41 s    472 s   8 jobs PASS  |   ###############################
  server-tsc           whole    start  897 s      2 s   1 job  PASS  |                                                            #
  web-tests            whole    start  641 s    151 s   1 job  PASS  |                                           ##########
  web-tsc              whole    start  346 s      4 s   1 job  PASS  |                       #
  e2e                  whole    start  791 s    106 s   1 job  PASS  |                                                     #######
  personal-client      whole    start   28 s    613 s   3 jobs PASS  |  #########################################
  hbots-mobile         whole    start   28 s    458 s   3 jobs PASS  |  ###############################
  hbots-mobile-kotlin  whole    start  366 s     31 s   1 job  PASS  |                        ##
  parity               whole    start  350 s      1 s   1 job  PASS  |                       #
  release-tools        whole    start   63 s     87 s   1 job  PASS  |    ######
  arm64 build (bg)     android  start  486 s    264 s   1 job  PASS  |                                ##################
```

<!-- gate-timing:end -->
