# 1.68.21: a stopped chat says Paused and can be resumed, and no server test is left out

Branch `release/hbots-16821` from `54816d2b2c3` (personal-bots/main): `fix/queue-paused` and `cicd/ci-worker`, reviewed by Opusito, plus the fix for the release-test gap. Prepared by Opuser on 26 Dec 2026 with `hbots ship`. **Staged, not released: Harout has not approved the ship yet.**

- Release `5ab257b9a9b6`, rollback `2902bf686cfb` (live 1.68.20).
- Schema migration 261 -> 261: no database change.
- Track: full (new APK).

## What changes for Harout

- **A chat you stopped no longer shows Thinking for good.** When messages were waiting behind a turn and you press Stop, hbots holds them. The phone now says **Paused** and how many messages wait.
- **New Resume button** above the message field. It sends the waiting messages to the bot, in order. If it fails, the bar stays and you can try again.

## Behind it

- **The release tests now run every server test file.** The tests are split over several runs, and each run divides its own file list. Since 1.68.20 the lists were not the same, so three files (`WorktreeMcpService`, `HostFilePaths`, `WorkspacePaths`) would have been left out while the gate still passed. Release 1.68.20 itself was not affected: it ran all 752 files its gate had.
- The fix is in three places. The gates file gives both halves the same list. `server-test-lane.mjs` evens out the lists by itself, because a release is tested with the commands of the live release, which still have the fault. The collector now fails when a planned file never ran, also in a whole run; before, it only printed a line.
- Measured in this release's own gates: 753 server test files planned, 753 run, none left out, none run twice. Two story files ran as well, outside that count.
- The first gate run found a fault in the new `hbots ship` command: with `--follow` it could read the live record while the finisher was still writing it, and report a good release as "ended as undefined". Fixed, with a test.
- The server tests can also run on a second machine, to compare. It is off: there is no config file, and its answer never counts.

## After this release is live

- Install the changed release tools with `release-install.mjs`. Until then a file that never ran is printed, not refused.

## Not proven

- The phone checks ran on emulators with a throwaway server, not on Harout's phone, and installed the app fresh, not over 1.68.20.
- Paused was made with "Queue after this turn" and Stop. Other ways to a held queue are covered by unit tests only.

## Gate evidence

<!-- gate-evidence:begin sha=5ab257b9a9b6bdfcd8143d611f52afc74d2de4f2 release=5ab257b9a9b6 json-sha256=6a039096a6a8e203803c21b2ca95a48cfde104209cb45c4ff0b29b274eb5c3c8 result=PASS -->

- server-tests: PASS, exit 0
- server-tsc: SKIPPED, skip: no changed path is an input of server-tsc: apps/server, packages (not packages/personal-client/, packages/client-runtime/)
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, exit 0
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: PASS, selected: release-tools inputs changed: scripts/personal/linux/dev-team-tools/ci-common.mjs, scripts/personal/linux/dev-team-tools/ci-remote.mjs, scripts/personal/linux/dev-team-tools/ci-remote.test.mjs, scripts/personal/linux/dev-team-tools/ci-sandbox.mjs, ...; selected 38 test files
- not run by any gate: scripts/personal/linux/dev-team-tools/ci-remote.test.mjs
- not run by any gate: scripts/personal/linux/dev-team-tools/gate-runner.test.mjs
- gate command changed in this change: server-tests; the base command runs

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 841 s wall, 1991 s if serial; budget 5 of 12 cores, server lanes 7; min MemAvailable 9193 MB, swap growth 837 MB, peak load 21.6
  pre-gate             checks   start    0 s     17 s   9 jobs PASS  |#
  server-tests         whole    start   37 s    439 s   8 jobs PASS  |   ###############################
  server-tsc           skip     start    0 s      0 s   0 jobs SKIP  |
  web-tests            whole    start  583 s    117 s   1 job  PASS  |                                          ########
  web-tsc              whole    start  275 s     54 s   1 job  PASS  |                    ####
  e2e                  whole    start  355 s    123 s   1 job  PASS  |                         #########
  personal-client      whole    start  238 s    574 s   3 jobs PASS  |                 #########################################
  hbots-mobile         whole    start   17 s    566 s   3 jobs PASS  | ########################################
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start  237 s      1 s   1 job  PASS  |                 #
  release-tools        selected start   17 s    101 s   1 job  PASS  | #######
  arm64 build (bg)     android  start  583 s    258 s   1 job  PASS  |                                          ##################
```

<!-- gate-timing:end -->
