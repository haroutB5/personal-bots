# 1.68.18: bots follow your saved rules again

Branch `release/hbots-16818` (`feat/steady-fast` plus the version bump and this file) from `36e166fc0bb` (personal-bots/main). Built and reviewed on 26 Dec 2026, staged by Opuser for Opusito. **Staged, not released: Harout has not approved the ship yet.**

- Release `8fdad96f402d`, rollback `8828013114d7` (live 1.68.17).
- Schema migration 257 -> 257: no database change, so the runner takes no backup.
- Track: full (new APK), because the phone app changed.

## What changes for Harout

- **Your bots follow your saved rules again.** Since 9 November the app was not putting your saved rules or notes in front of any bot's message. The rules were always stored and visible in Settings, but the bots never saw them. Now every bot gets them, in chats, in tasks and in scheduled jobs.
- If you forget or change a rule, the bot is told that the old one no longer applies.
- When you begin typing in a chat that has been quiet, Antigravity bots start getting ready. Claude bots gain almost nothing from this yet.
- Some screens (saved logins, voice call lists and transcripts, the live line under a running task) no longer wait while the database is busy.
- After a hard reboot hbots starts by itself, instead of mistaking an old process number for a running server.

## What differs from live 1.68.17

**Saved rules (the reason for this release)**

- `7d72c32d362`: the turn context looked for the memory service in a place where it did not exist yet and carried on without it. It is now connected once, when the personal layer is built. A missing memory service is a type error at build, and a server where it is never connected logs an error at first use instead of staying silent.
- `3e06ddb2938`: the lookup also tried to write its usage row on a read-only connection and failed. The row is written outside it.
- `de9f87b2594`, `3032674b822`, `c95575d40c1`, `44f2fcce958`: the full list goes once per conversation the bot really holds, then a one-line reminder with what changed. It goes again after a compaction, a rollback, a failed or stopped send, a replaced conversation, a server restart, and every 20 turns.
- `b82a308b93c`: a full list says that it replaces the one sent before, so a forgotten rule is dropped.
- `71d3cbc82e2`, `bc2a477b5f9`, `967a6763ddd`: the lookup may hold a message for 3 seconds at most, and a busy database no longer costs the message its rules.
- `f6943d8806d`: slash commands inside notes are quoted for Antigravity, which would otherwise run them.
- `23e75646788`: group chats get the usage-limit fallback service.

**The rest**

- `761722001d9`, `5b40b7a0c0a`, `fadd5f8ad61`, `bf40d9a6d30`: session prewarm works, only for a chat at rest, at most three unused sessions; the phone asks on the first keystroke, not on opening a chat.
- `55ec4a2c426`: the screen reads named above moved off the database writer.
- `dbcf6233cc5`: a database COMMIT of 500 ms or more is logged with its cause.
- `c732dc4db3e`, `68b7fed70dd`: the launcher ignores a runtime file from before this boot.
- `277e41bd3b7`, `437e3c97a53`: tests only. `8fdad96f402`: version files only.

Full build notes and both review rounds: `dev-team/qa/hbots-speed-1226/BUILD.md` and `REVIEW.md`. The review's fixes 1 to 7 are all in.

**Do not run the runner's `install.sh` for this release.** It is not needed and would replace the live `heavy-job.sh` with the repo's older copy.

## Checks

- **Saved rule on the staged build** (`e2e-rules.mjs`, fake Claude CLI, no network): a rule saved in one chat was in the next bot turn, a task turn and a routine turn, with exactly one `personal_memory_usage` row each. The same check on live 1.68.17 finds no rule and no row in any of the three.
- **Upgrade and rollback on a copy of the live database** (`upgrade.mjs`, copy deleted): 1.68.17 -> 1.68.18 -> 1.68.17. Each step starts, opens 7 of 7 existing chats, lists the bots and answers in 2 existing chats. The prompt holds 34 rules on 1.68.18 and 0 on 1.68.17. Row counts and the integrity check are unchanged, with no ERROR line. In an earlier run 1.68.17 once took more than 15 s to stop and was killed; it stopped in about 2 s in the final run. A turn whose provider conversation cannot be resumed looks the rules up twice and writes 2 usage rows; a normal turn writes 1 (`resume-rows.mjs`).
- **Gates** on `8fdad96f402d`: all PASS on the first try (1001 s), including 12 of 12 e2e journeys on the real Brave. hbots-mobile-kotlin was skipped because none of its inputs changed. The two test files no gate runs were run by hand: 19 passed.
- **Emulator flows** (x86_64 build of the release commit against the staged server): 19 of 19 PASS (`emulator-run2-1.68.18.out`). The first run had 14 PASS and 5 FAIL. The flow driver compared the bot's whole prompt with the typed text, which only matched while the rules were missing. In all five prompts the owner's text and the skill instruction were intact after the `User message:` label. The driver now skips the app's own context and still needs an exact match on the rest.
- **Prewarm on the first keystroke** (new `VERIFY_PROBE=prewarm`, `emulator-prewarm2-1.68.18.out`): with the chat's idle session stopped, opening the chat for 15 s started nothing. One typed character opened one session after 0.3 s, with no prompt and no run. The send that followed used that session. A Claude session starts its CLI only with the send, so Claude gains almost nothing. The probe's first run failed because it expected a CLI start on the keystroke; the app behaved the same.
- **Signed phone app**: 1.68.18, versionCode 1068018, 55,351,465 bytes, sha256 `a49aaa10a0820aec4f27db77b27f19413559222c12b1746a78a43d50a55af96f`, pinned signer `bf2aaabe...af76f`.
- **Not in this release:** the flow driver fix and the prewarm probe (`426d55d6cdb`, `ac8f1117484`, test files only) are on branch `test/verify-flows-saved-rules`. The seal lets only `docs/releases` follow the gated commit, so merge that branch after the release. Until then, main's own flow driver fails flows 5, 10, 16, 17 and 19 against 1.68.18. The emulator results above used that branch's driver on this release's app and server.

