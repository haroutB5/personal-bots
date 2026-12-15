# 1.68.2: candidate of feat/upstream-sync-daily (no new upstream)

Branch `feat/upstream-sync-daily` from `4b7d1994f22` (personal-bots/main). Built by the daily upstream sync (`scripts/personal/linux/hbots-upstream-sync/sync.mjs`, run 20261215T154435Z), which never restarts or arms hbots.

- Release `9d93492cf847`, rollback `71804fdaaa38` (live).

- Schema migration 215 -> 215: rehearsed on the 2.22 GB snapshot in 0.6 s (WAL peak 0 MB), integrity ok, row counts unchanged; the live release opens the migrated copy (exit 0).
- Track: full (new APK).

## What changes for Harout

(no triage summary)

## Held and risks

- No phone-compat drift.

## Verification

- Gates on `9d93492cf847`: PASS (1166 s, budget 5 cores; `/home/harout/Claude/AI/dev-team/qa/hbots-sync-1.68.2/gates-9d93492cf847.log`).
- Migration rehearsal: `/home/harout/.personal-bots/upstream-sync-linux/runs/20261215T154435Z/rehearsal.log`.
- Sync run: `/home/harout/.personal-bots/upstream-sync-linux/runs/20261215T154435Z`.

## Ship (needs Harout's OK)

Ship folder `/home/harout/Claude/AI/dev-team/qa/hbots-sync-1.68.2/ship`: `prep-runner.sh` has run (prepare, guards, dry run); `arm.sh` arms the release waiter and `finish-launch.sh` starts the finisher. Nothing is armed.

## Gate evidence

<!-- gate-evidence:begin sha=9d93492cf84723273254f583142cc413f1f36736 release=9d93492cf847 json-sha256=e2a5475e2d361e3dd8c43c9db4f9594ca7dedcfe62f1d5a63ec90f52f2e2a21a result=PASS -->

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
- not run by any gate: packages/provider-deepseek/src/server/textGeneration.test.ts
- not run by any gate: packages/provider-opencode/src/server/driver.test.ts
- not run by any gate: scripts/personal/linux/hbots-upstream-sync/tests/decisions.test.mjs
- not run by any gate: scripts/personal/linux/hbots-upstream-sync/tests/lib.test.mjs

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 1166 s wall, 2756 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 12446 MB, swap growth 10 MB, peak load 12
  preflight            guards   start    0 s      7 s   1 job  PASS  |#
  server-tests         whole    start   39 s    955 s   4 jobs PASS  |  #################################################
  server-tsc           whole    start    0 s    351 s   1 job  PASS  |##################
  web-tests            whole    start  753 s    119 s   1 job  PASS  |                                       ######
  web-tsc              whole    start    7 s     32 s   1 job  PASS  |##
  e2e                  whole    start    7 s    321 s   1 job  PASS  |#################
  personal-client      whole    start    7 s     66 s   1 job  PASS  |###
  hbots-mobile         whole    start  872 s    103 s   1 job  PASS  |                                             #####
  hbots-mobile-kotlin  whole    start  520 s    123 s   1 job  PASS  |                           ######
  parity               whole    start  351 s     13 s   1 job  PASS  |                  #
  release-tools        whole    start  364 s    666 s   1 job  PASS  |                   ##################################
  arm64 build (bg)     android  start  975 s    191 s   1 job  PASS  |                                                  ##########
```

<!-- gate-timing:end -->
