# 1.68.3: phase 3 steps 1–3, thin the overlay (no new upstream)

Branch `feat/phase3-thin-overlay` from `a79d2d0cc8f` (personal-bots/main). Built by Opuser for Opusito from `dev-team/plans/hbots-phase3-overlay.md`, steps 1–3. It never restarts or arms hbots.

- Release `8fff18b83482`, rollback `9d93492cf847` (live 1.68.2).
- Schema migration 215 -> 215: no migration and no schema change.
- Track: full (new APK; the web usage view changed shape internally).

## What changes for Harout

Nothing should look different. This release moves our own code out of the way of upstream T3 Code, so the daily upstream sync stops tripping over it:

- **Sync job (step 1):** conflicts are counted per renamed file with our real line count, and an exact-path rule list (`scripts/personal/sync/held-upstream.json`, `mergeRules`) resolves 4 generated or ratchet files by script. Upstream's shard-weights file and mock-soup allowlist are back to upstream's copy; our entries live in personal files. Our two story specs moved under `apps/server/src/personal/stories/`.
- **Tests (step 2):** our tests moved out of 17 upstream test files into `apps/server/src/personal/__tests__/` and `packages/client-runtime/src/personal/`. No test was dropped.
- **Usage and maintenance (step 3):** usage-window helpers, the unreachable-hub backoff, the "Show usage" filter, the reset-credit pairing notice, the provider rollback plan, the mise log, the detached provider update and the leftover-agent guard now sit in `personal/` modules called from one-line hooks.

Effect on merges (dry merge, evidence `dev-team/evidence/hbots-phase3-steps1-3/`):

|                                | main `a79d2d0cc8f`                         | this candidate         |
| ------------------------------ | ------------------------------------------ | ---------------------- |
| Conflicts against nightly 6275 | 72 (70 need the agent)                     | 52 (46 need the agent) |
| One-day replay, nightly 6214   | 24 (22 need the agent, over the cap of 15) | 16 (11 need the agent) |
| Own lines in upstream files    | 13,028 in 390 files                        | 10,624 in 381 files    |

## Held and risks

- **Usage backoff timing:** an unreachable usage hub now skips timed polls until the backed-off interval has passed, instead of sleeping longer. The cadence is the same to within half an interval; the existing backoff test passes.
- **Gate shard order:** the installed `gate-evidence.mjs` still reads only upstream's `shardWeights.json`, so the 89 personal weights do not steer lane ordering until the dev-team tool copy is updated. Gates still run every file.
- **Pre-existing test failure, not in any gate:** `packages/shared/src/usageLimits.test.ts` "pools a reset member at 0% instead of its stale reading" fails on main too (the 6195 merge took upstream's pooling and left our test). Left untouched.
- **After the next upstream merge:** the merge rule `accept-upstream-delete` drops `FoundationPersistence.test.ts`; its hold assertion has to be re-applied to upstream's `EventSink.test` then.
- **Server test lanes:** `src/process/agentScope.test.ts` now runs in the isolated lane (`server-isolated-tests.txt`). The moved test files changed the shards, and in the reused worker its `node:os` mock missed an `agentScope.ts` that an earlier file had already loaded. That failed every time in shard 4/4 and passes isolated.
- **Flaky stress test seen once:** `sqliteCheckpointWorker.test.ts` "survives a second process opening the database" (60 s `/proc/locks` sampling) failed once under full gate load (gate run 3). It passed on a shard rerun and in gate run 4, and it passed in the 8 earlier releases. Its code is not touched here. Left unchanged; watch for repeats.
- **The sync job is reinstalled** from this branch (`INSTALLED_FROM cf449bd069a9`); the timer stays enabled (05:30). On main it behaves as before because the merge rules are read at the merge base.

## Verification

- Test-name inventories (`vp test list --json`), before and after, lost 0 tests: server 9509 -> 9516, client-runtime 1482 -> 1484, shared 948, web 5555, contracts 160 (the new entries are suite wrappers of the moved files).
- Per-group JSON-reporter runs before and after the test moves compare SAME (7 groups).
- Sync job unit tests 25/25; dry preflight of the installed job passes.

## Ship (needs Harout's OK)

Ship folder `/home/harout/Claude/AI/dev-team/qa/hbots-1683/ship`: `prep-runner.sh` has run (prepare, guards, dry run) and `finish-check.sh` passed. `arm.sh` arms the release waiter. Nothing is armed.

## Gate evidence

<!-- gate-evidence:begin sha=8fff18b834823adf17057a1398fd7d5716b16dbc release=8fff18b83482 json-sha256=1d007f104628a1d64d4ac870e138e9d8b351a0e92e2e51ac430bc0a62be71a69 result=PASS -->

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
- not run by any gate: apps/server/integration/transferBudgetV2.integration.test.ts
- not run by any gate: apps/server/src/auth/http.test.ts
- not run by any gate: apps/server/src/device/DeviceHubProxy.test.ts
- not run by any gate: apps/server/src/serverLogger.test.ts
- not run by any gate: apps/server/src/textGeneration/ClaudeTextGeneration.test.ts
- not run by any gate: packages/client-runtime/src/personal/state/threads-sync.test.ts
- not run by any gate: packages/client-runtime/src/state/threads-sync.test.ts
- not run by any gate: packages/shared/src/usageLimits.test.ts
- not run by any gate: scripts/personal/linux/hbots-upstream-sync/tests/conflicts.test.mjs
- not run by any gate: scripts/personal/linux/hbots-upstream-sync/tests/lib.test.mjs

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 1066 s wall, 2347 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 15768 MB, swap growth 0 MB, peak load 13.3
  preflight            guards   start    0 s      4 s   1 job  PASS  |#
  server-tests         whole    start    4 s    991 s   4 jobs PASS  |########################################################
  server-tsc           whole    start    4 s     24 s   1 job  PASS  |#
  web-tests            whole    start  637 s    124 s   1 job  PASS  |                                    #######
  web-tsc              whole    start  367 s     17 s   1 job  PASS  |                     #
  e2e                  whole    start    4 s    281 s   1 job  PASS  |################
  personal-client      whole    start  319 s     48 s   1 job  PASS  |                  ###
  hbots-mobile         whole    start  761 s    104 s   1 job  PASS  |                                           ######
  hbots-mobile-kotlin  whole    start  450 s    105 s   1 job  PASS  |                         ######
  parity               whole    start  385 s     12 s   1 job  PASS  |                      #
  release-tools        whole    start    0 s    637 s   1 job  PASS  |####################################
  arm64 build (bg)     android  start  865 s    200 s   1 job  PASS  |                                                 ###########
```

<!-- gate-timing:end -->
