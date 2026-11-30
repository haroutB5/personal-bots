# 1.67.77: a chat only sees its own goals

Branch `opuser/hbots-16777` from trunk `337736e58c` (1.67.76 live, release `946ce99a08d5`, the rollback), built in worktree `_wt/hbots-slot-1`. Release `b4c722d4c207`. **No schema migration** (165/165), no data step. Server only: the release track is server-only (no new APK or latest.json; the arm64 build and the 14 emulator flows were still run as proof).

Built by Opuser for Opusito. Asked by Harout on 30 Nov: "This is the 3rd time I tell you don't tell me about tasks in other chats. Can you fix this btw? ... Each chat should be separate and only you can check them if I ask you to or if you have a dependency or task running in them that is needed in your main chat."

## What changed

- `60f58aa21c` A lead's turn context listed every open goal the lead keeps, in every chat ("Open projects (yours, kept with update_project)", prepended to every message), so the lead reported Garmin, Matchday and tennis goals in the hbots chat. New repository read `listOpenForChat` (lead and `thread_id` equal to the chat). The turn block, now "Open projects in this chat (yours, kept with update_project):", lists only that chat's open goals; a chat with none gets no block. `update_project`'s `openProjects` and the unknown-name errors of `update_project` close and `delegate_task` name only this chat's open goals. Goals with no chat or in other chats are not listed. A goal is still found by its name from any chat, and `list_tasks`, `get_task` and `list_bot_chats` are unchanged, so other chats stay reachable on request.
- `b4c722d4c2` Version 1.67.77.

## Known and left for later

- **A name used in another chat moves that goal here.** Open goal names are unique per lead across chats, and `update_project` with a name another chat already uses updates that goal and moves its `thread_id` to this chat, without saying so (old behaviour; more likely now the lead cannot see the other chats' names). Follow-up: say so in the result. Review N1.
- **A delegation whose title matches another chat's open goal joins it** (autoGoal looks names up across chats) without moving it, so that work is not listed in this chat. Old edge case. Review N2.
- **Goals with no chat (`thread_id` NULL) appear in no chat's list.** They still close by the owner's buttons, the sweeps or a by-name call. Review N3.
- `listOpenForLead` is now used only by a test (review N4). No test for the goal-moves-chat path; the tool test reads `openProjects` with a regex (review N5).

## Verification

- **Tests:** `PersonalTurnContext.test.ts` "a lead's turn lists only the open goals of the chat it is in": goals in chats A and B and one with no chat; chat A's context lists only A's goal, B only B's, a chat with no goals gets no "Open projects" block. `projectHandlers.test.ts`: `update_project`'s `openProjects` lists only this chat's goals, the `delegate_task` unknown-name error names only this chat's goals, and a goal of another chat is still joined by its name. `PersonalProjectRepository.test.ts`: `listOpenForChat` leaves out other chats, no-chat goals, closed goals and another lead's goals. Targeted run 8 files, 129 tests pass; the two new turn and tool tests fail on the old source (`qa/hbots-16777/negative-old-source.log`).
- **Full gates:** PASS, 710 s with the background arm64 build (table below).
- **arm64:** `qa/hbots-16777/hbots-1.67.77-arm64-release.apk`, sha256 `7a00f2a88d87fe6b68321cdb23ab33377baa2943c51443b4115b3207ebcd430f` (not published: server-only track).
- **14 emulator flows:** 14 PASS, 0 FAIL in 270 s against the staged release, x86 QA APK `qa/hbots-16777/apk/hbots-release-qa-b4c722d4c207-x86_64-qa.apk` (`qa/hbots-16777/emulator/hbots-16777-release-qa-b4c722d4c207-20261130T231408Z`). Emulator stopped after ("emulator free").
- **Review (one Claude subagent, not Fable):** `qa/hbots-16777/review/REVIEW.md`, no blocking findings; the non-blocking ones are listed above.

## Gate evidence

<!-- gate-evidence:begin sha=b4c722d4c207ac61c58c98862faa9e63b526be2d release=b4c722d4c207 json-sha256=677e7fece053c06477794280cfac1fd54aaa327693adf64c2d84716b84a0225e result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/mcp/toolkits/bots/handlers.ts, apps/server/src/mcp/toolkits/bots/projectHandlers.test.ts, apps/server/src/personal/projects/PersonalProjectRepository.test.ts, apps/server/src/personal/projects/PersonalProjectRepository.ts, ...; selected 235 test files
- server-tsc: PASS, exit 0
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- e2e: PASS, selected: e2e inputs changed: apps/server/src/mcp/toolkits/bots/handlers.ts, apps/server/src/mcp/toolkits/bots/projectHandlers.test.ts, apps/server/src/personal/projects/PersonalProjectRepository.test.ts, apps/server/src/personal/projects/PersonalProjectRepository.ts, ...; selected 12 journeys
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: SKIPPED, skip: no changed path is an input of parity: apps/web, apps/hbots-mobile, packages/personal-client, scripts/personal/parity (not apps/hbots-mobile/package.json, scripts/personal/parity/parity.json)
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 706 s wall, 1086 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 14568 MB, swap growth 153 MB, peak load 8.8
  preflight            guards   start    0 s      8 s   1 job  PASS  |#
  server-tests         selected start    8 s    502 s  12 jobs PASS  | ###########################################
  server-tsc           whole    start    0 s    202 s   1 job  PASS  |#################
  web-tests            skip     start    0 s      0 s   0 jobs SKIP  |
  web-tsc              skip     start    0 s      0 s   0 jobs SKIP  |
  e2e                  selected start    8 s    295 s   1 job  PASS  | #########################
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start  440 s     78 s   1 job  PASS  |                                     #######
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               skip     start    0 s      0 s   0 jobs SKIP  |
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  518 s    189 s   1 job  PASS  |                                            ################
```

<!-- gate-timing:end -->
