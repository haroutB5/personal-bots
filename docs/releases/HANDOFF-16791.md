# 1.67.91: tool-result image bytes are no longer stored, and migration 171 strips the old ones

Branch `release/hbots-16791` from `1c9843fa7e` (1.67.90's MAIN_SHA, release `0b92f151adbc`). Built in worktree `_wt/hbots-16791` by Opuser for Opusito (task 080960f9, batch 3 of the upstream 0.1.15 port).

- Release `d2879b128b06`, rollback `0b92f151adbc` (1.67.90, live).
- **Schema migration 170 → 171:** the runner takes the reflink backup first. That backup is the only remaining copy of the stripped bytes (for example, an image Read from a file that has since been deleted).
- **Rollback at 171 is safe:** 1.67.90 sees nothing pending, and logs 171 as an id unknown to its build (a warning) and runs. Rows it ingests while rolled back keep their bytes.
- **Full track:** client-runtime, shared and provider-acp files change, so it ships an arm64 APK and moves `latest.json`. The phone app code itself is unchanged apart from the version.
- **Wire:** unchanged. Snapshots already omitted tool-output image bytes. The phone's bounded snapshot is byte-identical before and after the migration (see Verification).
- **VACUUM is not part of this release.** See "Disk space after go-live".

## Ported (each commit body names its upstream commit)

| Commit       | Upstream                    | What                                                                                                                                                                                                                                                                                 |
| ------------ | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `9dc289c5b4` | `a6a6e3ce70` (#49136)       | Ingest: a tool item that has a `viewedImagePath` (an image Read from a file the server can serve from disk) no longer keeps its base64 image body; `sizeBytes` is kept. New `viewedImagePreviewPath` in shared, used by the Claude adapter, ACP adapter, client-runtime presentation |
| `8fbfa116ee` | `412e22335c` + `28592454d7` | Upstream migration 133 as fork migration **171** `StripStoredToolOutputImageBytes`: strips the same bodies from stored projection rows and `turn-item.updated` events, paging by rowid, one row loaded at a time                                                                     |
| `a02bc67395` | —                           | Version 1.67.91                                                                                                                                                                                                                                                                      |
| `d2879b128b` | — (review should-fix)       | Migration 171 leaves a row that `json_valid` accepts but `JSON.parse` rejects as stored, instead of failing startup. New tests: served screenshots, non-image blobs and non-tool events are kept, and a rerun is a no-op                                                             |

## Skipped

- **apps/web:** parked, so upstream's web edits are not ported. The web is the only client of the `tool-output-image` route for viewed Reads. After 171 that route returns not-found for those items; the phone never calls it.
- **provider-pi:** unchanged. The fork sets no `viewedImagePath` there, so nothing is stripped at ingest.
- **presentation.ts:** `workEntryViewedImagePath` uses the new helper without upstream's lifecycle-status guard, which the fork's presentation does not have.
- **upstream `reconcileV2PreviewMigration.test.ts`:** not in the fork.

## Review

An independent Claude review subagent (not Fable) reviewed the diff with a focus on data loss (`dev-team/qa/hbots-16791/review/REVIEW.md`).

- **Must-fix:** none.
- **Should-fix 1, checked:** the migration runs inside the release runner's 180 s start window. Measured at 29.6 s on a real-size snapshot.
- **Should-fix 2, done (`d2879b128b`):** the `JSON.parse` guard.
- **Should-fix 3, accepted and noted:** old rows are stripped more widely than new ingest would strip them. This covers structuredContent images, more than 8 images, over 10 MB, SVG and MCP-app-wrapped images on viewed Reads. None of them were served, and the phone renders none of them. The comment at `WireProjection.ts:457` is out of date for MCP-app items.
- **Should-fix 4, done (`d2879b128b`):** the missing tests.
- **Mutation check** (`qa/hbots-16791/mutation/SUMMARY.txt`):
  - m1 (strip served images), m3 (skip events) and m4 (strip any base64) are killed by the tests.
  - m2 (drop the SQL `type = 'dynamic_tool'` filter on events) survives as an equivalent mutant: the strip function returns any non-tool item unchanged (`toolOutputImageBytes.ts:110`), so the filter only saves work.

## Migration 171 on a real-size snapshot

All runs used copies of one snapshot of the live database taken with `scripts/personal/sqlite-snapshot.cjs` (5,150 MB, 1,257,360 pages, migration 170). The live database was never touched. Runs used the staged final build `d2879b128b06` through a CLI command that migrates as owner, under heavy-job (nice 10, ionice idle). Logs and JSON are in `qa/hbots-16791/mig/`.

- **Time:** 29.6 s, WAL peak 32.5 MB.
- **Freed:** 256,639 pages = **1,051 MB** on the freelist. The file stays 5,150 MB until the pages are reclaimed.
- **integrity_check:** ok (24.0 s).
- **Data diff against the base copy (`verify-diff-full.json`): PASS, 0 problems.**
  - Projection rows: 3,593 changed, all viewed Reads, 1,039.8 MB → 5.6 MB.
  - Events: 77 changed, 19.2 MB → 0.12 MB.
  - No unviewed or served image changed, and no non-tool payload changed. The other 109 tables and the schema are identical; the only addition is the migration row.
- **Killed midway:** a `kill -9` at 14.8 s left the copy at 170 with freelist 0 and every row identical to the base copy (verify-diff "unchanged" PASS, integrity ok). The migration is one transaction. The rerun took 12.4 s and its result matches the full run exactly.
- **Discarded runs:** the first two chain runs overlapped on the same copies by mistake (attempt 1 kept running after it failed on a read-only copy), so their results are void. They are kept in `mig/old-contaminated/`. The chain now holds a lock.

## Disk space after go-live (no VACUUM in the release)

- **Background reclaim:** the server already frees up to 1,024 pages a minute with `incremental_vacuum` (`DatabaseStorage.ts`), because the live database has `auto_vacuum = INCREMENTAL`. The 256,639 freed pages drain in about **4.2 hours** after go-live, with no downtime.
- **One-shot `PRAGMA incremental_vacuum` on a copy:** 84.4 s, 5,150 MB → 4,098 MB, WAL peak 1.09 GB, integrity ok.
- **Full `VACUUM` on a copy:** 159.8 s, 5,150 MB → **3,993 MB**, integrity ok. The **WAL peaks at 4.0 GB**, so it needs that much free disk (185 GB free today).
  - It only beats the drained incremental result by about 105 MB, which is defragmentation.
- **If the VACUUM still runs:**
  - Stop hbots first, then run `sqlite3 ~/.personal-bots/dev/userdata/statev2.sqlite 'VACUUM; PRAGMA wal_checkpoint(TRUNCATE);'`, then start hbots.
  - Expected downtime is about 3 minutes for the VACUUM, plus the restart.
  - Do not use `t3 doctor` for this: its offline compaction also compacts history.

## Verification

- **API probe** (`qa/hbots-16791/mig/PROBE-SUMMARY.txt`): throwaway servers on snapshot copies, live 1.67.90 on the base copy against staged 1.67.91 on the migrated copy, 11 threads.
  - **Phone bounded snapshot** (the phone's exact query) and the plain bounded snapshot: 10 of 11 byte-identical. The eleventh had a turn in flight when the snapshot was taken; it is identical apart from the ids and timestamps each server's startup recovery mints when it cancels that turn.
  - **Displayed images:** 21 assets are byte-identical 200s (sha256): device_screenshot ×6, computer_screenshot ×4, computer_click ×2, html_preview ×2, preview_snapshot ×1, ACP Read ×2 and message files ×4.
  - **Viewed Claude Read ×4:** 200 → not found, as intended (web-only route).
- **Unit tests:**
  - `133_StripStoredToolOutputImageBytes.test.ts`, `toolOutputImageBytes.test.ts`, `Migrations.test.ts` and `upstreamIndexes166to170.test.ts` (now migrates 170, then 171 over malformed rows).
  - client-runtime `itemDetail.test.ts`, with the upstream cases appended.
- **Gates** (`gates-linux.scoped.json`, full and untiered, full track with the background arm64 build) on `d2879b128b06`, clean tree from start to end:
  - **PASS:** preflight, server-tests (391 selected), server-tsc, web-tests, web-tsc, e2e (12 journeys), personal-client, hbots-mobile and the arm64 release APK.
  - **Skipped:** hbots-mobile-kotlin, parity and release-tools, because none of their inputs changed.
  - **Time:** 938 s (`dev-team/qa/hbots-16791/gates-d2879b128b06.log`).
  - **APK:** `dev-team/qa/hbots-16791/hbots-1.67.91-arm64-release.apk`, sha256 `fde43813…` (`apk.sha256`).
- **Changed tests no gate runs**, by hand at `d2879b128b06` (`dev-team/qa/hbots-16791/ungated.log`):
  - Server changed test files: 31/31.
  - provider-acp: 108/108.
  - client-runtime: 2070/2071, `itemDetail.test.ts` included. The one failure is `fileMetadata` "offscreen invalidation", which also fails on the base (listed in the 1.67.90 handoff); this release does not touch `client-runtime/src/state`.
  - client-runtime typecheck: rc 0 (`crt-typecheck.log`).
- **Emulator flows**, all 17 (no tier), on staged `d2879b128b06` with the x86 QA APK of the same commit:
  - **Run 2: 17/17 PASS** (345 s of flows, `qa-release-qa2.out`), then `emulator-free.sh` reported "emulator free".
  - **Run 1 was 16/17.** Flow 15 (`computer-zoom-landscape`) failed with "the magenta target is not on screen", the same late frame after rotating seen in 1.67.88 and in 1.67.90's run 2. Nothing in this release touches the computer screen.

## Gate evidence

<!-- gate-evidence:begin sha=d2879b128b066f7a8abe3b2760e50717c7302cfe release=d2879b128b06 json-sha256=d6203eb09aaa7a7dad716589db6058722e3cb66b20aae83352c6af71111e3890 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, apps/server/src/orchestration-v2/toolOutputImageBytes.test.ts, apps/server/src/orchestration-v2/toolOutputImageBytes.ts, apps/server/src/persistence/Migrations.test.ts, ...; selected 391 test files
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, selected: e2e inputs changed: apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, apps/server/src/orchestration-v2/toolOutputImageBytes.test.ts, apps/server/src/orchestration-v2/toolOutputImageBytes.ts, apps/server/src/persistence/Migrations.test.ts, ...; selected 12 journeys
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: SKIPPED, skip: no changed path is an input of parity: apps/web, apps/hbots-mobile, packages/personal-client, scripts/personal/parity (not apps/hbots-mobile/package.json, scripts/personal/parity/parity.json)
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner
- not run by any gate: packages/client-runtime/src/work-log/itemDetail.test.ts

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 934 s wall, 1543 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 15630 MB, swap growth 1 MB, peak load 16.6
  preflight            guards   start    0 s     15 s   1 job  PASS  |#
  server-tests         selected start   15 s    596 s  12 jobs PASS  | ######################################
  server-tsc           whole    start  368 s    316 s   1 job  PASS  |                        ####################
  web-tests            whole    start  530 s    126 s   1 job  PASS  |                                  ########
  web-tsc              whole    start    0 s     67 s   1 job  PASS  |####
  e2e                  selected start   15 s    299 s   1 job  PASS  | ###################
  personal-client      whole    start  314 s     55 s   1 job  PASS  |                    ####
  hbots-mobile         whole    start  656 s     71 s   1 job  PASS  |                                          #####
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               skip     start    0 s      0 s   0 jobs SKIP  |
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  727 s    207 s   1 job  PASS  |                                               #############
```

<!-- gate-timing:end -->
