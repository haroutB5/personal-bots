# 1.68.26: the Android review fixes, and 1.68.25 (a bot waiting for a release can no longer hold it up)

Branch `release/hbots-16826` from `release/hbots-16825` (`6267e78ac77`, prepared, never live), with `fix/hbots-android-review-7` (`f7f76766017`) merged in. Built by Opuser, code of both branches approved by Opusito, prepared on 28 Dec 2026 with `hbots ship`. Harout's OK, 28 Dec 2026, in chat fbbfff4f-1f32-4ec3-918c-b39481e53cec: "Yes, restart hbots and ship 1.68.26 when all checks pass".

- Rollback `04e80c0d0a2f` (live 1.68.24). One restart ships 1.68.25 and 1.68.26 together. `release/hbots-16825` and its seal are untouched. If 1.68.25 goes live alone first, this release must be prepared again: its rollback changes.
- No schema change (266).
- Track: full, new phone app (the live one is 1.68.23).
- Release tools change (from 1.68.25): after it is live, run `release-install.mjs --apply` (heavy-job.sh, runner `lib/idle.mjs` and `lib/activity.mjs`).

## What changes for Harout, phone app (1.68.26)

- **App lock covers everything.** Open sheets and system dialogs ("Sign out this phone?") stayed usable on top of the lock screen. A sheet comes back after the unlock; a dialog is dismissed, never answered.
- The App lock, Voice languages and account name sheets open on screen. They sat mostly below its edge.
- Back closes an open sheet, not the page under it.
- **Quick typing keeps every letter** in the New chat, Rename chat, account name and languages fields.
- Scrolled up in a chat, the text you read stays where it is when a reply arrives below.
- "Context used" under a reply opens that reply's context.
- Deleting several logins or memories says how many could not be deleted, and keeps those selected.
- At large text a bot's name wins the room in the list over its model label.

## What changes for Harout, server (1.68.25)

- A bot that is refused work while a release waits ends its turn, and hbots wakes its chat when the release is live, rolled back or stopped.
- A bot that still tries to wait for the release in a loop is refused (Claude bots). A wait that already runs stops counting as work.
- The "still waiting" notice names the bot, chat and task that hold the release.
- How it works and the fault behind it: `HANDOFF-16825.md`.

## New chat and Rename chat

- Opened from the main tabs, both sheets draw in the sheet host of `AppShell`, one commit after their owner. The field was handed the text from before the last key, and React Native wrote that back.
- On the build without the change (`f7f76766017`), Android 17 emulator: 4 of 8 quick entries lost letters in each sheet ("Gemini test" became "Gei test").
- Both fields now go through `SheetText`. Two new tests, one per sheet, fail without it.
- The model search in Edit bot has a text field in an inline sheet too, but no sheet host around it, so it is not affected.

## Release tool fault found on the way

- The first run passed all ten gates but left no app. The Kotlin gate's prebuild clears `android/`, and the signed app was being built in that folder. It takes a release that changes Kotlin and a Kotlin gate that starts late.
- `hbots ship` and the nightly sync now build the app after that gate. A test checks that every gate that works in `android/` is waited for.

## Checks on this release, besides the gates below

Run by `hbots ship` on the staged release and on the signed app it built:

- `server`: 1.68.24 -> 1.68.26 -> restart in the middle of a turn -> 1.68.24 on a copy of the live database, and the first message answered by real Claude bots.
- `no-stuck-release`: the 18 checks of 1.68.25 with real Claude bots and a fake armed release.
- `phone-flows`: all 19 phone flows, two Android 17 emulators.
- `phone-probes`: the seven review fixes, App lock with a sheet and with a system dialog included, and quick typing in New chat and Rename chat.

The phone flows ran twice on the same app and commit, with no limit changed. The first run failed 7 of 19 while other builds held the load at 15 to 18: a chat took 1370 ms to open (432 to 646 ms in every earlier run of a signed app), and Send was tapped while still grey, before the app had taken in the typed text. On a quiet machine all 19 passed at normal speed.

Logs: `dev-team/qa/hbots-ship-1.68.26/ship/check-*.log`, screenshots in `dev-team/qa/hbots-16826/emulator/`.

## Not in this release

- The reading position still moves inside a reply that is being written.
- Settings > Providers: "Renamed to ..." is shown under the last account row, so it can sit just below the edge of the screen. The rename itself works. It was already so in 1.68.23.

## Not proven

- The phone checks ran on emulators with a throwaway server and a fake Claude CLI, not on Harout's phone, and installed the app fresh.
- The wake-up for a delegated task with real bots (unit tests only).
- Codex and OpenCode bots: the release-wait hook is Claude only. A wait hidden in a script file or a Python loop is not seen.

## Gate evidence

<!-- gate-evidence:begin sha=6f1bcb261f7c8c7a6d2a22ac628928c2735e16f0 release=6f1bcb261f7c json-sha256=c3b79eeced096e08807e6c94bb0a93169b2f132112248db7b6ec6bc0f943399d result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts, apps/server/src/personal/activity/ServerActivityReport.test.ts, apps/server/src/personal/activity/ServerActivityReport.ts, apps/server/src/personal/providerHooks/claudeQueryOptions.test.ts, ...; selected 251 test files
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, selected: e2e inputs changed: apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts, apps/server/src/personal/activity/ServerActivityReport.test.ts, apps/server/src/personal/activity/ServerActivityReport.ts, apps/server/src/personal/providerHooks/claudeQueryOptions.test.ts, ...; selected 12 journeys
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: PASS, selected: hbots-mobile-kotlin inputs changed: apps/hbots-mobile/modules/hbots-secure/android/src/main/java/expo/modules/hbotssecure/HbotsSecureModule.kt; selected 1 Gradle tasks
- parity: PASS, exit 0
- release-tools: PASS, selected: release-tools inputs changed: apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts, apps/server/src/personal/activity/ServerActivityReport.test.ts, apps/server/src/personal/activity/ServerActivityReport.ts, apps/server/src/personal/providerHooks/claudeQueryOptions.test.ts, ...; selected 24 test files

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 652 s wall, 1358 s if serial; budget 5 of 12 cores, server lanes 7; min MemAvailable 8738 MB, swap growth 36 MB, peak load 13.2
  pre-gate             checks   start    0 s     15 s  10 jobs PASS  |#
  server-tests         selected start   18 s    213 s  22 jobs PASS  |  ####################
  server-tsc           whole    start  231 s      3 s   1 job  PASS  |                     #
  web-tests            whole    start  444 s    118 s   1 job  PASS  |                                         ###########
  web-tsc              whole    start  184 s      6 s   1 job  PASS  |                 #
  e2e                  selected start  345 s     99 s   1 job  PASS  |                                #########
  personal-client      whole    start  181 s    472 s   3 jobs PASS  |                 ###########################################
  hbots-mobile         whole    start   18 s    327 s   3 jobs PASS  |  ##############################
  hbots-mobile-kotlin  selected start  235 s     23 s   1 job  PASS  |                      ##
  parity               whole    start  190 s      2 s   1 job  PASS  |                  #
  release-tools        selected start  196 s     78 s   1 job  PASS  |                  #######
  arm64 build (bg)     android  start  345 s    250 s   1 job  PASS  |                                #######################
```

<!-- gate-timing:end -->
