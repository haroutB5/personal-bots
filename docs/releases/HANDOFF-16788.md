# 1.67.88: upstream T3 Code speed port, five index migrations, and the shared Brave passes Cloudflare

Branch `release/hbots-16788-combined` from `personal-bots/main` (`3efc06c62a`, 1.67.87, release `fc4b8309fde0`). One release that combines:

1. Neon's port of upstream T3 Code perf work (branch `perf/upstream-nightly-boost`, 21 commits), finished here with the upstream index migrations it left out and fixes from review.
2. The shared Brave automation fix (branch `fix/hbots-brave-automation`, gated before on its own as `aa9fc3a99d35`, never shipped).

| Commit       | What                                                                                                  |
| ------------ | ----------------------------------------------------------------------------------------------------- |
| `fa6f68bd47` | merge: Neon's upstream perf port (`perf/upstream-nightly-boost` `603a292589`)                         |
| `e1aa653816` | merge: shared Brave fix (`fix/hbots-brave-automation` `5804c36d9f`, version 1.67.88)                  |
| `6d1e3c0086` | `perf(server)`: upstream index migrations 166-170 and the seek plans they unlock                      |
| `921a41a630` | `fix(server,hbots-mobile)`: review fixes for the port (queue after failed capture, idle release, ...) |
| `57534c64a6` | `fix(server,web)`: a revoked session's socket closes again; guest stream ignores text deltas          |

- Built in worktree `_wt/hbots-16788-combined` by Opuser for Opusito (task dd32e3a2). Harout asked for Neon's T3 port to ship in this same release.
- Release `57534c64a6b9`, rollback `fc4b8309fde0` (1.67.87, binary only; see Migrations).
- **Schema migration 165 → 170** (indexes only), so the runner takes its reflink backup.
- **Full track:** `apps/hbots-mobile` changed (wire opt-ins, usage refresh), so there is an arm64 APK and emulator QA, and `latest.json` moves to 1.67.88.

## What the perf port does (Neon, `9442c3ad00`..`603a292589`)

Each commit body names the upstream commits it ports.

- **HTTP and bundle:** minified server bundle with ASCII output; zstd compression and ETag/304 on HTTP responses.
- **Sessions and idle:** resumable provider sessions are released after 2 idle minutes (30 for runtimes that cannot resume; see review fix 4); preview frame dedupe, terminal coalescing, idle latch; cached Git index refresh and fewer idle wakes.
- **Reads:** bounded Orchestrator and ProjectionStore history reads (recent run window, completed-run floor), faster projection queries and event replay, fewer redundant SQLite reads, runs finish when the provider turn ends instead of after checkpoint capture.
- **Wire:** shell snapshot and enrichment trimmed, finished subagent branches left out of Home snapshots, incremental Home resume, WebSocket ack batching, ServerConfig and provider config deltas, text-delta streaming (about 80% fewer bytes while a turn streams), compact shell snapshots, pruning off-window messages from bounded thread snapshots. Every wire change is an opt-in the client asks for, so a 1.67.87 phone keeps working against this server and the new phone keeps working against a 1.67.87 server.
- **Usage:** the limits refresh skips full provider health checks; Usage tab load and window switches much faster (fork-only usage logic kept).

Left out by Neon and still left out (upstream-only code this fork does not have): apps/web, apps/desktop and apps/mobile hunks; `b13c74e361` (ThreadSearch cancelled-run subquery); WorkflowAgentLinks, multi-repo pull request service and `reconcileV2PreviewMigration` hunks of `4d0cab8041`; docs-only files.

## Finished here: upstream index migrations 166-170 (`6d1e3c0086`)

Neon's port kept the old query plans where they needed upstream indexes the fork did not have. This commit adds those five upstream migrations, renumbered into the fork's contiguous ids (upstream file names kept, mapped in `upstreamMigrationIds.ts`), and turns on the reads that use them:

| Fork id | Upstream file                         | Change                                                                                    | Time on the 5.1 GB live copy |
| ------- | ------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------- |
| 166     | `093_ProviderTurnAttemptIndex`        | index `provider_turns(run_attempt_id)`; provider-turn reads by attempt seek it            | 0.4 s (6,027 rows)           |
| 167     | `094_TurnItemMessageOrdinalIndex`     | partial expression index for message ordinals (`json_valid` guarded)                      | 29.1 s (368,535 turn items)  |
| 168     | `098_ActiveShellIndexIndexes`         | threads active-shell index, provider-threads pending-tasks index                          | 0.3 s                        |
| 169     | `100_TurnStartReadIndexes`            | deferred `/compact` and `/goal` messages, routable subagents, fork transfers (turn start) | 8.5 s (123,947 messages)     |
| 170     | `132_DropCommandReceiptSequenceIndex` | **drops** the redundant `idx_orch_command_receipts_sequence` index                        | 0.03 s                       |

