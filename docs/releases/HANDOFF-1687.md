# 1.68.7: background work status and push holdback (no new upstream)

Branch `fix/hbots-bg-status-push` from `cbb1a261bbc` (`personal-bots/main`, live 1.68.6). Built and shipped by Neon with Harout's explicit OK in thread `76666aea-7e2a-4439-b69c-54a945226018`.

- Release `3b6a25faecae` (full `3b6a25faecae27c5f7a966040cbc3ef94e9de031`), rollback `c3aea76d7252` (live 1.68.6).
- Schema migration 225 -> 225: no migration and no schema change (backup skipped).
- Track: full. The phone app changes, so a new arm64 APK is published and phones update themselves.

## What changes for Harout

Direct chats with running background commands (such as Antigravity detached shell tasks) now stay marked **Working in background** instead of flipping to **Idle**, and no longer buzz your phone early before the bot finishes its final reply.

- **Server (`backgroundLiveness` and push holdback):** `backgroundLivenessOf` reports `"working"` only for completion-holding background work (`backgroundWorkHoldsCompletion`) that does not wait on user action (`!backgroundWorkNeedsUserAction`), keeping `"monitoring"` for passive monitors, unawaited daemons/dev servers, and `needsUserAction` waits. `TurnEnded` marks `waitingOnBackground: true` while `"working"` background tasks remain, and `PersonalPushService.notifyChatReply` holds back intermediate `chat-reply` notifications until the follow-up wake turn finishes cleanly.
- **Android app and shared client (`packages/personal-client`, `apps/hbots-mobile`):** `isThreadWorkingInBackground(shell)` (`shell.backgroundLiveness === "working"` when not rate-limited) is wired into the Bots list, chat header, chat chips, chat settings, bot threads list, working threads list, and Team live bots.

## Compatibility

- **Wire format:** Reuses the existing `backgroundLiveness: "working" | "monitoring" | null` field on `OrchestrationThreadShell`; no contract or schema changes.
- **Old phone on new server:** Older phones ignore `backgroundLiveness` as before while still benefiting from the server-side premature-push holdback.
- **New phone on old server:** Reads `backgroundLiveness` cleanly when present and falls back to existing task/turn status otherwise.

## Verification

- Sealed gates on `3b6a25faecae`: 8 of 8 selected/whole gates PASS (`server-tests` 225 files, `server-tsc`, `web-tests`, `web-tsc`, `e2e` 12 journeys, `personal-client`, `hbots-mobile`, `parity`; `hbots-mobile-kotlin` and `release-tools` skipped by scope).
- Targeted unit tests added in `PersonalEngineV2.test.ts`, `PersonalPushService.test.ts`, `botSummaries.background.test.ts`, `chatModel.test.ts`, and `workingThreads.test.ts`.
- Signed arm64 release APK built on this laptop (`dev-team/qa/hbots-1687-bg-status/hbots-1.68.7-arm64-release.apk`, 55,041,101 bytes, sha256 `b887651ced84bc788733f6ff1545117a332e129d4e6060e8c792b7d6c406d41c`, versionCode `1068007`, `arm64-v8a` only, `check-bundle-duplicates.ts` + `verify-apk.mjs` + `apksigner` vs `release-cert.sha256` PASS). Note: the background arm64 step inside `gate-evidence` failed only at the final path check because `HBOTS_APK_OUT` pointed at the QA copy path instead of Gradle's output path; Gradle itself exited `BUILD SUCCESSFUL`, and all post-build APK checks passed on the built artifact.

## Gate evidence

<!-- gate-evidence:begin sha=3b6a25faecae27c5f7a966040cbc3ef94e9de031 release=3b6a25faecae json-sha256=19925c41d38e1e69040cb770b5b94ec2f0cd143b6e2a1724a51935899ec50260 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/personal/engine/PersonalEngine.ts, apps/server/src/personal/engine/PersonalEngineV2.test.ts, apps/server/src/personal/engine/PersonalThreadShellV2.ts, apps/server/src/personal/engine/personalThreadEventsV2.ts, ...; selected 225 test files
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, selected: e2e inputs changed: apps/server/src/personal/engine/PersonalEngine.ts, apps/server/src/personal/engine/PersonalEngineV2.test.ts, apps/server/src/personal/engine/PersonalThreadShellV2.ts, apps/server/src/personal/engine/personalThreadEventsV2.ts, ...; selected 12 journeys
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 883 s wall, 2378 s if serial; budget 7 of 12 cores, server lanes 4; min MemAvailable 10476 MB, swap growth 2074 MB, peak load 19.7
  preflight            guards   start    0 s      9 s   1 job  PASS  |#
  server-tests         selected start    9 s    846 s  12 jobs PASS  | #########################################################
  server-tsc           whole    start  261 s    622 s   1 job  PASS  |                  ##########################################
  web-tests            whole    start    9 s    154 s   1 job  PASS  | ##########
  web-tsc              whole    start  394 s    167 s   1 job  PASS  |                           ###########
  e2e                  selected start    0 s    394 s   1 job  PASS  |###########################
  personal-client      whole    start    9 s     60 s   1 job  PASS  | ####
  hbots-mobile         whole    start  163 s     98 s   1 job  PASS  |           #######
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start  394 s     28 s   1 job  PASS  |                           ##
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  261 s    570 s   1 job  FAIL  |                  #######################################
```

<!-- gate-timing:end -->
