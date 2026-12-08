# 1.67.90: older messages load by themselves as you scroll up on the phone

Branch `release/hbots-16790` from `057085c1d8` (1.67.89's MAIN_SHA, release `8bcff18c6026`). Built in worktree `_wt/hbots-16790` by Opuser for Opusito (task bdbf1389, batch 2 of the upstream 0.1.15 port).

- Release `0b92f151adbc`, rollback `8bcff18c6026` (1.67.89, live, binary only).
- **No schema migration (170 → 170)**, so the runner takes no backup.
- **Full track:** phone app files change, so it ships an arm64 APK and moves `latest.json`.
- **Wire:** one opt-in history query key (`compactItemBodies`) and one optional field on reasoning items (`textOmitted`). Old phones and the web never send the key, so they never receive compacted items. An old server ignores the key and sends full pages, which the new phone reads the same way.

## Ported (each commit body names its upstream commit)

| Commit       | Upstream                               | What                                                                                                                                                                                              |
| ------------ | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `a6a40482cb` | `f2da69d4fd` (as an opt-in)            | History pages are smaller for a client that sends `compactItemBodies=1`: settled reasoning, subagent and checkpoint bodies become previews                                                        |
| `a92c6b4fa3` | `db11a56cfa`                           | `threadHistoryAutoLoad.ts` state machine copied across, plus an injectable `ThreadHistoryPageLoader` that `loadEarlier` prefers                                                                   |
| `954dc67f21` | `db11a56cfa`                           | Phone: the chat and group screens load older pages as you scroll up, keep the screen in place while a page is added, show a retry row only on failure; the "Load earlier messages" button is gone |
| `1cadf51d08` | `40c1c3c85d`                           | Cancelled ACP turns no longer leave tools running forever                                                                                                                                         |
| `24a06ddc8b` | `3cd98dcbae`                           | A secret card closes after the steering restart that supersedes it (prerequisite for the next commit)                                                                                             |
| `54ddfeeabf` | `9d4413a926`                           | A user's steer dismisses a pending secret card                                                                                                                                                    |
| `48eaa55dc6` | `629d5083b7` (rest shipped in 1.67.89) | A lost Claude conversation shows its own guidance instead of the generic turn failure                                                                                                             |
| `96e1d6c46f` | `645ab08c53` (rest shipped in 1.67.89) | Muse runs with `T3CODE_THREAD_ID`, so idle release keeps the dev servers it started                                                                                                               |
| `5b66a2c661` | —                                      | Version 1.67.90                                                                                                                                                                                   |
| `0b92f151ad` | —                                      | Emulator probe `VERIFY_PROBE=history-scroll` (test harness only)                                                                                                                                  |

## Skipped

- **`d94f0c4771` (KaTeX not loaded by an idle server): dropped.** Upstream only edits `patches/micromark-extension-llm-math@3.1.0.patch`, and `pnpm-lock.yaml` stores that file's sha256 as its `patch_hash`, so any edit changes the lockfile and breaks `pnpm install --frozen-lockfile`. The only other route is a fork-only change in `packages/shared/src/markdownMath.ts`.
- **Upstream `dedupeHistoryPageBodies`: skipped.** It does nothing without deferred-turn pages, which Harout declined.
- **ACP port (`1cadf51d08`) leaves out `terminalizeOpenSubagents` and the timer-generation bump.** The fork's exit handler is older than upstream's: it finalizes the turn synchronously, and the 3 s cancel timer re-checks `finalized`. The review judged this acceptable: at worst a subagent stays "running" after an unrequested cancel followed by an agent exit, which is not a regression.

## Review

An independent Claude review subagent (not Fable) compared the diff with the upstream originals, commit by commit (`dev-team/qa/hbots-16790/review/REVIEW.md`).

- **Must-fix:** none.
- **Should-fix 1, accepted:** `canLoadHistory` ignores the new page loader, so the phone still asks for full socket snapshots. The phone's HTTP open sets the history cursor anyway, so scrolling works. A reconnect gets the whole thread (nothing lost), which is what the phone did before 1.67.90. Turning it on would also switch the phone to socket-only opens, a separate change.
- **Should-fix 2, accepted:** compacted pages cut a settled subagent's prompt and result. No phone code reads either (`helperStatus.ts` uses count, model and effort), and only phone history pages are compacted.
- **Should-fix 3, accepted:** the restart path closes a pending secret card for any restart, not only a user's. This matches upstream `9d4413a926` and only touches the target run's cards.

## Verification

- **Acceptance tests (unit):**
  - Reconciler H1–H9, `historyAutoLoad` and `threadHistoryLoader` (query opt-in, failure text, 15 s timeout) on the phone.
  - `WireProjection` compaction and `http` `compactItemBodies` (an unknown or absent key leaves the page full).
  - `threads-sync` (`loadEarlier` uses the injected loader).
  - Secret cards (`SecretRequestRecord`, `OrchestratorMcpService.activity`), ACP cancel, `failure.ts` and Muse env.
  - Every new test was checked against the old behaviour by mutation and fails there: 9 for scroll and pages (`qa/hbots-16790/mutation/SUMMARY.txt`), plus items 2, 3a, 3b, 4 and 5 (`qa/hbots-16790/items/*mut*.log`).
- **Emulator probe `history-scroll`** (`qa/hbots-16790/probe/`):
  - **Setup:** 48 numbered, padded turns. The app is cleared and paired again, so the chat opens cold showing hist 47–48.
  - **Run:** slow drags up to hist 01, with still-screen comparisons after each drag (limit 4 px), and a screen recording.
  - **Against staged 1.67.90 (`5b66a2c6610a`, same app and server code as the release):** PASS. 36 drags, 0 px drift, hist 01 reached in 178 s. Two older pages loaded by themselves, each with `compactItemBodies=1` (200). No "Load earlier messages" button and no retry row.
  - **Against live 1.67.89 (`8bcff18c6026`, old server):** PASS with the same numbers. The old server ignores the key and the phone scrolls to the first message.
  - **Discarded run:** an earlier probe version passed only because it matched the header title. It is kept as `INVALID-title-match-*`, and the probe now reads only the message area and fails if the cold open already shows older turns.
- **Typecheck:** mobile, client-runtime, server (5 of 5 configs), provider-core and provider-muse pass.
- **Failures that also happen on `057085c1d8`:**
  - The contracts typecheck errors in `personalConnections.ts` and `personalEmail.ts`.
  - The client-runtime test `fileMetadata` "offscreen invalidation".
  - `vp fmt` on 5 untouched mobile files.
- **Gates** (`gates-linux.scoped.json`, full and untiered, full track with the background arm64 build) on `0b92f151adbc` against live 1.67.89 (`8bcff18c6026`), clean tree from start to end:
  - **PASS:** preflight, server-tests (441 selected), server-tsc, web-tests, web-tsc, e2e (12 journeys), personal-client, hbots-mobile, parity and the arm64 release APK.
  - **Skipped:** hbots-mobile-kotlin and release-tools, because none of their inputs changed.
  - **Time:** 880 s (`dev-team/qa/hbots-16790/gates-0b92f151adbc.log`).
  - **APK:** `dev-team/qa/hbots-16790/hbots-1.67.90-arm64-release.apk`, sha256 `865deb7c7382…` (`apk.sha256`).
- **Changed tests no gate runs**, run by hand at `0b92f151adbc` with a clean tree: `AgentAwarenessRelay.test.ts` 21/21, `transferBudgetV2.integration.test.ts` 1/1, client-runtime `threadHistoryAutoLoad` + `threads-sync` 76/76, provider-core `failure.test.ts` 15/15 and provider-muse `adapter.test.ts` 50/50 (`dev-team/qa/hbots-16790/ungated.log`).
- **Emulator flows**, all 17 (no tier), on staged `0b92f151adbc` with the x86 QA APK of `5b66a2c661` (the same app code; `0b92f151ad` adds only the probe harness): **17/17 PASS** in run 3, 334 s of flows (`dev-team/qa/hbots-16790/qa-release-qa3.out`).
  - Run 1 never reached a flow: a "Pixel Launcher isn't responding" dialog covered the pairing screen while the ungated tests ran alongside.
  - Run 2 was 16/17. Flow 15 (`computer-zoom-landscape`) failed with "the magenta target is not on screen", the same late frame after rotating seen in 1.67.88. Nothing in this release touches the computer screen, and flow 15 passed in run 3.

## Build notes

- **`HEAVY_JOB_IGNORE_RELEASE=1`:** while 1.67.89 was armed, heavy jobs ran with this flag, because the armed waiter could not reach idle while this task ran and heavy-job's wait would only deadlock. Paused for the 1.67.89 go-live, resumed after; nothing has used the flag since 1.67.89 went live.
- **First gate run aborted:** a gate run on `5b66a2c6610a` was aborted by gate-evidence's clean-tree check, because the probe harness was being edited in the worktree. The harness was then committed (`0b92f151ad`) and the release restaged at that HEAD.

## Gate evidence

<!-- gate-evidence:begin sha=0b92f151adbc75e7617beb2b344ddbd97ae02fc3 release=0b92f151adbc json-sha256=1c46df1833cdd76fa316fe8f6e6ae0f17941261ea32265dc29b8b254d31bde43 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/integration/transferBudgetV2.integration.test.ts, apps/server/src/mcp/OrchestratorMcpService.activity.test.ts, apps/server/src/mcp/OrchestratorMcpService.ts, apps/server/src/orchestration-v2/Adapters/AcpAdapterV2.test.ts, ...; selected 441 test files
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, selected: e2e inputs changed: apps/server/integration/transferBudgetV2.integration.test.ts, apps/server/src/mcp/OrchestratorMcpService.activity.test.ts, apps/server/src/mcp/OrchestratorMcpService.ts, apps/server/src/orchestration-v2/Adapters/AcpAdapterV2.test.ts, ...; selected 12 journeys
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner
- not run by any gate: apps/server/integration/transferBudgetV2.integration.test.ts
- not run by any gate: apps/server/src/relay/AgentAwarenessRelay.test.ts
- not run by any gate: packages/client-runtime/src/state/threadHistoryAutoLoad.test.ts
- not run by any gate: packages/client-runtime/src/state/threads-sync.test.ts
- not run by any gate: packages/provider-core/src/server/failure.test.ts
- not run by any gate: packages/provider-muse/src/server/adapter.test.ts

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 876 s wall, 1268 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 14799 MB, swap growth 120 MB, peak load 10.1
  preflight            guards   start    0 s      8 s   1 job  PASS  |#
  server-tests         selected start    8 s    599 s  12 jobs PASS  | #########################################
  server-tsc           whole    start    0 s     33 s   1 job  PASS  |##
  web-tests            whole    start  486 s    118 s   1 job  PASS  |                                 ########
  web-tsc              whole    start  298 s     82 s   1 job  PASS  |                    ######
  e2e                  selected start    8 s    290 s   1 job  PASS  | ####################
  personal-client      whole    start  381 s     55 s   1 job  PASS  |                          ####
  hbots-mobile         whole    start  604 s     68 s   1 job  PASS  |                                         #####
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start  436 s     14 s   1 job  PASS  |                              #
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  672 s    203 s   1 job  PASS  |                                              ##############
```

<!-- gate-timing:end -->
