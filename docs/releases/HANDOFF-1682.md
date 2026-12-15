# 1.68.2: candidate of feat/upstream-sync-daily (no new upstream)

Branch `feat/upstream-sync-daily` from `4b7d1994f22` (personal-bots/main). Built by the daily upstream sync (`scripts/personal/linux/hbots-upstream-sync/sync.mjs`, run 20261215T131823Z), which never restarts or arms hbots.

- Release `11b54c1fb4e8`, rollback `71804fdaaa38` (live).

- Schema migration 215 -> 215: rehearsed on the 2.21 GB snapshot in 0.6 s (WAL peak 0 MB), integrity ok, row counts unchanged; the live release opens the migrated copy (exit 0).
- Track: full (new APK).

## What changes for Harout

(no triage summary)

## Held and risks

- No phone-compat drift.

## Verification

- Gates on `11b54c1fb4e8`: PASS (1113 s, budget 5 cores; `/home/harout/Claude/AI/dev-team/qa/hbots-sync-1.68.2/gates-11b54c1fb4e8.log`).
- Migration rehearsal: `/home/harout/.personal-bots/upstream-sync-linux/runs/20261215T131823Z/rehearsal.log`.
- Sync run: `/home/harout/.personal-bots/upstream-sync-linux/runs/20261215T131823Z`.

## Ship (needs Harout's OK)

Ship folder `/home/harout/Claude/AI/dev-team/qa/hbots-sync-1.68.2/ship`: `prep-runner.sh` has run (prepare, guards, dry run); `arm.sh` arms the release waiter and `finish-launch.sh` starts the finisher. Nothing is armed.

## Gate evidence

<!-- gate-evidence:begin sha=11b54c1fb4e8f58a5abe8ba6de5564d92d720f03 release=11b54c1fb4e8 json-sha256=11342fbe3ff62f4d07383446d44b1212476baf68d3cb18f260a427717e0f0815 result=PASS -->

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
- not run by any gate: packages/client-runtime/src/connection/compatibility.test.ts
- not run by any gate: packages/contracts/src/personalKeybindingCompat.test.ts
- not run by any gate: scripts/personal/linux/hbots-upstream-sync/tests/decisions.test.mjs
- not run by any gate: scripts/personal/linux/hbots-upstream-sync/tests/lib.test.mjs

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 1112 s wall, 2651 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 11119 MB, swap growth 43 MB, peak load 12.2
  preflight            guards   start    0 s      8 s   1 job  PASS  |#
  server-tests         whole    start   44 s   1030 s   4 jobs PASS  |  ########################################################
  server-tsc           whole    start    0 s     56 s   1 job  PASS  |###
  web-tests            whole    start  694 s    120 s   1 job  PASS  |                                     ######
  web-tsc              whole    start    8 s     36 s   1 job  PASS  |##
  e2e                  whole    start    8 s    346 s   1 job  PASS  |###################
  personal-client      whole    start    8 s     78 s   1 job  PASS  |####
  hbots-mobile         whole    start  814 s    102 s   1 job  PASS  |                                            #####
  hbots-mobile-kotlin  whole    start  576 s    118 s   1 job  PASS  |                               ######
  parity               whole    start  354 s     18 s   1 job  PASS  |                   #
  release-tools        whole    start  371 s    741 s   1 job  PASS  |                    ########################################
  arm64 build (bg)     android  start  915 s    179 s   1 job  PASS  |                                                 ##########
```

<!-- gate-timing:end -->