## Not proven

- No real Claude, Codex or Antigravity session: every check used the fake CLI. How a real model reacts to the list was not tried.
- Speed on the live server. On a copy of the live database (from the build round) the lookup added 20 to 55 ms to a message, and 0.7 to 1.9 s to the first one after a start.
- A real hard reboot. The launcher change is covered by tests with a pre-boot runtime file.
- The signed arm64 APK was not seen running. It cannot start on this laptop's x86 emulator; the x86_64 build of the same commit stands in for it.

## Known, accepted

- Forgetting a bot's **only** rule right after a failed or stopped send, or a server restart, is not announced to that chat: there is nothing left to send. The same goes for a forgotten rule of an app that is not active on that turn.
- Messages get longer: a full list is about 10,000 characters, then mostly 1,000 to 5,000 per message for a bot with many notes.
- The parked web app still prewarms on opening a chat. Kill switch for all prewarming: `PB_PERF_OFF=session-prewarm`.
- Voice calls were never affected. They keep their own limit and use only the newest rules that fit.

## Gate evidence

<!-- gate-evidence:begin sha=8fdad96f402df08f58fcf9f5fcefe89f662ff005 release=8fdad96f402d json-sha256=5f9da2d1a1dd4941f94e65756126528b0df2eb615752f2930795cfc0369b9842 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/orchestration-v2/ContextHandoffDelivery.ts, apps/server/src/orchestration-v2/ProviderTurnStartService.ts, apps/server/src/persistence/Sqlite.test.ts, apps/server/src/persistence/Sqlite.ts, ...; selected 607 test files
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, selected: e2e inputs changed: apps/server/src/orchestration-v2/ContextHandoffDelivery.ts, apps/server/src/orchestration-v2/ProviderTurnStartService.ts, apps/server/src/persistence/Sqlite.test.ts, apps/server/src/persistence/Sqlite.ts, ...; selected 12 journeys
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: PASS, selected: release-tools inputs changed: scripts/personal/node/lib/proc.mjs, scripts/personal/node/test/stale-runtime.test.mjs; selected 16 test files
- not run by any gate: packages/shared/src/nodeSqliteWorker.test.ts
- not run by any gate: packages/shared/src/observability.asyncSink.test.ts

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 1001 s wall, 2089 s if serial; budget 7 of 12 cores, server lanes 4; min MemAvailable 3004 MB, swap growth 3746 MB, peak load 31.6
  preflight            guards   start    0 s     13 s   1 job  PASS  |#
  server-tests         selected start   19 s    981 s  12 jobs PASS  | ###########################################################
  server-tsc           whole    start  564 s     67 s   1 job  PASS  |                                  ####
  web-tests            whole    start  428 s    136 s   1 job  PASS  |                          ########
  web-tsc              whole    start  564 s     44 s   1 job  PASS  |                                  ###
  e2e                  selected start   13 s    407 s   1 job  PASS  | ########################
  personal-client      whole    start  564 s     79 s   1 job  PASS  |                                  #####
  hbots-mobile         whole    start   13 s    111 s   1 job  PASS  | #######
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start    0 s     19 s   1 job  PASS  |#
  release-tools        selected start    0 s    233 s   1 job  PASS  |##############
  arm64 build (bg)     android  start  124 s    309 s   1 job  PASS  |       ###################
```

<!-- gate-timing:end -->
