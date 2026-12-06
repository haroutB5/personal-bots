# 1.67.86: helper status chip and hidden background turn starters

Branch `feat/hbots-helper-status` from `personal-bots/main` (`0eb3a449a4`, 1.67.85, release `1ca81d06e634`).

| Commit       | What                                                                                               |
| ------------ | -------------------------------------------------------------------------------------------------- |
| `4b029259b3` | `feat(hbots)`: helper status chip, and helper reports kept out of the chat (1.67.86)               |
| `1f8eb2c998` | `chore(parity)`: regenerate the matrix for the injected-turn module (1.67.86)                      |
| `d034c77bb9` | `fix(hbots)`: keep hidden turns out of the chat list and search, and delegated helpers on the chip |

- Built in worktree `_wt/hbots-helper-status`.
- Release `d034c77bb953`, rollback `1ca81d06e634`.
- **No schema migration** (165 → 165).
- Full track: changes touch `apps/hbots-mobile`, `packages/personal-client`, and `apps/server`.

Built by Opusito and resumed by BabyNeon for Neon.

## Why

Harout asked for a compact status indicator showing when background helpers are running (count, model, and effort) and for finished helper reports—as well as delegated task continuations and release notices—to stay out of the user's message bubbles rather than rendering as if Harout typed them.

## What changed

- **Hidden turn starters (`packages/personal-client`, `apps/server`):**
  - Wire messages now carry `createdBy`, `creationSource`, and `scheduledTaskId`.
  - `injectedTurnKind` classifies provider-written helper reports (`createdBy=agent`, `creationSource=provider`), delegated task continuations (`[Task continuation]`), release waiter notices, task runner stuck alerts, and server carry-on prompts.
  - The Android conversation model renders them as an invisible `hidden-turn` item that still starts a turn (keeping Context used and delegation card placement intact) and avoids leaving orphaned day/time dividers. Hiding is requested by the Android feed only so the parked web app is unchanged.
  - Owner-typed rows (including attachments), phone replies, voice, routines, guests, MCP messages, task briefs, and lead steers remain visible. The bot still receives every row.
  - Server chat-list preview and message search skip the same hidden rows via `injectedTurnSql`.
- **Helper status chip (`packages/personal-client`, `apps/hbots-mobile`):**
  - `deriveHelperStatus` reads the thread's active subagents—requiring an open session only for provider-owned helpers so delegated (app-owned) helpers stay visible when an idle session is released—and labels each with its model and effort.
  - `HelperStatusChip` renders one ellipsised line under the chat header (e.g. `2 helpers · Sonnet 5.5 M, Haiku 5.5 M`) that opens a detail list with each helper's model, effort in words, and running time, and disappears once the last helper finishes.
- **Server Claude subagent defaults (`apps/server`):**
  - `rememberClaudeSubagentLaunch` resolves model-less Claude subagent launches using the session's defaults (`CLAUDE_CODE_SUBAGENT_MODEL` for general-purpose helpers, agent definition model/effort such as Explore on Haiku 5.5 medium, and the bot's effort otherwise) instead of mislabeling them under the parent bot's model.
- **QA (`apps/hbots-mobile`, `scripts/personal/testing/fake-claude`):**
  - Added Android emulator flow 17 (`helper-status-hidden-reports`) and fake-claude `HELPERS<n>` trigger.

## Verification

- **Targeted & package suites (on `4b029259b3`, `1f8eb2c998`, `d034c77bb9`):**
  - Personal server tests 4429 passed (`injectedTurnSql.test.ts`, `PersonalBotRepository.test.ts`, `claudeSubagentDefaults.test.ts`, `ClaudeAdapterV2.test.ts` subagent/effort subset) and `server-tsc` exit 0.
  - `personal-client` 1183 tests (`injectedTurns.test.ts`, `helperStatus.test.ts`, `chatThread.test.ts`, `conversationModel`, `contextUsed`) and tsc exit 0.
  - `hbots-mobile` 2327 tests (`HelperStatusChip.reconciler.test.ts`) and tsc exit 0.
  - `web` personal tests 3055 and `web-tsc` exit 0.
  - Parity matrix check exit 0 (452 items, unassigned 0).
  - Uncovered helper test suites run explicitly on `4b029259b3`: `select-flows.test.mjs` 9/9, `scripts/personal/testing/fake-claude/cli.test.mjs` 15/15, `test_drive` 23/23.
