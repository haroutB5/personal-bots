# 1.68.11: Claude Opus 5.6 (new default) and Sonnet 5.6, model discovery behind mise launchers

Branch `feat/claude-5-6-models` from `37b4ef84a8c` (`personal-bots/main`, live 1.68.10). Built and shipped by Opuser for Opusito (task `2457d315`); Harout approved the ship on 21 Dec 2026.

- Release `f11604a414af` (full `f11604a414af8a99adc8fa89abdfb505aafd7d21`), rollback `205a45506d9b` (live 1.68.10).
- Schema migration 225 -> 225: no migration and no schema change (backup skipped).
- Track: full. The phone app changes (the default Claude model in `packages/contracts`), so a new arm64 APK is published and phones update themselves.

## What changes for Harout

- **Claude Opus 5.6 and Claude Sonnet 5.6 in the model picker** (released by Anthropic on 21 Dec 2026). Both have a 1M context window, Reasoning from Low to Max (Medium by default, as Anthropic sets it), the Ultracode toggle and Ultrathink. Opus 5.6 has no Fast Mode toggle: Anthropic offers fast mode on Opus 5.5 only. They need Claude Code 2.1.354 or newer (installed); an older Claude Code hides them and shows the upgrade message. Both carry the "new" badge for 7 days.
- **Opus 5.6 is the new default Claude model** (Harout's decision). New bots, seeded bots and the default chat model pick Claude Opus 5.6 at Medium effort. When Claude Code is older than 2.1.354 and does not list 5.6, they fall back to Opus 5.5 as before. Existing bots keep the model they have.
- **Unchanged:** the fallback model, subagents and memory tidy stay on Sonnet 5.5. The bare `opus` and `sonnet` aliases still mean 5.5, as upstream did when 5.5 arrived beside 5. `opus-5.6`, `claude-opus-5.6`, `sonnet-5.6` and `claude-sonnet-5.6` name the new models.
- **Model discovery now reads the real Claude program.** Claude Code is installed through mise here, so the `claude` on the bots' path is a mise shim or command wrapper: a link to the mise binary. Discovery scanned mise and found no model ids, so a model newer than the manifest never appeared (31 of 55 cache entries were empty). It now follows links to their target and asks `mise which claude` (in the Claude environment) for the program behind a mise launcher. The discovery cache is keyed on the real binary. If mise cannot name the program, discovery is skipped instead of scanning mise.

## Implementation details

- `apps/server/src/provider/model-manifest.json`: profiles `opus-5-6` and `sonnet-5-6`, models `claude-opus-5-6` and `claude-sonnet-5-6` (minVersion 2.1.354), both in `currentModels`, `defaults.chat` = `claude-opus-5-6`, `updatedAt` `2026-12-21T20:00:00Z`.
- `packages/contracts/src/model.ts` (`DEFAULT_MODEL_BY_PROVIDER`) and `packages/contracts/src/personalBotModelDefaults.ts` (`PREFERRED_BOT_MODELS` = Opus 5.6, then Opus 5.5).
- `apps/server/src/provider/Drivers/ClaudeModelDiscovery.ts`: `resolveClaudeDiscoveryExecutable` (realpath, then `mise which <tool>` with the Claude env, 10 s timeout); `ClaudeDriver.ts` passes the Claude env and the process spawner.

## Compatibility

- Manifest `updatedAt` moves to `2026-12-21T20:00:00Z`, newer than the cached upstream copy (`2026-12-17T10:46:45Z`, without 5.6), so the bundled manifest wins. A later upstream manifest replaces it only when it is newer.
- The model list comes from the server, so every phone sees the new models at once. Phones on the old APK keep preselecting Opus 5.5 in the new-bot form until they update to 1.68.11 (the preference is compiled into the app); server-side defaults (seeds, default chat) switch at once.

## Verification

- `ClaudeModelCatalog.test.ts` "lists Claude Opus 5.6 and Sonnet 5.6 from Claude Code 2.1.354 with their 5.6 capabilities": names, effort levels with Medium default, no Fast Mode, 1M context, minVersion 2.1.354, aliases, listed from 2.1.354 and not 2.1.353, bundled default chat model is Opus 5.6.
- `ClaudeModelDiscovery.test.ts`: a fake mise layout (shim and command wrapper linking to a fake mise that answers `which claude`, real binary under `installs/claude/9.9.9`). Discovery through either launcher scans the real binary and keeps one cache entry for it; a plain `latest` link is followed; a mise that cannot answer gives no models and no cache entry. With the fix disabled, 2 of these tests fail.
- `seedModel.test.ts` "seeds Opus 5.6 at medium effort when the provider lists it"; `botFormModel.test.ts` "defaults a new Claude bot to Opus 5.6, and to Opus 5.5 when Claude Code does not list 5.6".
- Gates: Harout asked to test only what changed, so the evidence is the blocking tier (below): 56 server test files within one import hop, server and web typechecks, web tests, personal-client and hbots-mobile, all PASS in 370 s. e2e, parity and the other 536 selected server test files run after the release through the finisher's async gates. No emulator QA this release (the phone change is one default-model constant, covered by `botFormModel.test.ts`).
- Signed arm64 release APK built on this laptop (`build-android.sh`): versionName 1.68.11, versionCode 1068011, 55,043,121 bytes, sha256 `5acd8ef9b3ce691f1f2df47b111a591ee2266188f7985e00dface2f00261388c`, signer `bf2aaabe597d0d35538d995c784d31c029cb1adfcf38d3f958593429273af76f`.

## Gate evidence

<!-- gate-evidence:begin sha=f11604a414af8a99adc8fa89abdfb505aafd7d21 release=f11604a414af json-sha256=786bfc6317605730d54f050d57d820d3daf13dcfabb432d6919b4d00f81727e2 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/personal/seedModel.test.ts, apps/server/src/personal/seedModel.ts, apps/server/src/provider/ClaudeModelCatalog.test.ts, apps/server/src/provider/Drivers/ClaudeDriver.ts, ...; selected 592 test files; 56 within 1 import hop of the change block, 536 run after the release
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: DEFERRED, deferred: runs after the release (async tier): e2e inputs changed: apps/server/src/personal/seedModel.test.ts, apps/server/src/personal/seedModel.ts, apps/server/src/provider/ClaudeModelCatalog.test.ts, apps/server/src/provider/Drivers/ClaudeDriver.ts, ...; selected 12 journeys
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: DEFERRED, deferred: runs after the release (async tier): parity inputs changed: packages/personal-client/src/bots/botFormModel.test.ts
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 370 s wall, 737 s if serial; budget 7 of 12 cores, server lanes 4; min MemAvailable 13522 MB, swap growth 0 MB, peak load 31.1
  preflight            guards   start    0 s     20 s   1 job  PASS  |###
  server-tests         selected start   21 s    349 s   7 jobs PASS  |   #########################################################
  server-tsc           whole    start    0 s     37 s   1 job  PASS  |######
  web-tests            whole    start  126 s    166 s   1 job  PASS  |                    ###########################
  web-tsc              whole    start  293 s     18 s   1 job  PASS  |                                               ###
  e2e                  deferred start    0 s      0 s   0 jobs DEFR  |
  personal-client      whole    start    0 s     40 s   1 job  PASS  |#######
  hbots-mobile         whole    start   21 s    106 s   1 job  PASS  |   #################
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               deferred start    0 s      0 s   0 jobs DEFR  |
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
```

<!-- gate-timing:end -->
