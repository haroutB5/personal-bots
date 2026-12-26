# 1.68.20: the phone chat says when it is not live, a smaller app, and faster release tools

Branch `cicd/all` from `7b4a2aa2c07` (personal-bots/main): `cicd/ship`, `cicd/gates`, `cicd/android` and `fix/mobile-offline-stale-chat`, reviewed by Opusito, plus three commits made while preparing (below). Prepared by Opuser on 26 Dec 2026. **Staged, not released: Harout has not approved the ship yet.**

- Release `2902bf686cfb`, rollback `fdda2e6c1678` (live 1.68.19).
- Schema migration 261 -> 261: no database change, so the runner takes no backup.
- Track: full (new APK).

## What changes for Harout

- **The phone chat no longer looks live when it is not.** While the laptop is away the header says "Offline · last updated 19:35", then "Updating…" until the first fresh data. A drop under 2 seconds changes nothing.
- The helpers chip, the work row and task cards turn grey, Stop is offered only while the chat is live, and the lists say "Was working". Sending still queues.
- **The app download is about 39 MB instead of 55.** Android unpacks the libraries, so the installed app is about 8 MB larger.
- **The emergency stop key stays.** Test servers used to remove it when they stopped. Only the live server sets it now.

Behind it: on a fresh data root the server starts in about 3 s instead of 26 s, and it writes a small `server-activity.json` that says whether it is idle. Send and Stop read correctly in a screen reader.

## The release tools are in the branch, not installed

The new gate runner, `hbots ship`, the safe installer and the Android repack are only files in the repository until `release-install.mjs` runs, after a separate OK. This release was gated, sealed and prepared with the tools that shipped 1.68.19. `HBOTS_REPACK` and `HBOTS_ASYNC_VERIFY` were off, and the APK is a full Gradle build.

## Changed while preparing

- `41dab659683`: the branch planner picked 39 release-tool test files, the installed one 38, so the seal would have refused. `gate-runner.test.mjs` is now loaded by `tools.test.mjs`: it still runs, and both planners agree.
- `6e874bc9cf9`: removed the outdated `node-pty-beta` hold. The server, the lockfile and the live release already use 1.2.0-beta.15.
- `2902bf686cf`: version 1.68.20.

## Traps checked

- `PINS.json` left the repository. The installed runner reads the copy beside itself, and neither the seal, the evidence tools nor the finisher read the one in the repo.
- The installed runner counts any program on port 38472 as a second server, also on `[::1]`. The fix (`d5bde37abdf`) is in this branch but not installed. `ship/preflight.sh`, which `arm.sh` runs first, refuses while an emulator runs or the port has more than one owner. **Start no emulator between arming and `live_verified`.**
- The planner reports the test-line budget (over 400) in report mode, which does not block. No limit was changed.

## Checks

All on `2902bf686cfb`, 26 Dec 2026.

| Check                                                | Result                                                                                                                           | Time  |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----- |
| Stage                                                | clean, not activated                                                                                                             | 37 s  |
| Gates                                                | all 7 planned gates pass, first run                                                                                              | 462 s |
| Rehearsal on a copy of the live database (2.78 GB)   | 261 -> 261, 142 tables, no row count differs, integrity ok; 1.68.19 opens it again                                               | 68 s  |
| 1.68.19 -> 1.68.20 -> 1.68.19 on a copy              | pass: existing chats open and answer, saved rules reach the prompt                                                               | 73 s  |
| arm64 release APK                                    | `82ad75c09572b0f0daf474d4bd7f62dc9dc228f33b7903291b773380dfd14b98`, 39,739,169 bytes, release key, `check-apk` ok, not published | 151 s |
| 19 phone flows on that APK, two Android 17 emulators | 19 pass                                                                                                                          | 336 s |

The upgrade check first reported FAIL, twice, on the 1.68.19 step or a cold copy: it counted "Recovering provider context" log lines from an unrelated chat. The check now counts per chat, and the full run passed. The product was not changed for it.

## Not proven

- No phone flow covers "Offline · last updated" and "Updating…". They are covered by the app's unit tests, not on this APK.
- The flows ran on emulators with a throwaway server, not on Harout's phone, and installed the app fresh, not over 1.68.19.
- The switch of the live server itself, and the stop key staying after it, can only be seen at the release.

## Next release

- Drop `idx_orch_events_stream_sequence` once 1.68.18 can no longer be a rollback. It is a database change and waits.
- Install the new release tools after a separate OK.

## Ship (needs Harout's OK)

Ship folder `/home/harout/Claude/AI/dev-team/qa/hbots-16820/ship`: `prep-runner.sh` (prepare, guards, dry run) never arms. `arm.sh` arms the waiter and `finish-launch.sh` starts the finisher. Nothing is armed. Undo after a release: `hbots.mjs restart --release fdda2e6c1678` (binary only, the database level is the same).

## Gate evidence

<!-- gate-evidence:begin sha=2902bf686cfb148e4e898ff92b2ff0c861f212e4 release=2902bf686cfb json-sha256=256f1fcae3db383e156e07187a63861c594ecd4c5f2b9be1b1fa9da2fb3d2320 result=PASS -->

- server-tests: PASS, exit 0
- server-tsc: PASS, exit 0
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- e2e: PASS, exit 0
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: PASS, selected: hbots-mobile-kotlin inputs changed: apps/hbots-mobile/app.config.ts; selected 13 Gradle tasks
- parity: PASS, exit 0
- release-tools: PASS, selected: release-tools inputs changed: apps/server/src/background/KeepAwake.ts, apps/server/src/personal/PersonalBotService.test.ts, apps/server/src/personal/PersonalBotService.ts, apps/server/src/personal/PersonalLayerLive.ts, ...; selected 38 test files
- not run by any gate: apps/hbots-mobile/.claude/skills/verify-hbots-android/scripts/shard-plan.test.mjs
- not run by any gate: scripts/personal/linux/dev-team-tools/gate-runner.test.mjs
- gate command changed in this change: e2e; the base command runs
- gate command changed in this change: hbots-mobile; the base command runs
- gate command changed in this change: hbots-mobile-kotlin; the base command runs
- gate command changed in this change: parity; the base command runs
- gate command changed in this change: personal-client; the base command runs
- gate command changed in this change: release-tools; the base command runs
- gate command changed in this change: server-tests; the base command runs

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 462 s wall, 1288 s if serial; budget 7 of 12 cores, server lanes 4; min MemAvailable 12275 MB, swap growth 5 MB, peak load 13
  preflight            guards   start    0 s     13 s   1 job  PASS  |##
  server-tests         whole    start   13 s    338 s   4 jobs PASS  |  ############################################
  server-tsc           whole    start    0 s      2 s   1 job  PASS  |#
  web-tests            skip     start    0 s      0 s   0 jobs SKIP  |
  web-tsc              skip     start    0 s      0 s   0 jobs SKIP  |
  e2e                  whole    start   13 s    277 s   1 job  PASS  |  ####################################
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start  336 s     98 s   1 job  PASS  |                                            #############
  hbots-mobile-kotlin  selected start  239 s     97 s   1 job  PASS  |                               #############
  parity               whole    start    2 s      1 s   1 job  PASS  |#
  release-tools        selected start    0 s    462 s   1 job  PASS  |############################################################
```

<!-- gate-timing:end -->