- **Sealed gates (`gate-evidence.json` on `d034c77bb953`, `json-sha256` `48fe7fc50ec27f7b69d30bd9a816a345264ebb36d7f0057144c522c6c992be0f`):**
  - `preflight`, `server-tests` (259 selected files in 12 jobs, 5132 passed / 0 failed / 3 skipped), `server-tsc`, `web-tests`, `web-tsc`, `e2e` (whole), `personal-client`, `hbots-mobile`, `parity`, and background `arm64 build` all PASS (`hbots-mobile-kotlin` and `release-tools` skipped—no matching changed inputs). Wall time 934 s.
- **Signed arm64 release APK (`versionCode 1067086`, arm64-v8a):**
  - `dev-team/qa/hbots-16786/hbots-1.67.86-arm64-release.apk`, `50363167` bytes, SHA-256 `d1c7ce602fb52e3fe4b58c0d7ad7be11f7798228bcecf14008953a48d3f2d44d`.
- **Android emulator QA (`d034c77bb953`, x86_64 QA APK `hbots-release-qa-d034c77bb953-x86_64-qa.apk`, SHA-256 `8a319e12c18b567f550d31372160d99863c24149acda97768e69c208216c7c8f` against staged release `d034c77bb953`):**
  - Full 17-flow run (`dev-team/qa/hbots-16786/emulator/hbots-16786-release-qa-d034c77bb953-20261206T005639Z`, 391 s): 16/17 PASS (flows 1–14, 16, and 17 `helper-status-hidden-reports` in 51 s). Flow 15 (`computer-zoom-landscape`) failed once when host `/opt/brave-bin/brave` crashed with `SIGILL` due to a 1-bit page-cache flip (`pacman -Qkk brave-bin` SHA-256 mismatch at `0x59c49da`).
  - After evicting `/opt/brave-bin/brave` from page cache (`pacman -Qkk brave-bin`: 0 altered files), `--only 15` rerun (`dev-team/qa/hbots-16786/emulator/hbots-16786-f15-d034c77bb953-20261206T013532Z`, 175 s total / 85 s flow) passed every leg.

## Gate evidence

<!-- gate-evidence:begin sha=d034c77bb953421e1961ac48ae209cf6a192d687 release=d034c77bb953 json-sha256=48fe7fc50ec27f7b69d30bd9a816a345264ebb36d7f0057144c522c6c992be0f result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts, apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, apps/server/src/personal/PersonalBotRepository.test.ts, apps/server/src/personal/PersonalBotRepository.ts, ...; selected 259 test files
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, exit 0
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner
- not run by any gate: apps/hbots-mobile/.claude/skills/verify-hbots-android/scripts/select-flows.test.mjs
- not run by any gate: scripts/personal/testing/fake-claude/cli.test.mjs

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 934 s wall, 1134 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 9169 MB, swap growth 278 MB, peak load 19
  preflight            guards   start    0 s      8 s   1 job  PASS  |#
  server-tests         selected start    9 s    514 s  12 jobs PASS  | #################################
  server-tsc           whole    start    0 s     34 s   1 job  PASS  |##
  web-tests            whole    start  496 s     88 s   1 job  PASS  |                                ######
  web-tsc              whole    start  310 s     25 s   1 job  PASS  |                    ##
  e2e                  whole    start    9 s    302 s   1 job  PASS  | ###################
  personal-client      whole    start  335 s     73 s   1 job  PASS  |                      #####
  hbots-mobile         whole    start  584 s     72 s   1 job  PASS  |                                      #####
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start  408 s     17 s   1 job  PASS  |                          #
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  656 s    278 s   1 job  PASS  |                                          ##################
```

<!-- gate-timing:end -->
