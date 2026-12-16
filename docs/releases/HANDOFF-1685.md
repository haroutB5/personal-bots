# 1.68.5: phase 3 step 4, provider launch hooks (no new upstream)

Branch `feat/phase3-step4-provider-hooks` from `29105daae7a` (personal-bots/main). Built by Opuser for Opusito from `dev-team/plans/hbots-phase3-overlay.md`, step 4. It never restarts or arms hbots.

- Release `aec27d4a415d`, rollback `d1fbf57158b0` (live 1.68.4).
- Schema migration 225 -> 225: no migration and no schema change.
- Track: server-only (nothing the phone app is built from changed; no APK is published).

## What changes for Harout

Nothing should look different. How a bot's turn starts moves out of upstream's provider files into our own code:

- **One seam, `ProviderLaunchHooks`** (`apps/server/src/personal/providerHooks/`): upstream's `ProviderSessionManager` and `ProviderTurnStartService` now ask it for the bot's MCP toolkits and external MCP servers, the persona and personal session at launch, and the turn's rewrite, context, task-chat handoff and delivery bookkeeping. With no hooks provided it does nothing, so upstream's own tests run unchanged. `PersonalTurnContext.layer` provides it, so `server.ts` is untouched.
- **Per-thread personas on a shared session** live in `personal/providerHooks/threadInstructions.ts`, wrapped outside upstream's decorated runtime.
- **Secret masking stays always on** (not an optional hook): streamed command output (`personal/secrets/commandOutputRedaction.ts`) and provider events (`personal/secrets/providerEventRedaction.ts`, moved from `provider/`) are wrapped by direct imports.
- **Server-lost restart continuation** sits in `personal/providerHooks/serverLostContinuation.ts`.
- The replay testkit takes a generic `extraLayer`; our two stories provide the hooks through it.

Effect on merges (evidence `dev-team/evidence/hbots-phase3-step4/`):

|                                                  | main `29105daae7a`  | this candidate      |
| ------------------------------------------------ | ------------------- | ------------------- |
| Own lines in upstream files                      | 10,770 in 381 files | 10,620 in 380 files |
| `ProviderSessionManager.ts` own lines            | 96                  | 35                  |
| `ProviderTurnStartService.ts` own lines          | 79                  | 13                  |
| `CommandOutputHub.ts` / `RunExecutionService.ts` | 15 / 12             | 2 / 4               |
| Dry merge vs upstream/main `d0f809d4fd8`         | 2 (MCP files)       | 2 (same MCP files)  |

No nightly after 6303 existed when this was built, so the one-day replay uses upstream/main as a proxy and is re-measured on the next nightly.

## Held and risks

- **Left for step 5:** the `systemInstructions`/`personal` session open fields and the 24 h idle-pin cap block stay in `ProviderSessionManager.ts` (tests guard them); step 5 moves them with adapter isolation.
- **Test budget (report mode, not blocking):** +579 test lines against a 400 limit. 125 of them are the moved `providerEventRedaction.test.ts`, which the budget counts as new.
- **Our tests still inside upstream test files:** about 150 lines in `ProviderSessionManager.test.ts`; candidates to move with step 5.

## Verification

- Test-name inventory (`vp test list --json`, server) before and after: 9,700 -> 9,715, lost 0 (15 new).
- Wide run of `src/orchestration-v2` and `src/personal`: 6,240 passed. The real-Brave test failed only because the run's TMPDIR path was too long for Brave's socket (it fails on main the same way); it passes with a short TMPDIR.
- Server typecheck, all 5 projects, exit 0.

## Ship (needs Harout's OK)

Ship folder `/home/harout/Claude/AI/dev-team/qa/hbots-1685-p3s4/ship`: `prep-runner.sh` runs prepare, guards and the dry run; `finish-check.sh` checks the server-only finish. `arm.sh` arms the release waiter. Nothing is armed.

If this has not shipped before the next daily sync (which also bumps to 1.68.5), step 4 is folded into that sync's candidate instead.

## Gate evidence

<!-- gate-evidence:begin sha=aec27d4a415d0cbb56340f4d33e8d163d69e854f release=aec27d4a415d json-sha256=d034757f378228796e4da8a680217431ff1c157e4195fcab2d87798b9058389d result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/orchestration-v2/CommandOutputHub.ts, apps/server/src/orchestration-v2/ProviderSessionManager.ts, apps/server/src/orchestration-v2/ProviderTurnStartService.ts, apps/server/src/orchestration-v2/RunExecutionService.ts, ...; selected 224 test files
- server-tsc: PASS, exit 0
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- e2e: PASS, selected: e2e inputs changed: apps/server/src/orchestration-v2/CommandOutputHub.ts, apps/server/src/orchestration-v2/ProviderSessionManager.ts, apps/server/src/orchestration-v2/ProviderTurnStartService.ts, apps/server/src/orchestration-v2/RunExecutionService.ts, ...; selected 12 journeys
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: SKIPPED, skip: no changed path is an input of parity: apps/web, apps/hbots-mobile, packages/personal-client, scripts/personal/parity (not apps/hbots-mobile/package.json, scripts/personal/parity/parity.json)
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 795 s wall, 1490 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 11465 MB, swap growth 95 MB, peak load 15.9
  preflight            guards   start    0 s      8 s   1 job  PASS  |#
  server-tests         selected start    9 s    612 s  12 jobs PASS  | ##############################################
  server-tsc           whole    start    0 s    470 s   1 job  PASS  |###################################
  web-tests            skip     start    0 s      0 s   0 jobs SKIP  |
  web-tsc              skip     start    0 s      0 s   0 jobs SKIP  |
  e2e                  selected start    9 s    300 s   1 job  PASS  | #######################
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start  492 s    100 s   1 job  PASS  |                                     ########
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               skip     start    0 s      0 s   0 jobs SKIP  |
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  591 s    203 s   1 job  PASS  |                                             ###############
```

<!-- gate-timing:end -->
