# 1.67.85: every bot on a shared provider session answers as itself

Branch `fix/hbots-16785-bot-identity` from `personal-bots/main` (`5861d7987d`, 1.67.84, release `f98b5c762430`).

| Commit       | What                                                                                          |
| ------------ | --------------------------------------------------------------------------------------------- |
| `a297c509d1` | `fix(server)`: each thread on a shared provider session carries its own bot persona (1.67.85) |
| `1ca81d06e6` | `fix(server)`: a compaction on a shared provider session keeps the thread's own persona       |

- Built in worktree `_wt/hbots-slot-2`.
- Release `1ca81d06e634`, rollback `f98b5c762430`.
- **No schema migration** (165 → 165).
- The server fix is in `packages/provider-core` and `packages/provider-opencode`. Both are phone-app workspace inputs, so this is the full track. The APK behaviour is unchanged apart from the version.

Built by Opuser for Opusito.

## Why

Harout: "It keeps running neon when it's a completely new bot with a different name and model." A new bot, Bla (OpenCode 2, `opencode/hy4-flash-free`, high), answered "Hi. Who r you" with "I'm Neon… Gemini 4 Neon (high)".

**Root cause.** OpenCode 2 and Codex declare `supportsMultipleProviderThreadsPerSession`. Every app thread on the instance therefore shares one provider session (`provider-session:provider-instance:opencode-v2:shared`), and that session is opened with the first thread's `systemInstructions`. On every turn, the OpenCode 2 adapter's `prepareTurn` pushed `input.systemInstructions`, taken from the **open-session** input, into the native session's `t3-code` instruction entry. So every bot's thread got the persona, model and effort of whichever bot opened the shared runtime first. Codex sent the opener's persona as `additionalContext` on every `turn/start` the same way.

**Evidence, read-only:**

- Bla's thread `4f169d61-…` has `provider_session_id = provider-session:provider-instance:opencode-v2:shared`.
- The OpenCode `instruction_entry` for Bla's native session `ses_db925ecc3ffee8UAEg5dT5eb8I` (title "Hi. Who r you") holds `<bot_instructions>You are Neon… You run on opencode/deepseek-v4.1-flash-free at max effort…`.
- Bla's stored bot row is correct.

## What changed

- `ProviderAdapterV2TurnInput.systemInstructions` (provider-core) holds the persona of the turn's own thread. The helper `turnSystemInstructions(session, turn)` returns that persona, or the opener's only when the turn belongs to the opening thread.
- `ProviderSessionManagerV2` remembers each attached thread's instructions on open and attach, and sets them on every `startTurn` of that thread.
- The OpenCode 2 adapter (`prepareTurn`) and the Codex adapter (`turn/start`) send the turn's own persona.
- `compactThread` goes through the same per-thread persona, because OpenCode 2 compacts through its own `startTurn`. A Claude Opus review found this gap.

## Verification

- New regressions, each red without the fix and green with it:
  - `ProviderSessionManager.test.ts`: three threads on one shared session each get their own persona, a thread with no persona gets none, and a compaction carries the thread's persona.
  - `OpenCode2AdapterV2.test.ts`: two cases. Bla's native session gets "You are Bla" and never Neon's, and a thread with no persona never gets the opener's.