- **Total about 38 s at server start** (measured at nice 10 / idle IO priority on a reflink copy of a `sqlite-snapshot.cjs` snapshot, never the live file). Checkpoint 32 ms, `quick_check` ok, database 5,124,120,576 → 5,140,443,136 bytes (+16 MB, mostly the 15.4 MB ordinal index). The runner waits 180 s for the server; the 1.67.87 restart took 6 s.
- **Additive only:** 166-169 are `CREATE INDEX IF NOT EXISTS`; no row is rewritten and no table rebuilt (the test compares every table's SQL before and after). **170 is an index drop**: nothing in 1.67.87 or 1.67.88 reads command receipts by sequence or forces that index.
- **Malformed payloads:** every JSON expression in the new indexes only runs on valid JSON, so a bad payload cannot fail the build or a later write (tested before and after migrating).
- **Deviation from upstream:** 169's deferred-command predicate keeps the fork's `/compact` + `/goal*` meaning (not upstream 107's "any slash command") and adds a `json_valid` guard. The migration carries the predicate literally; a test pins it to the read's.
- **Binary rollback to 1.67.87 is safe:** its newest migration is 165, so it runs nothing, only warns about the unknown recorded ids, and keeps the extra indexes up to date. The dropped receipt index is not needed by it.
- Query plans on the migrated copy: deferred-command, routable-subagent and fork-transfer reads seek their indexes (fork transfers via MULTI-INDEX OR), provider turns by attempt seek 166, message ordinals seek 167.
- Not ported (their reads are not in this fork): upstream 099, 101, 106, 107, 111, 124.

## Review and fixes (`921a41a630`)

An independent Claude review of the whole diff (focus: migrations, bounded reads, wire compatibility) found one must-fix and four should-fixes:

1. **Must-fix: a queued follow-up could stall forever after a failed checkpoint save.** Runs now finish before capture, and a capture that gives up writes no run update, so the queue was never re-checked. Ported upstream's fix `527abfe31e` (react once the capture settles as failed, only if the run is still the latest). Regression test from upstream.
2. Capture wrote back the run as loaded before Git ran, which could overwrite a Stop that landed meanwhile. The capture now rereads the run just before it commits (the core of upstream `3f09ad9127`, without its thread lock). New test: a Stop during capture stays `interrupted`.
3. Migration 169 had imported the read's predicate; it now carries it literally, with a drift test.
4. The 2-minute idle release had reached every runtime that does not say whether it resumes, including Muse. It now applies to runtimes that say they resume and to upstream's native-resume drivers (Claude, Codex, Cursor, OpenCode); Muse and the fork's own drivers keep 30 minutes, as in 1.67.87. Pi says it resumes, so it gets 2 minutes (as upstream did before `0708252364`).
5. The phone's usage refresh sends `refreshUsage` next to `limitsOnly`, so a new phone on a 1.67.87 server still re-reads usage.

Checked and fine in review: migration shapes and forced indexes, the rollback path, context-transfer and run-window reads, every wire opt-in in both directions, zstd negotiation, the minified bundle with page `evaluate` calls. Known and left as is: the server advertises the ack window to every client but batches only when the socket asks; bounded thread snapshots use `private, no-cache`; with the 2-minute release, a process a Claude agent started in the background without registering it ends after 2 idle minutes (upstream behaves the same).

## Found by the gates (`57534c64a6`)

The first full gate run (`921a41a630`) failed two checks, both real:

- **A revoked session's socket no longer closed** (`sessionRevocation.integration.test.ts`, 0 of 2, also alone at low load). The port wraps every RPC socket (heartbeat), and the wrapper captured the outer request, replacing the upgrade-tracking request `serveUntilSessionRevoked` provides: the revoke watcher never saw the socket, so no 4401 close. In 1.67.87 the same flaw already hit sockets that used frame options; the tests connect without them. The wrapper now reads the request served to it. 2 of 2 pass.
- **`web-tsc`:** the web guest stream (fork-only, not in Neon's port) did not handle the new `text-delta` stream items. It never asks for them, so it ignores them.

## Shared Brave fix (unchanged from `aa9fc3a99d35`)

- `--disable-blink-features=AutomationControlled` on the shared Brave launch, so pages no longer see `navigator.webdriver = true` (the cause of Cloudflare "Just a moment…" loops on garmin, cinelite Turnstile 600010, eBay).
- The bot browser never falls back to headless: with no desktop session it waits up to 20 s for one, then fails with the retryable `no-desktop-session` reason. `T3CODE_PERSONAL_BROWSER_HEADLESS=1` remains the only way to headless.
- Proof on that release: Cloudflare's antibot challenge passes in both runs, sannysoft all green, browserscan "Normal" (`dev-team/qa/hbots-16788/proof/`). Google's "unusual traffic" page remains (IP reputation).
- The live shared Brave was not touched while building this release.

## Verification

- **Gates** (`gates-linux.scoped.json`, full, untiered, every gate whole because `apps/server/vite.config.ts` changed) on `57534c64a6b9`: preflight, server-tsc, web-tests, web-tsc, e2e, personal-client, hbots-mobile, parity PASS; hbots-mobile-kotlin and release-tools skipped (no inputs changed). server-tests failed one load-dependent check in that run (`sqliteCheckpointWorker`: 87 child spawns in 60 s, wants more than 100; the file is unchanged and passed in the run before), so it was rerun with `--gates server-tests --merge`: PASS. Logs: `dev-team/qa/hbots-16788/gates.log`, `gates-server-rerun.log`, `gates-921a41a630.log` (the failing first run).
- **arm64 APK** (background in the gates): 1.67.88 / 1067088, sha256 `8dae47b9bfc49cd08ee6303e8f5b8af359b14b126c52dc7985524949bdbf7145`.
- **Changed tests no gate runs** (32 files listed in the evidence, among them `ws.test.ts`, the client-runtime state tests, the transfer-budget integration test and the contracts tests): all run by hand, all pass (875 tests; `dev-team/qa/hbots-16788/ungated-*.log`).
- **Unit work for this release:** migration, ProjectionStore, registry, capture, session manager and runtime tests pass; server typecheck 5 of 5.
- **Emulator flows** on the staged `57534c64a6b9` with the x86 QA APK of the same commit: **17/17 PASS** in run 3 (`emulator-release-qa4.out`, 469 s). Earlier runs under load 13-18 from another job's Android build were 16/17 each: run 1 failed flow 15 (a late frame after rotating; flow 15 alone then passed), run 2 failed flow 8 (the harness's 100 ms Back-to-tap window; the app showed Planner correctly). Every flow passed in at least two runs.
- **Migration timing** on a reflink copy of a fresh snapshot of the live database (never the live file): `/home/harout/.personal-bots/qa/hbots-16788-migr/timing-1.log`.

## For Harout

- Startup on release runs about 38 s of migrations (plus the reflink backup the runner takes first).
- Migration 170 drops one index (not purely additive; no data touched, rollback safe).
- BabyNeon's paused task (index migrations 166-170) duplicates this work and should be cancelled.

## Gate evidence

<!-- gate-evidence:begin sha=57534c64a6b981ebc32e6ad283b6566cc8cb2278 release=57534c64a6b9 json-sha256=c314942d9a130129e6afcab4fdac2bca00f3a9e56a835c7d17d78a8f0a4c1cf1 result=PASS -->

- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, exit 0
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner
- server-tests: PASS, exit 0
- not run by any gate: apps/server/integration/transferBudgetV2.integration.test.ts
- not run by any gate: apps/server/src/environment/ServerEnvironment.test.ts
- not run by any gate: apps/server/src/httpCompression.test.ts
- not run by any gate: apps/server/src/relay/AgentAwarenessRelay.test.ts
- not run by any gate: apps/server/src/socketHeartbeat.test.ts
- not run by any gate: apps/server/src/terminal/Manager.test.ts
- not run by any gate: apps/server/src/terminal/OutputProtocol.test.ts
- not run by any gate: apps/server/src/usage/UsageService.test.ts
- not run by any gate: apps/server/src/vcs/GitVcsDriverCore.test.ts
- not run by any gate: apps/server/src/vcs/VcsDriverRegistry.test.ts
- not run by any gate: apps/server/src/ws.test.ts
- not run by any gate: packages/client-runtime/src/connection/supervisor.test.ts
- not run by any gate: packages/client-runtime/src/rpc/session.test.ts
- not run by any gate: packages/client-runtime/src/state/boundedThreadSnapshotHttp.test.ts
- not run by any gate: packages/client-runtime/src/state/olderSettledThreads.test.ts
- not run by any gate: packages/client-runtime/src/state/orchestrationV2Projection.test.ts
- not run by any gate: packages/client-runtime/src/state/serverUsage.test.ts
- not run by any gate: packages/client-runtime/src/state/shell-sync.test.ts
- not run by any gate: packages/client-runtime/src/state/shellReducer.test.ts
- not run by any gate: packages/client-runtime/src/state/threadHistoryMerge.test.ts
- not run by any gate: packages/client-runtime/src/state/threadShell.test.ts
- not run by any gate: packages/client-runtime/src/state/vcs.test.ts
- not run by any gate: packages/contracts/src/orchestrationV2.test.ts
- not run by any gate: packages/contracts/src/orchestrationV2ShellWire.test.ts
- not run by any gate: packages/contracts/src/server.test.ts
- not run by any gate: packages/provider-core/src/server/managedProvider.test.ts
- not run by any gate: packages/provider-muse/src/server/usage.test.ts
- not run by any gate: packages/provider-opencode/src/server/usage.test.ts
- not run by any gate: packages/shared/src/socketFrameParts.test.ts

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 453 s wall, 452 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 3182 MB, swap growth 330 MB, peak load 7.8
  preflight            guards   start    0 s      6 s   1 job  PASS  |#
  server-tests         whole    start    6 s    447 s   4 jobs PASS  | ###########################################################
```

<!-- gate-timing:end -->
