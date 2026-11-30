# 1.67.76: goals that close, no rules box in chats, no picture-in-picture, a double Back that stays in the app

Branch `opuser/hbots-16776` from trunk `671a2675ea` (1.67.75 live, release `10f074e426ff`, the rollback), built in worktree `_wt/hbots-slot-1`. Release `946ce99a08d5`. **No schema migration** (165/165). Two one-off data steps run at server start, each idempotent: the archived-chat goal sweep (every start, closes only open goals of chats archived by hand) and the 1.67.76 rules cleanup (once, marker `rules-cleanup-1.67.76` in `personal_meta`). Server and phone app changed; a phone release with the signed arm64 APK.

Built by Opuser for Opusito. Asked by Harout on 30 Nov: the goals fixes, removing picture-in-picture, the 1.67.75 P2, "How do I get rid of this rule box? Fix it", and "Remove the 9 and move the Matchday rules" (then "Ok" to a one-time live-data step).

## What changed

**Goals (server)**

- `9d384ed231` Archiving a chat closes its open goals: done when every step is done and no linked task is running, queued or waiting, else dropped. Unarchive does not reopen. A start sweep (PersonalGoalKeeper, every start, idempotent) closes open goals of chats already archived. A goal cannot be closed as done while a linked task is running, queued or waiting on the user ("…still has 2 tasks running or queued: …"); dropped is allowed. The owner's Done button is unchanged.
- `63e3a0e71f` `update_project` takes `taskIds` (at most 8): unfinished tasks of the lead's own team join the goal. Ended tasks, other teams' tasks and tasks in another open goal are refused with a reason; a task in a closed goal can move. Tool text trimmed: context budget 65762 → 65759.
- `c54a77038f`, `36d5af69a7` (review P1 and P2s): a goal follows the chat it was last updated from, often a delegated-task chat the task sweep auto-archives after 48 h. The auto-archive keeps goals open and the start sweep skips auto-archived chats; a chat archived by hand closes its goals even if it was auto-archived once. The lead's own running task no longer blocks closing as done in the same turn.

**Rules (server and phone)**

- `087a1ffdd6` The rules meter counts live bots only: the "dev (39 bots)" row was all deleted bots and raised the 80% warning alone.
- `8018b8777e`, `36d5af69a7` In a chat, the near level shows nothing (the full card stays on the Memory screen). When rules are left out, one line: "N rules are over the limit, left out of some chats · View" (the usage covers every bot, so not "this chat"). View opens Memory; X hides it for that chat until the left-out set changes.
- `070241f549` One-off at start (owner-approved): archives the 9 named preferences and moves the 6 Matchday preferences from team "dev" to shared (content, apps and created_at kept). Archived **the way forget_memory does** (`superseded_at` plus a reason, `deleted_at` untouched) because that is what lists them under Archived and lets Restore bring them back; the brief said "set deleted_at as forget_memory does", but `deleted_at` would make them unrestorable (both round-2 review and code agree: `memoryPersistence.ts` forget and restore). One transaction with its marker; missing, already archived or moved ids are skipped and listed in the log line "personal rules cleanup 1.67.76: done" and in the marker.

**Phone**

- `52e5a63811` Picture-in-picture removed: JS, the hbots-liveview Kotlin controller and plan, the config plugin and its manifest flag, the APK check and the tests. The inline live view still pauses when the app is in the background, on another tab or under full screen, and resumes on return.
- `737cb8ad78`, `518ad6c57d` The 1.67.75 P2: the second Back of a quick double Back reached JS during the native slide, settled the leaving chat and fell through to Android, which put the app in the background from the Tasks tab. A Back that settles the pop at the stack's root is now handled; with a screen beneath, the navigator pops it (review P2).
- `dcf52c4d77`, `946ce99a08` Flow 8 presses Back twice quickly from the Tasks tab and fails if the app leaves the foreground or took no native pop.

## Known and left for later