- `PersonalBotService.test.ts` (guards): the app new-bot form, the `create_bot` tool and restore-after-removal each build the new bot's prompt with its own name, model and effort. There is no duplicate-bot path in the app or the tools.
- Claude Opus review verdict: ship with follow-ups. Its one in-scope gap, compaction, is fixed in `1ca81d06e6`.
- Live, on a real model: an isolated `opencode serve` (2.4.3) with `opencode/hy4-flash-free` (high) received the instruction entry the adapter pushes.
  - With the old payload (the opener Neon's persona) Bla's turn answered "I'm **Neon** … `opencode/deepseek-v4.1-flash-free` at max effort".
  - With the fixed payload it answered "I'm **Bla**, one of your personal bots. I run on **opencode/hy4-flash-free** at high effort."
- Targeted suites 468/468, and `typecheck-lean` exit 0.
- Sealed gates (`gate-evidence.json` on `1ca81d06e634`, json-sha256 `58c3e8ab…`): preflight, `server-tests` (260 files in 12 jobs), `server-tsc`, `web-tests`, `web-tsc`, `e2e` (12 journeys) and `hbots-mobile` all PASS, plus the background arm64 build PASS. Wall time 847 s.
- Signed arm64 release APK (`versionCode 1067085`, arm64-v8a only): `dev-team/qa/hbots-16785/hbots-1.67.85-arm64-release.apk`, `50356871` bytes, SHA-256 `942eb35b96db5dca75408dfcc6cf0f3dff970c95196aa0d1e906140b4674af0e`. The signer matches `release-cert.sha256` (`bf2aaabe597d0d35538d995c784d31c029cb1adfcf38d3f958593429273af76f`).
- Emulator, all flows, x86 QA APK of `1ca81d06e634` against the staged release: 15 of 16 PASS on the first run. Flow 10 (`tool-approval-card`) failed once with "the card does not show the CLI's reason": the Developer card rendered without its detail block. This is the same intermittent seen on 1.67.81 (r4, passed on r5). The change cannot reach it: the fake CLI runs on Claude, whose adapter builds its query from the open-session input, not the turn input. A `--only 10` rerun passed every leg (command and reason, Chats row, Approve, Deny, auto-decline after 128 s). Evidence is under `dev-team/qa/hbots-16785/emulator/`.
- The first gate run on `1ca81d06e634` was killed at 16:26 together with the bot session that started it (no OOM). The rerun ran as its own systemd user unit.

## Affected bots and data

- Live bots on a shared-session provider: Neon (`bot-d9198846-…`, OpenCode 2) and Bla (`9e01b7f1-…`, OpenCode 2). There are no live Codex bots.
- No data fix is needed for Bla.
- Neon's own stored instructions are stale. They still say "Gemini 4 Neon (high)" via Google AI Pro, but Neon runs on `opencode/deepseek-v4.1-flash-free` (max). This is proposed to Opusito for Harout's OK and has not been changed.

## Risks and follow-ups

- The process environment of a shared OpenCode runtime still comes from the first bot that opened it: `PB_SECRET_*` env secrets and the device env. One bot's env secrets can be visible to another bot's threads. A follow-up should key the runtime per bot.
- The per-thread persona map is not cleared when a thread detaches. Entries are a few KB, are dropped with the session, and are overwritten by the persona that every turn start reopens with.
- No Codex adapter test covers several threads at once. Codex sends the same `turnSystemInstructions` through `buildCodexTurnStartParams`.
- After the restart, the first turn of each thread re-pushes its own instruction entry, so no manual cleanup is needed.

## Gate evidence

<!-- gate-evidence:begin sha=1ca81d06e6349ef30882523ce487be84a7138733 release=1ca81d06e634 json-sha256=58c3e8ab62e2e274275635fa6823e9276f58ddb89d0a582e51769fb38a50707b result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts, apps/server/src/orchestration-v2/Adapters/OpenCode2AdapterV2.test.ts, apps/server/src/orchestration-v2/Adapters/OpenCode2AdapterV2.testkit.ts, apps/server/src/orchestration-v2/ProviderSessionManager.test.ts, ...; selected 260 test files
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, selected: e2e inputs changed: apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts, apps/server/src/orchestration-v2/Adapters/OpenCode2AdapterV2.test.ts, apps/server/src/orchestration-v2/Adapters/OpenCode2AdapterV2.testkit.ts, apps/server/src/orchestration-v2/ProviderSessionManager.test.ts, ...; selected 12 journeys
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: SKIPPED, skip: no changed path is an input of parity: apps/web, apps/hbots-mobile, packages/personal-client, scripts/personal/parity (not apps/hbots-mobile/package.json, scripts/personal/parity/parity.json)
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 847 s wall, 1452 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 8696 MB, swap growth 130 MB, peak load 16.9
  preflight            guards   start    0 s     12 s   1 job  PASS  |#
  server-tests         selected start   12 s    754 s  12 jobs PASS  | #####################################################
  server-tsc           whole    start    0 s     42 s   1 job  PASS  |###
  web-tests            whole    start  690 s    157 s   1 job  PASS  |                                                 ###########
  web-tsc              whole    start  469 s     31 s   1 job  PASS  |                                 ##
  e2e                  selected start  130 s    338 s   1 job  PASS  |         ########################
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start   12 s    118 s   1 job  PASS  | ########
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               skip     start    0 s      0 s   0 jobs SKIP  |
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  130 s    236 s   1 job  PASS  |         #################
```

<!-- gate-timing:end -->
