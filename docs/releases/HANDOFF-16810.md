# 1.68.10: prune Wave 2 dead weight (v2-port ledger, nested Windows scripts, retired QA probes)

Branch `chore/hbots-prune-dead-weight-16810` from `52db533ad3d` (`personal-bots/main`, live 1.68.9). Built and shipped by Neon with Harout's explicit OK in thread `76666aea-7e2a-4439-b69c-54a945226018`.

- Release `205a45506d9b` (full `205a45506d9b7fb38067fe47533c0cf1dbc294eb`), rollback `2d44965387ae` (live 1.68.9).
- Schema migration 225 -> 225: no migration and no schema change (backup skipped).
- Track: server-only. Zero phone app source files, workspace packages, or lockfile entries changed, so no new APK or `latest.json` is published.

## What changes for Harout

Completes the zero-risk dead-weight cleanup started in `1.68.9`, removing another **969 files / 168,538 lines** from `scripts/personal/` and shrinking every future release's `release-tools-<ver>` archive from **1,223 files down to ~254 files**:

- **Completed Nov 2026 `v2-port` archive & one-off sync scripts (`scripts/personal/sync/`):** removed `v2-port-ledger/` (925 patch snapshots) and 17 retired v2-port scripts (`v2-merge-resolve.*`, `v1-reach.*`, `ledger-check.*`, `golden-check.*`, `pending-check.*`, etc.). Kept all 6 active Linux upstream-sync files (`held-upstream.json`, `resolve-migrations.ts`, `gen-route-tree.mjs`, `regen-agent-context-budget.mjs`, `runbook-resolve.md`, `runbook-triage.md`).
- **Retired nested Windows PowerShell scripts & runner stubs:** removed nested `scripts/personal/**/*.ps1` and Windows `scripts/personal/release-runner/hbots-release/tests/`. Kept the 3 `.cjs` DB helpers (`release-db-check.cjs`, `tree-hash.cjs`, `make-fixture.cjs`).
- **Retired 1.66.x Windows-era one-off QA probes (`scripts/personal/e2e/`):** removed 9 orphaned probes (`console-burst-probe.cjs`, `memory-pressure.mjs`, `pending-turns-check.mjs`, `priority-pressure.mjs`, `stall-load.mjs`, `stall-report.mjs`, `steer-check.mjs`, `usage-check.mjs`, `usage-isolation.mjs`).

## Compatibility

- **Runtime behavior:** Identical to 1.68.8/1.68.9; zero server, client, or Android source code changed.
- **Old/new phone compatibility:** Fully compatible; phones remain on 1.68.8 (`server-only` track).

## Verification

- Sealed gates on `205a45506d9b`: 4 of 4 required gates PASS in 537 s wall time (`preflight`, `server-tests` 617 files, `e2e` 12 journeys, `hbots-mobile` 226 files / 2,422 tests, `release-tools` 2 test files); all other 6 gates skipped by scope, `releaseTrack` = `server-only`.

## Gate evidence

<!-- gate-evidence:begin sha=205a45506d9b7fb38067fe47533c0cf1dbc294eb release=205a45506d9b json-sha256=2da07f9a71603ff783bf8f78f72516cc62ff3a5d364a87ca0b0fb7acb57ce462 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: scripts/personal/sync/golden-check.mjs, scripts/personal/sync/golden-check.test.mjs, scripts/personal/sync/known-test-failures.txt, scripts/personal/sync/launch.ps1, ...; selected 617 test files
- server-tsc: SKIPPED, skip: no changed path is an input of server-tsc: apps/server, packages (not packages/personal-client/, packages/client-runtime/)
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- e2e: PASS, selected: e2e inputs changed: scripts/personal/e2e/console-burst-probe.cjs, scripts/personal/e2e/memory-pressure.mjs, scripts/personal/e2e/pending-turns-check.mjs, scripts/personal/e2e/priority-pressure.mjs, ...; selected 12 journeys
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: SKIPPED, skip: no changed path is an input of parity: apps/web, apps/hbots-mobile, packages/personal-client, scripts/personal/parity (not apps/hbots-mobile/package.json, scripts/personal/parity/parity.json)
- release-tools: PASS, selected: release-tools inputs changed: scripts/personal/release-runner/hbots-release.ps1, scripts/personal/release-runner/hbots-release/proc-priority.ps1, scripts/personal/release-runner/hbots-release/tests/hbots-release.tests.ps1, scripts/personal/release-runner/hbots-release/tests/stubs/check-gate-evidence.ps1, ...; selected 2 test files

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 537 s wall, 941 s if serial; budget 7 of 12 cores, server lanes 4; min MemAvailable 18416 MB, swap growth 40 MB, peak load 14
  preflight            guards   start    0 s     51 s   1 job  PASS  |######
  server-tests         selected start   51 s    485 s  12 jobs PASS  |      ######################################################
  server-tsc           skip     start    0 s      0 s   0 jobs SKIP  |
  web-tests            skip     start    0 s      0 s   0 jobs SKIP  |
  web-tsc              skip     start    0 s      0 s   0 jobs SKIP  |
  e2e                  selected start    0 s    306 s   1 job  PASS  |##################################
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start   51 s     93 s   1 job  PASS  |      ##########
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               skip     start    0 s      0 s   0 jobs SKIP  |
  release-tools        selected start   51 s      5 s   1 job  PASS  |      #
```

<!-- gate-timing:end -->