- **The rules line in a chat has no emulator record.** The QA server's rules are under the limit, so none of the 14 flows shows the "over" line; the component is covered by `RulesUsageCard.test.ts` (near and ok render nothing; over shows one line, View opens Memory, X holds until the left-out set changes). Round-2 review R11, should-fix.
- **The chat line counts every bot.** The usage is global (the top 3 bot groups, as if every app were active), so the line says "some chats", not this chat's bot. Showing it only for the chat's own bot needs a per-bot usage read (round-2 P3).
- **A goal closed on archive as dropped can be one whose own task was still running** at that moment (round-1 P3). Unarchive does not reopen a goal.
- **Archived rules sort by their old updated_at** in Archived, so the 9 may sit past the first page, as forget_memory's do (round-2 P3).
- **update_project ignores a failed link of the lead's own running task** (as before 1.67.76); a failed link of a named taskIds task is reported (round-1 P3).
- **The double Back from the Tasks tab lands on Tasks or on Chats.** On Tasks when the second Back settles the slide, on Chats when the pop's own event reached JS first (a plain Back from a non-first tab). Both keep the app open; 1.67.75 put it in the background. The emulator run landed on Chats; the settle path is proven by `nativeBackRuntime.test.ts` (fails before the fix).
- **e2e `offline-screens` flaked once** (locator timeout, `qa/hbots-16776/e2e-flake-946ce99a08d5-run1.log`) on 946ce99a08d5; the same code had passed on 36d5af69a72d (diff: flow 8's drive.py only), and the rerun passed 12/12.
- **The rerere cache recorded HEAD-side resolutions** for 10 files of an old lint-staged stash (`stash@{0}`) that a mistyped `git stash pop` applied in the slot; the files were restored from HEAD one by one, the stash is still there, nothing of it is in the branch.

## Release notes for the phone

The big rules box is gone from the top of chats: a chat now shows one small line only when some rules are actually left out, with View to open Memory and X to hide it. The rules meter no longer counts deleted bots, and the 9 rules you picked are archived (restorable under Archived) while the 6 Matchday rules now apply to every bot. Archiving a chat closes its open goals, and goals left open in chats you already archived are closed once. A goal can no longer be marked done while one of its tasks is still running or queued, and team leads can add any unfinished task of their team to a goal. Picture-in-picture is gone from the Computer live view; it still pauses in the background and resumes when you come back. A quick double Back from the Tasks tab no longer sends the app to the background.

## Verification

- **Full gates:** PASS, 728 s with the background arm64 build, release `946ce99a08d5` (the first run's e2e flake above; the earlier staging `36d5af69a72d` also passed every gate).
- **arm64:** `qa/hbots-16776/hbots-1.67.76-arm64-release.apk`, sha256 in `apk.sha256`. Manifest: no `supportsPictureInPicture`; `configChanges` 0x80000fb0, the same as 1.67.75.
- **x86 QA APK:** `qa/hbots-16776/apk/hbots-release-qa-946ce99a08d5-x86_64-qa.apk`.
- **14 emulator flows:** 14 PASS, 0 FAIL against the staged release (`qa/hbots-16776/emulator/hbots-16776-release-qa-946ce99a08d5-20261130T223942Z`). Flow 8: a quick double Back from the Tasks tab (29 ms apart, native pop) left the app open on Chats; Back then a tap 26 ms later opened Planner.
- **Goals:** `PersonalProjectRepository.test.ts` (done refused with running, queued or waiting tasks, the caller's own task excepted; start sweep closes done/dropped, skips live, no-chat and auto-archived chats, idempotent; a chat archived by hand closes its goal even if auto-archived once), `PersonalBotService.test.ts` (archive closes, unarchive keeps closed, keepGoals keeps open), `PersonalGoalKeeper.test.ts` (sweep at start even with schedulers off; a failure only logs), `projectHandlers.test.ts` (taskIds: links team tasks, refuses ended, other-team, in-another-goal; own task does not block done), `PersonalTaskRepository.linkProject.test.ts`.
- **Rules:** `PersonalMemoryService.apps.test.ts` (a team of only deleted bots has no row and no warning: fails before the fix, `rules-deleted-bots-before-fix.log`), `rulesCleanup16776.test.ts` (fixture DB: 6 archived and 4 shared, missing, deleted, forgotten and already-shared ids skipped, unrelated rule untouched, second run a no-op), `RulesUsageCard.test.ts`.
- **Picture-in-picture:** no PiP code, flag or test left in `apps/hbots-mobile`; `computerScreenModel.test.ts` covers the inline pause and resume (background, other tab, full screen).
- **Double Back:** `nativeBackRuntime.test.ts` 3/3 (failed before the fix: `double-back-before-fix.log`), `nativeBackNav.test.ts`.
- **Reviews (Claude, not Fable):** `qa/hbots-16776/review/REVIEW.md` (P1 auto-archived goals, P2 own task, P2 deeper-stack Back: fixed) and `REVIEW-2.md` (P2 once-auto-archived chat: fixed; P3s above).

## Gate evidence

<!-- gate-evidence:begin sha=946ce99a08d5194a0966f8b5df3bf3f964bc5927 release=946ce99a08d5 json-sha256=520f1c44841dda6d8ad32c765cccf166b3f9813d9bfd11e0ebebef32a37fe6c9 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/mcp/toolkits/bots/handlers.ts, apps/server/src/mcp/toolkits/bots/projectHandlers.test.ts, apps/server/src/mcp/toolkits/bots/tools.ts, apps/server/src/personal/PersonalBotService.test.ts, ...; selected 240 test files
- server-tsc: PASS, exit 0
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- e2e: PASS, selected: e2e inputs changed: apps/server/src/mcp/toolkits/bots/handlers.ts, apps/server/src/mcp/toolkits/bots/projectHandlers.test.ts, apps/server/src/mcp/toolkits/bots/tools.ts, apps/server/src/personal/PersonalBotService.test.ts, ...; selected 12 journeys
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: PASS, selected: hbots-mobile-kotlin inputs changed: apps/hbots-mobile/app.config.ts, apps/hbots-mobile/modules/hbots-liveview/android/build.gradle, apps/hbots-mobile/modules/hbots-liveview/android/src/main/java/expo/modules/hbotsliveview/HbotsLiveViewModule.kt, apps/hbots-mobile/modules/hbots-liveview/android/src/main/java/expo/modules/hbotsliveview/PipController.kt, ...; selected 13 Gradle tasks
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 723 s wall, 1057 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 14050 MB, swap growth 0 MB, peak load 8
  preflight            guards   start    0 s      5 s   1 job  PASS  |#
  server-tests         selected start    5 s    437 s  12 jobs PASS  |####################################
  server-tsc           whole    start  285 s     40 s   1 job  PASS  |                        ###
  web-tests            skip     start    0 s      0 s   0 jobs SKIP  |
  web-tsc              skip     start    0 s      0 s   0 jobs SKIP  |
  e2e                  selected start    5 s    280 s   1 job  PASS  |#######################
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start  442 s    114 s   1 job  PASS  |                                     #########
  hbots-mobile-kotlin  selected start  371 s    171 s   1 job  PASS  |                               ##############
  parity               whole    start    0 s     11 s   1 job  PASS  |#
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  556 s    167 s   1 job  PASS  |                                              ##############
```

<!-- gate-timing:end -->
