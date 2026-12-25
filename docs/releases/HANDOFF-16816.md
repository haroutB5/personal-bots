# 1.68.16: message box above the keyboard, phone time zone, and Sonnet 5.6 High helpers

Branch `feat/helper-default-sonnet56` from `2f9f4a346a5` (personal-bots/main). Built by Opuser for Opusito. **Staged, not released: Harout has not approved the ship yet.**

- Release `90e5b1ee8f7d`, rollback `7c259db5cb98` (live 1.68.15).
- Schema migration 257 -> 257: no database change, so the runner takes no backup.
- Track: full (new APK), because the phone app changed.

## What changes for Harout

- The message box stays right above the keyboard. Before, it dropped 34 dp behind it when the helper chip appeared above the chat.
- Times in the app follow the time zone the phone is in, and change when you travel. Before, every time was shown in London time. Routines keep their own saved zone and still run when they did.
- Every helper a Claude bot starts runs on Sonnet 5.6 at high effort, whatever the bot itself runs on, unless the call names another model or effort. The helper chip shows the model and effort that really ran.

## What differs from live 1.68.15

- `42faa6f3100`: the keyboard fix (`useKeyboardInset.ts`, `keyboardInset.ts`) with a regression test.
- `767f968eae2`: version files only.
- `9974f237ac6`: the helper default (`apps/server/src/personal/claude`, `personal/providerHooks/claudeQueryOptions.ts`, `ClaudeAdapter.ts`).
- `a2cc8963a3c`: the time-zone fix (`apps/hbots-mobile/src/time` and the shared time wording in `packages/personal-client`). Same patch as `4c95d20f328` on `fix/phone-timezone`.
- `90e5b1ee8f7`: the web-to-Android parity list, refreshed because the time-zone fix moved line numbers. No app or server code.
- `af3acc394b5`, `2f9f4a346a5`: the 1.68.15 release notes, and the chat hand-over tests added to the server gate.

## Helper default: how it works

No single Claude Code setting reaches every helper type, so three carry it:

- **Environment:** `CLAUDE_CODE_SUBAGENT_MODEL` and `CLAUDE_CODE_SUBAGENT_EFFORT`, for types with no model of their own (general-purpose, claude).
- **Agent definitions:** Explore and Plan ignore the model variable, so hbots defines both with the exact model.
- **A hook on the Agent tool:** built-in types that name their own model (web-fetch, statusline-setup), and helpers started by a helper.

Overrides: `PERSONAL_SUBAGENT_MODEL` and the new `PERSONAL_SUBAGENT_EFFORT` (`off` or another value). `PERSONAL_EXPLORE_MODEL` and `PERSONAL_EXPLORE_EFFORT` still set Explore apart. If the installed Claude Code does not know the model, hbots does not send it.

Not covered:

- **Forks** are a second copy of the bot, so Claude Code always runs them on the bot's own model and effort. Forked skills ignore the effort setting too.
- **web-fetch and statusline-setup on a Sonnet 5.5 bot** run on Sonnet 5.5 at high effort: these types only accept the name "sonnet", which means the bot's own Sonnet version there.
- **Plugin helpers** that set their own model or effort keep it.

## Checks

- **Helper default on a throwaway server:** 25 of 25 real helpers ran the expected model and effort, and the chip matched each transcript. Bots: Opus 5.6, Fable 5.2 and Haiku 5.5 at low effort, Sonnet 5.5 at medium. The server had none of the helper variables in its own environment. Evidence: `dev-team/qa/hbots-helper-default/evidence.jsonl`.
- **Keyboard on the Android 17 emulator:** the gap is 0 in every chat case; 1.68.15 hid 34 dp. Evidence: `dev-team/qa/hbots-keyboard/after/meas.log`.
- **Time zone on the emulator:** checked in New York, Athens and Kathmandu, from a cold start, on return to the app and with the app left open. Evidence: `dev-team/qa/hbots-timezone/after`.
- **Gates:** all 9 that apply pass on `90e5b1ee8f7d` in 1596 s. Server tests 9206 passed (24 skipped), web 3066, phone app 2434, personal client 1208, release tools 609 (4 marked todo), plus e2e (12 journeys), parity and both typechecks. The Kotlin gate was skipped: no native phone code changed. An earlier run on `a2cc8963a3ca` stopped on the stale parity list, now refreshed.
- **Emulator:** all 19 flows pass on the x86_64 test build of 1.68.16, paired with the staged server. 17 passed in the full run; 10 and 19 failed there and passed when run alone. Flow 10 read the screen a moment before the card's reason was drawn (its own screenshot shows it). Flow 19's chat had been idle past the 2-minute release, and the test's stand-in Claude keeps no transcript to resume, as in 1.68.14. The flows ran on `a2cc8963a3ca`, whose `dist` equals `90e5b1ee8f7d` except for the version stamp and the web manifest. Evidence: `dev-team/qa/hbots-16816/emulator`.
- **Signed phone APK (arm64):** versionName 1.68.16, versionCode 1068016, 55,350,909 bytes, sha256 `ca8f8e654db6a943c27a08241b9a3dbf41a489f0b6f05a602a7aa0d10013f4b8`, signed with the pinned release certificate (`release-cert.sha256`).

## Not proven

- The signed arm64 APK was not seen running. It cannot start on this laptop's x86 emulator; the x86_64 build made from the same phone code (commit `4c95d20f328`) stands in for it.
- A chat opened with the keyboard already up: only the regression test covers it.
- The New routine and New bot forms do not move for the keyboard. That fault is older and is not fixed here.
- The bot menu's Snooze sheet fails with "Schema validation failed". That fault is older and is not fixed here.

## Gate evidence

<!-- gate-evidence:begin sha=90e5b1ee8f7dd6a5c1904ec1b5407b5a4de1600c release=90e5b1ee8f7d json-sha256=a7fcfa6467ab4853c90982118a0147812e1370fc32e1095d039954276c7bdeaf result=PASS -->

- server-tests: PASS, exit 0
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, exit 0
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: PASS, selected: release-tools inputs changed: scripts/personal/linux/hbots-release/lib/serverTestSelect.mjs, scripts/personal/linux/hbots-release/tests/gate-scope.test.mjs, scripts/personal/node/gates-linux.json, scripts/personal/node/gates-linux.scoped.json; selected 30 test files
- gate command changed in this change: server-tests; the base command runs

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 1594 s wall, 3393 s if serial; budget 7 of 12 cores, server lanes 4; min MemAvailable 3569 MB, swap growth 1055 MB, peak load 26.4
  preflight            guards   start    0 s     15 s   1 job  PASS  |#
  server-tests         whole    start   15 s   1022 s   4 jobs PASS  | ######################################
  server-tsc           whole    start  904 s    690 s   1 job  PASS  |                                  ##########################
  web-tests            whole    start  904 s    174 s   1 job  PASS  |                                  #######
  web-tsc              whole    start    0 s     21 s   1 job  PASS  |#
  e2e                  whole    start   15 s    370 s   1 job  PASS  | ##############
  personal-client      whole    start  385 s     59 s   1 job  PASS  |              ##
  hbots-mobile         whole    start 1103 s    164 s   1 job  PASS  |                                          ######
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start  385 s     29 s   1 job  PASS  |              #
  release-tools        selected start    0 s    849 s   1 job  PASS  |################################
```

<!-- gate-timing:end -->
