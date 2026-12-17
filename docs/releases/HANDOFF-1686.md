# 1.68.6: skill picker in the composer (no new upstream)

Branch `feat/skill-picker` from `f6c0a1708d1` (personal-bots/main, live 1.68.5). Built by Opuser for Opusito. It never restarts or arms hbots.

- Release `c3aea76d7252`, rollback `aec27d4a415d` (live 1.68.5).
- Schema migration 225 -> 225: no migration and no schema change.
- Track: full. The phone app changes, so a new APK is published and phones update themselves.

## What changes for Harout

Type skill/ in a chat to pick from your 9 skills (Cinetic, Taste, Scroll craft, Remotion, Agent browser, Speed optimiser, Hill climb, Modern web guidance, PStack). The bot is told to use them.

- **Phone composer:** typing `skill/` at the start of the box or after a space opens the list above the keyboard. The text after it filters by name and description. A tap adds a chip, up to three. The chip's x, Backspace in an empty box, or Back on the open list clears it. Back closes only the list, not the chat.
- **What the bot gets:** the chosen skills travel as a `personal-skills` message context record. The stored text stays as typed. Only that turn's prompt gets a provider-specific instruction at the top: Claude gets the Skill tool with `hbots-shared:<name>` (PStack gets the SKILL.md path), Codex gets `$<name>`, and other providers get "Use the <name> skill". The bubble shows a small "Skill: <label>" tag.
- **The list** is the curated allowlist at `<data root>/config/skill-picker.json` (override `T3CODE_PERSONAL_SKILL_PICKER_FILE`). It is checked at most every 5 s and reloaded when it changes. Only shared-plugin skills are offered. The repo copy is `apps/server/src/personal/skillPicker/skill-picker.json`. The live dev config is byte-identical to it (sha256 `a05a4eec4ee4…`, 9 entries).

## Compatibility

- **Old phone on the new server:** never sends the record, so nothing changes for it. The full emulator suite with the 1.68.4 phone passed flows 1 to 18 (`dev-team/qa/hbots-skill-picker/emulator/sp-oldphone2-*`).
- **New phone on an old server:** the old server fails the new `personalSkills.list` call. The list then says "Skills aren't available. The laptop app may need an update." and no chips are ever sent (`sp-oldserver-*`, flow 19 shows that message as expected).

## Held and risks

- The phone and server must both be on 1.68.6 for the picker to work. The phone updates itself after the release is live.
- `server.ts` and `ProviderTurnStartService.ts` (upstream files) gain 3 lines and 1 line to wire the picker layer. All other changes are in our own folders.

## Verification

- Emulator, branch build with the new phone and new server: flows 1 to 19 PASS (`sp-all3-*`). Flow 19: `skill/` opens the list, `skill/remo` filters to Remotion, a tap makes a chip, Back closes only the list, x removes a chip, and the bot gets the Claude Skill-tool instruction above the text.
- Full gates on the release commit (below), including the background arm64 release APK build.

## Ship (needs Harout's OK)

Ship folder `/home/harout/Claude/AI/dev-team/qa/hbots-1686-skill-picker/ship`: `prep-runner.sh` runs prepare, guards and the dry run. `finish-check.sh` checks the full-track finish (APK, notes, latest.json). `arm.sh` arms the release waiter. Nothing is armed.

## Gate evidence

<!-- gate-evidence:begin sha=c3aea76d7252025517572df7470ca8b3b9cfcc44 release=c3aea76d7252 json-sha256=1ef441c0ed1bf1154b8f77ca17865a1d399455b2966f908f8ffada6422644c79 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/orchestration-v2/ProviderTurnStartService.ts, apps/server/src/personal/PersonalLayerLive.ts, apps/server/src/personal/auth/personalRpcScopes.ts, apps/server/src/personal/providerHooks/ProviderLaunchHooks.ts, ...; selected 585 test files
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, selected: e2e inputs changed: apps/server/src/orchestration-v2/ProviderTurnStartService.ts, apps/server/src/personal/PersonalLayerLive.ts, apps/server/src/personal/auth/personalRpcScopes.ts, apps/server/src/personal/providerHooks/ProviderLaunchHooks.ts, ...; selected 12 journeys
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner
- not run by any gate: apps/hbots-mobile/.claude/skills/verify-hbots-android/scripts/select-flows.test.mjs

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 868 s wall, 1195 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 14508 MB, swap growth 4 MB, peak load 34
  preflight            guards   start    0 s     10 s   1 job  PASS  |#
  server-tests         selected start   10 s    480 s  12 jobs PASS  | #################################
  server-tsc           whole    start    0 s     34 s   1 job  PASS  |##
  web-tests            whole    start  583 s    171 s   1 job  PASS  |                                        ############
  web-tsc              whole    start   89 s     20 s   1 job  PASS  |      #
  e2e                  selected start  394 s    320 s   1 job  PASS  |                           ######################
  personal-client      whole    start   34 s     55 s   1 job  PASS  |  ####
  hbots-mobile         whole    start  490 s     93 s   1 job  PASS  |                                  ######
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start  109 s     13 s   1 job  PASS  |        #
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  583 s    285 s   1 job  PASS  |                                        ####################
```

<!-- gate-timing:end -->
