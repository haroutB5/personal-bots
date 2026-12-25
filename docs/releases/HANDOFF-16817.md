# 1.68.17: forms above the keyboard, Snooze, and a quieter build queue

Branch `fix/forms-keyboard-snooze` from `ef3421dab1b` (personal-bots/main). Built by Opuser for Opusito. **Staged, not released: Harout has not approved the ship yet.**

- Release `8828013114d7`, rollback `90e5b1ee8f7d` (live 1.68.16).
- Schema migration 257 -> 257: no database change, so the runner takes no backup.
- Track: full (new APK), because the phone app changed.

## What changes for Harout

- The box you type in stays above the keyboard in New routine, New bot, Integrations and the settings pages, also with long text. Before, New routine's Time box sat 243 dp behind it.
- Snooze works from the bot menu, and in groups, with every time it offers. Before, it failed with "Schema validation failed".

## What differs from live 1.68.16

- `d8843b9ac4c`: `platform/KeyboardScrollView.tsx`, used by New/Edit routine, New/Edit bot, Memory, Integrations and the settings pages, with a test.
- `e2f887c66b6`: `sheets/SnoozeSheet.tsx` and the group Snooze send a DateTime instead of text, with a test that fails on the old code.
- `44f7544610f`: the release tests name their throwaway runners `hbots-fixturerunner-*`. A real release keeps `hbots-release-run-*`. The launcher also got the repo's import and format rules, which the commit hook asks for.
- `8828013114d`: version files only.
- `ef3421dab1b`: the 1.68.16 release notes.

`heavy-job.sh` is unchanged. **Do not run the runner's `install.sh` for this release.** It is not needed, because real releases keep their unit names, and it would replace the live `heavy-job.sh` with the repo's older copy (two Android slots instead of three, no release check for nested jobs). The live copy should go into the repo first.

## Checks

- **Keyboard, Android 17 emulator at 360 x 785 dp with Gboard** (room between the focused box and the keyboard, before and after):
  - New routine, Time as opened: -243 dp, now 0. Task with 9 lines: -9 dp, now 0.
  - New bot, Instructions with 6 lines: -75 dp, now 0. The cursor stays visible to 34 lines and after a bare Enter.
  - Integrations, last token box: -164 dp, now 0.
  - Memory and Add provider search boxes were already clear (207 and 331 dp) and still are.
  - Evidence: `dev-team/qa/hbots-16817/before`, `after`.
- **Snooze on the emulator, from the bot menu:** In 1 hour, This evening, Tomorrow and Next week each stored the right time on the server, with no error. "Wake now" in the chat's menu woke it. Group Snooze (Tomorrow) stored the right time.
- **Queue:** see `dev-team/qa/hbots-16817/queue-proof.sh` and `live-queue.log`.
  - With a test runner active, five of five real jobs started through the live `heavy-job.sh` in about 0.1 s.
  - On a copy of the live script with its own lock base, `hbots-release-run-1.68.17.service` still blocks a new job (exit 75).
- **Gates:** the 3 that apply pass on `8828013114d7` in 718 s: phone app 2442 tests plus lint and typecheck, parity (list unchanged), release tools 546 passed (4 marked todo, 18 test files selected). Server, web, e2e, personal client and Kotlin were skipped: nothing they read changed.
- **Emulator:** all 19 flows pass in one run on the x86_64 test build of 1.68.17, paired with the staged server. An earlier run was stopped: the emulator's own Pixel Launcher hung after boot and its "isn't responding" box covered every app screen. Evidence: `dev-team/qa/hbots-16817/emulator`.
- **Signed phone APK (arm64):** versionName 1.68.17, versionCode 1068017, 55,351,573 bytes, sha256 `4ce15f9b7debfff8a4a058b179281d06a6037ea9cb72f2f1b801f422e4b7b0b2`, signed with the pinned release certificate.

## Not proven

- The signed arm64 APK was not seen running. It cannot start on this laptop's x86 emulator; the x86_64 build of the same commit stands in for it.
- The keyboard and Snooze checks ran on a test build of the same phone code, before the version number changed to 1.68.17.
- Harout's Oppo with its own keyboard: only the phone can confirm it.
- Other settings pages with text boxes (API keys, Business profile) get the same change through the shared page, but were not opened one by one.
- A snooze running out by itself was not waited for.

## Known, not changed

- The bot menu's "All chats" page lists a snoozed chat like any other, without a mark. The bot's own page has a Snoozed section, and the chat's menu has "Wake now".

## Gate evidence

<!-- gate-evidence:begin sha=8828013114d74c48c1a510836008da6469b6d1ed release=8828013114d7 json-sha256=2910a3bf45266c1dc15a039fc23dd28b0031c7dc2a786ef6057f8c1b30a40376 result=PASS -->

- server-tests: SKIPPED, skip: no changed path is an input of server-tests: apps/server, packages, scripts/personal/adblock, scripts/personal/dsh-runtime, scripts/personal/updates, scripts/personal/sync, scripts/personal/testing (not packages/personal-client/, packages/client-runtime/)
- server-tsc: SKIPPED, skip: no changed path is an input of server-tsc: apps/server, packages (not packages/personal-client/, packages/client-runtime/)
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- e2e: SKIPPED, skip: no changed path is an input of e2e: apps/server, apps/web, packages, scripts/personal/e2e, scripts/personal/node/e2e-smoke.mjs, scripts/personal/testing
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: PASS, selected: release-tools inputs changed: scripts/personal/linux/hbots-release/hbots-release-launch.mjs, scripts/personal/linux/hbots-release/lib/config.mjs, scripts/personal/linux/hbots-release/tests/env.mjs, scripts/personal/linux/hbots-release/tests/release.test.mjs; selected 18 test files

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 718 s wall, 893 s if serial; budget 7 of 12 cores, server lanes 4; min MemAvailable 7485 MB, swap growth 449 MB, peak load 22.2
  server-tests         skip     start    0 s      0 s   0 jobs SKIP  |
  server-tsc           skip     start    0 s      0 s   0 jobs SKIP  |
  web-tests            skip     start    0 s      0 s   0 jobs SKIP  |
  web-tsc              skip     start    0 s      0 s   0 jobs SKIP  |
  e2e                  skip     start    0 s      0 s   0 jobs SKIP  |
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start    0 s    140 s   1 job  PASS  |############
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start    0 s     35 s   1 job  PASS  |###
  release-tools        selected start    0 s    718 s   1 job  PASS  |############################################################
```

<!-- gate-timing:end -->
