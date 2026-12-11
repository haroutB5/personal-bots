# 1.67.94: Antigravity bot replies appear in chat while background commands keep a prompt open

Branch `fix/antigravity-output` from `646fc054c0` (1.67.93's `MAIN_SHA`, release `2bb3b2a38361`). Built in worktree `_wt/hbots-antigravity-output`.

- Release `f6c680ae2132`, rollback `2bb3b2a38361` (1.67.93, live).
- **No schema migration (171 → 171).** Binary rollback is safe.
- **Full track:** `packages/personal-client/src/conversation/batchedReplies.ts` changed, so this ships both the server release and the arm64 Android APK (`latest.json`).

## Root causes

Unlike Claude (whose turns settle between replies and background work), Antigravity's `agy acp` backgrounds any command running past 10 s and holds `session/prompt` open across hours of wakes and steered follow-ups. In a real Neon session (`3f34e5bf-78dd-47f7-97ca-737eb4d6a597`), a single run stayed `running` across 13 complete replies — including an answer to `"Update me"` — and two issues hid every reply from chat:

1. **Server stream never closed on `usage_update` (`packages/provider-acp/src/server/adapter.ts`):** Antigravity marks reply boundaries with `usage_update` (`replyEndsWithUsageUpdate: true`), but `handleSessionUpdate` only cleared `replyOpen` without calling `closeTextStreams(context)`. The open `assistant_message` stayed `streaming: true`, so `SettledTextOnly` dropped it from the phone's live stream and `replyLiveLine` skipped it.
2. **Client batching hid every reply during a live run (`packages/personal-client/src/conversation/batchedReplies.ts`):** In the default "Replies in one go" mode (`repliesStreamed === false`), `batchReplies` hid all messages while the run stayed `running`, and after run completion still dropped earlier replies before the last tool call.

## What it does

- **ACP adapter (`packages/provider-acp/src/server/adapter.ts`, `apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts`):**
  - On `usage_update` (for `replyEndsWithUsageUpdate` flavors), idles reported subagents and closes open text streams immediately so settled replies flow through `SettledTextOnly`.
  - When background work holds the turn open (`hasRunningWork`), schedules a 1.5 s quiet check keyed by `replyConfirmGeneration` and promotes the settled `assistant_message` to `phase: "final_answer"` via `turn_item.updated`. Any new `tool_call`, text/thought chunk, plan, approval, or user-input request cancels promotion (handling `agy acp` emitting `usage_update` ~150 ms before a same-step tool call), whereas ongoing stdout `tool_call_update` events on already-open background commands do not.
  - Forwards optional `testHooks` in `AntigravityAdapterV2` for deterministic prompt-settled synchronization in tests.
- **Client reply batching (`packages/personal-client/src/conversation/batchedReplies.ts`):**
  - Renders settled `final_answer` messages immediately during a live run and retains them after later tools run.
  - Skips `final_answer` rows in `replyLiveLine` (and guards the legacy no-assistant-rows fallback) so the live status header shows active background work rather than repeating the already-visible chat bubble.

## Commits

| Commit       | What                                                                                  |
| ------------ | ------------------------------------------------------------------------------------- |
| `126b0c3137` | Fix Antigravity replies hidden during open background-command runs + regression tests |
| `f6c680ae21` | Version bump to 1.67.94                                                               |

## Verification

- **Gates** (`gates-linux.scoped.json`, full untiered, full track with background arm64 APK build) on `f6c680ae2132`:
  - **PASS:** preflight (16 s), server-tests (242 selected files, 508 s), server-tsc (46 s), web-tests (93 s), web-tsc (80 s), e2e (12 journeys, 304 s), personal-client (42 s), hbots-mobile (66 s), parity (14 s), and arm64 release APK (216 s).
  - **Skipped:** hbots-mobile-kotlin and release-tools (no inputs changed).
  - **Wall time:** 843 s (`dev-team/qa/hbots-16794/gates-f6c680ae2132.log`).
  - **APK:** `dev-team/qa/hbots-16794/hbots-1.67.94-arm64-release.apk`, sha256 `c70f8d1984717c37c979fdbacaba1e91d6aeb3d97916959a91e5b418af5ff57f`.
- **Targeted package tests** run on `126b0c3137`:
  - `packages/provider-acp`: 8/8 files, 108/108 tests PASS.
  - `apps/server`: `AntigravityAdapterV2.test.ts` (35/35, including live background-command promotion, steered `"Update me"` reply, and pre-tool commentary non-promotion), `SettledTextOnly.test.ts` (3/3), `AcpAdapterV2.test.ts` (141/141), `AcpRegistryAdapterV2.test.ts` (46/46).
  - `packages/personal-client`: 100/100 files, 1,194/1,194 tests PASS (including live `final_answer` display and retention across later tools).

## Gate evidence

<!-- gate-evidence:begin sha=f6c680ae213267707df5ec17967318ec380724b6 release=f6c680ae2132 json-sha256=b673ee301a56387a825a3cf257a5b6e08d478f36d0a232a9a772f36d232ac532 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.test.ts, apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts, packages/provider-acp/src/server/adapter.ts; selected 242 test files
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, selected: e2e inputs changed: apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.test.ts, apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts, packages/personal-client/src/conversation/batchedReplies.test.ts, packages/personal-client/src/conversation/batchedReplies.ts, ...; selected 12 journeys
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 840 s wall, 1169 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 11879 MB, swap growth 300 MB, peak load 13.6
  preflight            guards   start    0 s     16 s   1 job  PASS  |#
  server-tests         selected start   16 s    508 s  12 jobs PASS  | ####################################
  server-tsc           whole    start  320 s     46 s   1 job  PASS  |                       ###
  web-tests            whole    start  464 s     93 s   1 job  PASS  |                                 #######
  web-tsc              whole    start  366 s     80 s   1 job  PASS  |                          ######
  e2e                  selected start   16 s    304 s   1 job  PASS  | ######################
  personal-client      whole    start    0 s     42 s   1 job  PASS  |###
  hbots-mobile         whole    start  558 s     66 s   1 job  PASS  |                                        #####
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start  429 s     14 s   1 job  PASS  |                               #
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  623 s    216 s   1 job  PASS  |                                             ###############
```

<!-- gate-timing:end -->
