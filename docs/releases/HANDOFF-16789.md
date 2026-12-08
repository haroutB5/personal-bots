# 1.67.89: idle chats keep their agents' dev servers, /loop jobs survive idle, lost Claude conversations start fresh

Branch `release/hbots-16789` from `77fa5fba4d` (1.67.88's MAIN_SHA, release `57534c64a6b9`). Built in worktree `_wt/hbots-16789` by Opuser for Opusito (task 34d9a9d0, batch 1 of the upstream 0.1.15 gap analysis).

- Release `8bcff18c6026`, rollback `57534c64a6b9` (1.67.88, binary only).
- **No schema migration (170 → 170)**, so the runner takes no backup.
- **Server-only track:** no file under `apps/hbots-mobile` or a phone package changes (only the version line in `apps/hbots-mobile/package.json`). No APK, no emulator flows, and `latest.json` stays where it is. The wire is unchanged.

## Ported (each commit body names its upstream commit)

| Commit       | Upstream                      | What                                                                                                                       |
| ------------ | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `d3b282753e` | `629d5083b7`                  | A Claude session that is gone on resume starts fresh instead of failing every send                                         |
| `1dbf997b47` | `de0bc69004`                  | Claude threads recover from a missing conversation after the session idles out                                             |
| `2d49ee9a80` | `645ab08c53` (+ `f9b9bc742d`) | Idle release no longer kills a dev server an agent started (listening-port scan)                                           |
| `b23f2b15e7` | `dbbbe8b0d6`                  | A Claude CLI that exits before the turn starts fails it with its own cause (prereq)                                        |
| `64f3df3ba0` | `46f54961db`                  | Claude CronCreate and /loop jobs keep an idle thread's process alive                                                       |
| `d873630947` | `0708252364`                  | Idle Pi threads stay open 30 minutes so the prompt cache can refresh                                                       |
| `8c9e660281` | `cfe54bc404`                  | Client connections no longer start Xwayland on Linux                                                                       |
| `df6b97dccd` | `b7e85befe3`                  | The ownership lock check no longer freezes the server when the disk is slow                                                |
| `6c14b398d9` | `5261a02976`                  | Repack the packs background Git fetches pile up (hand port; geometric repack on Git ≥2.41)                                 |
| `fc8a9ef769` | `2c12ca52c1`                  | Git status returns before the background repack finishes                                                                   |
| `2532287e71` | `92b5cd9e24`                  | Git status stops waking its own index watcher                                                                              |
| `f6f1b1e232` | `347b9d6b99`                  | Node processes are named `t3` on Linux                                                                                     |
| `338973bc62` | `a4c988f936`                  | A stalled VCS status subscriber no longer keeps every missed change (hand port)                                            |
| `0a6ebb4830` | `c058b67914`                  | A subagent's finished background command no longer stays listed as running                                                 |
| `23833b57fd` | `8e5ae19e07`                  | effect-acp: a failed write no longer hides the agent's exit                                                                |
| `158423029b` | —                             | Keeps the release server-only: Pi's 30 min and the Claude classification live in the server                                |
| `8e45561240` | —                             | Version 1.67.89                                                                                                            |
| `8bcff18c60` | —                             | Review fixes: the dev-server pin is capped at 24 h, and its /proc scan is skipped when other work already pins the session |

## Skipped or moved to 1.67.90

- **Skipped** `21149166c6`: the fork has no ProjectService folder sync for it to fix.
- **Skipped** `d51ca8a193`: the fork lacks the delegated-wait `laterRuns` scan it changes.
- **Skipped** `89286f98e6`: needs `AgentScope.controlGroups`, which the fork does not have.
- **Skipped** `111c9bdb7a`: the fork steers Claude with priority "now", not upstream's "next", so the compaction problem it fixes does not occur here.
- **1.67.90** `d94f0c4771`: changes `pnpm-lock.yaml`, which puts a release on the phone track.
- **1.67.90** `40c1c3c85d`: `provider-acp` is a phone package.
- **1.67.90** `9d4413a926`: about 490 lines, needs upstream's steering-restart secret-wait prerequisite, changes how secret cards behave, and its test file is missing from the fork.
- **1.67.90** the parts of `629d5083b7` (curated `failure.ts` text for a lost Claude conversation) and `645ab08c53` (Muse `T3CODE_THREAD_ID`) that touch phone packages. In this release the server detects a lost Claude conversation by its error tag, and Pi's 30 minute idle limit is set in the session manager instead of the adapter.

## Review

An independent Claude review subagent (not Fable) compared the diff with the upstream originals, commit by commit (`dev-team/qa/hbots-16789/review/REVIEW.md`).

- **Must-fix:** none.
- **Should-fix 1, fixed in `8bcff18c60`:** any process inheriting `T3CODE_THREAD_ID` that listens on a port pinned the session forever. The pin is now capped at 24 h, and other pending work keeps its 4 h cap.
- **Should-fix 2, fixed in `8bcff18c60`:** the /proc scan ran on every idle check. It now runs only when nothing else pins the session.
- **Should-fix 3, accepted:** the first failure from a lost Claude conversation shows a generic message. The curated text ships with the provider-core change in 1.67.90; the next send already starts fresh.
- **Nits, same as upstream:** `missingNativeThreads` is never pruned; a crash in the middle of an index refresh leaves an `index.t3-refresh-*` file; and `preferProcessExit` adds up to 250 ms before a non-ACP read or write failure is reported.

## Verification

- **Acceptance tests:**
  - The dev server survives idle release (PSM idle-release tests, including the 24 h cap and the skipped scan).
  - /loop and CronCreate keep the process alive.
  - Pi gets 30 minutes (`idleTimeoutMsFor` table and `minutes("pi", true) === 30`).
  - A missing Claude session gets a fresh start (`ClaudeAgentSdkQueryRunner` and adapter tests).
  - Each new test was checked against the old code by mutation and fails there (`dev-team/qa/hbots-16789/test-*mut*.log`).
- **Typecheck:** server 5 of 5 configs, effect-acp passes.
- **Gates** (`gates-linux.scoped.json`, full and untiered, server-only so no APK build) on `8bcff18c6026`: preflight, server-tests, server-tsc, web-tests, web-tsc, e2e, personal-client, hbots-mobile and parity PASS. hbots-mobile-kotlin and release-tools were skipped because none of their inputs changed. 930 s wall (`dev-team/qa/hbots-16789/gates-8bcff18c6026.log`).
- **Changed tests no gate runs**, run by hand at `8bcff18c6026`: `entrypoint.test.ts`, `GitVcsDriverCore.test.ts` and `VcsStatusBroadcaster.test.ts` (347/347), and effect-acp `protocol.test.ts` (41/41). Logs: `ungated-server.log` and `ungated-acp.log`.

## Gate evidence

<!-- gate-evidence:begin sha=8bcff18c602642060089360c38073f531f76c76c release=8bcff18c6026 json-sha256=21d36eda77574ba9d30640199419b2c09348cb471cdafd035dd205106092d499 result=PASS -->

- server-tests: PASS, exit 0
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, exit 0
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner
- not run by any gate: apps/server/integration/transferBudgetV2.integration.test.ts
- not run by any gate: apps/server/src/entrypoint.test.ts
- not run by any gate: apps/server/src/environment/ServerEnvironment.test.ts
- not run by any gate: apps/server/src/httpCompression.test.ts
- not run by any gate: apps/server/src/relay/AgentAwarenessRelay.test.ts
- not run by any gate: apps/server/src/socketHeartbeat.test.ts
- not run by any gate: apps/server/src/terminal/Manager.test.ts
- not run by any gate: apps/server/src/terminal/OutputProtocol.test.ts
- not run by any gate: apps/server/src/usage/UsageService.test.ts
- not run by any gate: apps/server/src/vcs/GitVcsDriverCore.test.ts
- not run by any gate: apps/server/src/vcs/VcsDriverRegistry.test.ts
- not run by any gate: apps/server/src/vcs/VcsStatusBroadcaster.test.ts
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
- not run by any gate: packages/effect-acp/src/protocol.test.ts
- not run by any gate: packages/provider-core/src/server/managedProvider.test.ts
- not run by any gate: packages/provider-muse/src/server/usage.test.ts
- not run by any gate: packages/provider-opencode/src/server/usage.test.ts
- not run by any gate: packages/shared/src/socketFrameParts.test.ts

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 930 s wall, 1908 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 6028 MB, swap growth 788 MB, peak load 12.2
  preflight            guards   start    0 s     14 s   1 job  PASS  |#
  server-tests         whole    start   14 s    917 s   4 jobs PASS  | ###########################################################
  server-tsc           whole    start    9 s    264 s   1 job  PASS  | #################
  web-tests            whole    start  724 s    128 s   1 job  PASS  |                                               ########
  web-tsc              whole    start  420 s    102 s   1 job  PASS  |                           #######
  e2e                  whole    start  128 s    292 s   1 job  PASS  |        ###################
  personal-client      whole    start  420 s     69 s   1 job  PASS  |                           ####
  hbots-mobile         whole    start   14 s    114 s   1 job  PASS  | #######
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start    0 s      9 s   1 job  PASS  |#
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
```

<!-- gate-timing:end -->
