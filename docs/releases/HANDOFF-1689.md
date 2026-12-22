# 1.68.9: prune zero-risk dead weight (.repos, migrate, retired PowerShell scripts)

Branch `chore/hbots-prune-dead-weight-1689` from `0263547f41b` (`personal-bots/main`, live 1.68.8). Built and shipped by Neon with Harout's explicit OK in thread `76666aea-7e2a-4439-b69c-54a945226018`.

- Release `2d44965387ae` (full `2d44965387ae5f6aa2cea1a926d02f537e4313e5`), rollback `791e2422a57f` (live 1.68.8).
- Schema migration 225 -> 225: no migration and no schema change (backup skipped).
- Track: server-only. Zero phone app source files, workspace packages, or lockfile entries changed, so no new APK or `latest.json` is published.

## What changes for Harout

Removes ~4.93M lines (29,549 files, >52% of the git-tracked repository) of zero-risk dead weight without touching any app (`apps/*`), package (`packages/*`), provider, or active Linux script:

- **`.repos/` (`alchemy` + `effect` vendored reference clones):** −29,504 files, −4,919,251 lines. Read-only reference clones with zero runtime, build, or test imports (`NO_CHECK` in `gateScope.mjs`).
- **`migrate/` (completed Oct 2026 Windows-to-Linux one-time migration scripts):** −11 files, −4,391 lines (`NO_CHECK` in `gateScope.mjs`).
- **Retired top-level Windows PowerShell scripts (`scripts/personal/*.ps1`):** −34 files, −8,600+ lines (`NO_CHECK` in `gateScope.mjs`). Keeps upstream `scripts/install.ps1` and all Linux release/node/e2e tooling.

_(Wave 2 of dead-weight pruning—the 925 Nov 2026 `v2-port-ledger` patch files and nested Windows scripts—remains pushed on `chore/hbots-prune-dead-weight` so `serverTestSelect` never scans 30k `.repos/` paths in the same diff.)_

## Compatibility

- **Runtime behavior:** Identical to 1.68.8; zero server, client, or Android source code changed.
- **Old/new phone compatibility:** Fully compatible; phones remain on 1.68.8 (`server-only` track).

## Verification

- Sealed gates on `2d44965387ae`: `hbots-mobile` PASS (226 files, 2,422 tests, lint, `tsc --noEmit` in 61 s wall time); all other 9 gates skipped cleanly by `gateScope.mjs` (`NO_CHECK` paths + version bump only).
- Verified `releaseTrack` = `server-only`, `parity-matrix.mjs` 0 diff, and `hbots-release` `gate-scope.test.mjs` / `release-tools-select.test.mjs` / `sqlite-snapshot.test.cjs` / `page-errors.test.mjs` (66/66 tests PASS).

## Gate evidence

<!-- gate-evidence:begin sha=2d44965387ae5f6aa2cea1a926d02f537e4313e5 release=2d44965387ae json-sha256=a023a9e5736e1762f289d1353b2708a9ee18a2d855aa3a4d88a1c0b6a1b93a69 result=PASS -->

- server-tests: SKIPPED, skip: no changed path is an input of server-tests: apps/server, packages, scripts/personal/adblock, scripts/personal/dsh-runtime, scripts/personal/updates, scripts/personal/sync, scripts/personal/testing (not packages/personal-client/, packages/client-runtime/)
- server-tsc: SKIPPED, skip: no changed path is an input of server-tsc: apps/server, packages (not packages/personal-client/, packages/client-runtime/)
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- e2e: SKIPPED, skip: no changed path is an input of e2e: apps/server, apps/web, packages, scripts/personal/e2e, scripts/personal/node/e2e-smoke.mjs, scripts/personal/testing
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: SKIPPED, skip: no changed path is an input of parity: apps/web, apps/hbots-mobile, packages/personal-client, scripts/personal/parity (not apps/hbots-mobile/package.json, scripts/personal/parity/parity.json)
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 61 s wall, 61 s if serial; budget 7 of 12 cores, server lanes 4; min MemAvailable 22293 MB, swap growth 0 MB, peak load 10.5
  server-tests         skip     start    0 s      0 s   0 jobs SKIP  |
  server-tsc           skip     start    0 s      0 s   0 jobs SKIP  |
  web-tests            skip     start    0 s      0 s   0 jobs SKIP  |
  web-tsc              skip     start    0 s      0 s   0 jobs SKIP  |
  e2e                  skip     start    0 s      0 s   0 jobs SKIP  |
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start    0 s     61 s   1 job  PASS  |############################################################
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               skip     start    0 s      0 s   0 jobs SKIP  |
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
```

<!-- gate-timing:end -->
