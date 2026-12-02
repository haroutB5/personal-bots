# 1.67.81: the delegated task card is full width, names provider/model/effort and shows what the sub-agent got done; device-panel emulators shut themselves down

Branch `opuser/hbots-16781` from main `1a9001167f` (1.67.80, release `725cd1a2de3f`): card feature `06de0e7007`, version bump `18b882d258`, card review fixes `bacd2f10e5`, flow-16 measure fix `a14d8b447d`, context-budget fix `f3db966f5a`, web card tests `63cc518b05`, QA stylus harness `628f7c507b`, device auto-close `93d6831093`, auto-close review fixes `443e28a61b`, re-review fixes `9d90f930f6`. Built in worktree `_wt/hbots-subagent-progress`. Release `9d90f930f6e5`, rollback `725cd1a2de3f`. **No schema migration** (165 → 165). Server and phone release: the work-record contract, bot instructions and device auto-close are server code; the card is in the APK.

Built and reviewed by Opuser for Opusito (task 660ecae1).

## What changed

- **Card layout (`apps/hbots-mobile`, shared `packages/personal-client/src/conversation/delegationModel.ts`).** The card fills the chat row. It used to take about 65% of a 360 dp phone, with the name and model squeezed to "O... / O...". The header puts the bot's name on its own line, with a `provider · model · effort` line under it (two lines allowed). Interrupt moved to a footer row beside Work record (96x40 dp, 4 dp hit slop).
- **Progress while it runs.** The card fetches the child task's work record as soon as an `update_work_record` call appears or finishes; otherwise it fetches every ~20 s while the child's activity changes. It lists the latest three `done` points under "Done so far", plus "Next: …" and the live step row (a stale next step never hides live activity). With no done points it falls back to decisions ("Progress notes"), then to the raw steps as before. Points that mask to the same text show once.
- **Work record `done` list (server).** An optional `done` list was added to the contract, the `update_work_record` input, `applyWorkRecordPatch`, render, the task screen and the record card. The bot instructions ask for a done line after each milestone and a `nextStep` with each update. The prompt wording was tightened so the context budget is not raised (app rules 8489 → 8485 bytes, tool list unchanged at 65759).
- **Device auto-close (server, `apps/server/src/device/DeviceAutoClose.ts`, `DeviceUsage.ts`, `PersonalDeviceAutoCloseReactor.ts`).** An emulator or simulator that `device_open` booted is powered off in two cases:
  - Rule 1: the chat turn (engine `TurnEnded`) or task of the thread whose agent opened it ends. A failed turn the provider will retry is skipped, and so is a device used again after the turn ended.
  - Rule 2: 30 minutes pass with no use (60 s sweep).

  It is never closed while a Device panel stream watches it; closing the panel restarts the 30-minute window. It is never closed when the tools did not boot it: QA-script emulators, attach-only devices, and anything booted before a server restart (the tracker lives in memory). Before acting, auto-close re-lists only hosts that are already running, and acts only on a complete, fresh listing. A host it did not list, a host that is not ready, an incomplete platform, an `[android-utils]`/`[apple-utils]` probe error, or a boot newer than the listing all leave the record alone. A device shown under another name (a reused serial) is never closed. Android boots carry the hub's boot mark (`lastUsedAt`, the `bootcompleted.ini` mtime): the record adopts the first new mark after it boots and is dropped when the mark changes, so a later boot of the same AVD on the same serial is never ours. Turn ends and sweeps run one at a time, and a sweep re-checks before powering off. An unconfirmed power-off or claim release keeps the record and retries after the next idle window. On a shared device only the ended thread's claim is released. The turn and task watchers restart after a defect or an end. Every close is logged with its reason.

- **Emulator flow 16 `delegation-card-progress`** (`drive.py`, `select-flows.mjs`, fake Claude trigger `WRPROGRESS<n>` in `scripts/personal/testing/fake-claude/cli.js`). It measures the card, the header lines and the Interrupt button on the 360 dp AVD in dark mode, checks the done points and Next while Working, then interrupts.
- **QA harness (`628f7c507b`).** The QA emulator presets turn off Gboard stylus handwriting. After flow 15's raw multitouch, the "Try out your stylus" sheet swallowed flow 16's typed message.

## Reviews

- **Card (Opus review of `06de0e7007`):** no P1, four P2, all fixed in `bacd2f10e5`: a stale next step no longer hides live activity, flow 16 measures the right card, the fake WRPROGRESS timer is cleared on interrupt, and three P3 polish items.
- **Auto-close (Opus review of `93d6831093`):** two P1s, fixed in `443e28a61b`. P1-1: a record keyed by serial alone could power off a QA emulator that reused the serial. P1-2: rule 1 never fired on a normal chat turn. Four P2s were also fixed there.
- **Auto-close re-review (Opus, of `443e28a61b`):** no new P1. P1-1 was only partly fixed: an incomplete listing was ignored, and a same-AVD re-boot was missed. New P2s:
  - the watcher was not restarted after a defect;
  - closing the panel started no idle window;
  - a listing started before a boot could wipe that boot's record;
  - the checks were not serialised.

  All are fixed in `9d90f930f6`, with a test each. Each new test fails when its fix is reverted (mutation-checked).

## Known risks and left for later

- **A narrow same-AVD window remains.** If somebody kills our emulator and boots the same AVD on the same serial before any listing has seen our boot's mark (one sweep, at most about 60 s), that boot's mark is adopted as ours. The verify-hbots-android QA emulators use port 5672 and refuse an AVD already in use, so they cannot take that path.
- **iOS has no boot identity.** The hub exposes none, so a simulator UDID booted again elsewhere between listings is still judged by its name.
- **An emulator started with `-read-only` may not rewrite `bootcompleted.ini`.** Then no new mark is adopted, and the name check alone applies (the behaviour before this fix).
- **The tracker lives in memory.** Devices booted before a server restart are never auto-closed and stay on until closed by hand.
- **The gates do not select the device test files.** The server-tests gate lists `DeviceAutoClose.test.ts`, `DeviceService.test.ts`, `DeviceHubProxy.test.ts` and `AgentDeviceTarget.test.ts` as "not run by any gate". They were run by hand at `9d90f930f6e5`: device, personal reactors and mcp, 62 files, 835/835 (`qa/hbots-16781/device-tests-9d90f930f6e5.log`).
- **Tested on emulator only.** The card was not tested on a real phone. The emulator flows run against a fake Claude, so real sub-agents only show "Done so far" once they write `done` points (the instructions ask them to).

## Verification

- **Unit tests:**
  - server device, reactor and mcp: 835/835 at `9d90f930f6e5`;
  - server typecheck: all 5 configs exit 0;
  - lint and fmt: 0;
  - pre-commit `knip:check`: ok;
  - personal-client `delegationModel` + `botModelLabel`: 51/51.
- **Full gates:** PASS, 1140 s wall with the background arm64 build (table below), with `NODE_ENV` and `PB_SECRET_*` unset.
- **arm64:** `qa/hbots-16781/hbots-1.67.81-arm64-release.apk`, sha256 `9808299c7c1560a430c22652972d7092c426de0d1f4b160fe26ac2a7dadfa7d5`.
- **16 emulator flows:** 16 PASS, 0 FAIL, in 313 s against the staged release `9d90f930f6e5`, using the x86 QA APK of the same commit on the default AVD FindX9Pro-QA. Evidence: `qa/hbots-16781/emulator/hbots-16781-release-qa-9d90f930f6e5-20261202T224454Z`. Flow 16 results:
  - the card is 91% of the screen wide (328 dp);
  - the name 'Developer' and the line 'Claude Code · Sonnet 5.5 · Medium effort' are each 226 dp wide;
  - "Done so far" shows three points plus 'Next: Run the emulator flow' while Working;
  - Interrupt is 96x40 dp in the footer;
  - Interrupt cleared the points.

  Screenshot: `shots/f16-card-progress.png`. Chain log: `qa/hbots-16781/chain-9d90f930f6.log`.

## Gate evidence

<!-- gate-evidence:begin sha=9d90f930f6e5fdc03abacf6aa17f4541589d9dc5 release=9d90f930f6e5 json-sha256=6f25ac24ddb05ee3be561e7752a799d6107d90ecc1656b2b266abca85af139d6 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/device/AgentDeviceShim.ts, apps/server/src/device/AgentDeviceTarget.test.ts, apps/server/src/device/DeviceAutoClose.test.ts, apps/server/src/device/DeviceAutoClose.ts, ...; selected 437 test files
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, selected: e2e inputs changed: apps/server/src/device/AgentDeviceShim.ts, apps/server/src/device/AgentDeviceTarget.test.ts, apps/server/src/device/DeviceAutoClose.test.ts, apps/server/src/device/DeviceAutoClose.ts, ...; selected 12 journeys
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner
- not run by any gate: apps/hbots-mobile/.claude/skills/verify-hbots-android/scripts/select-flows.test.mjs
- not run by any gate: apps/server/src/device/AgentDeviceTarget.test.ts
- not run by any gate: apps/server/src/device/DeviceAutoClose.test.ts
- not run by any gate: apps/server/src/device/DeviceHubProxy.test.ts
- not run by any gate: apps/server/src/device/DeviceService.test.ts

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 1140 s wall, 2118 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 9887 MB, swap growth 130 MB, peak load 38.3
  preflight            guards   start    0 s      7 s   1 job  PASS  |#
  server-tests         selected start    8 s   1132 s  12 jobs PASS  |############################################################
  server-tsc           whole    start  499 s     58 s   1 job  PASS  |                          ###
  web-tests            whole    start  829 s    292 s   1 job  PASS  |                                            ###############
  web-tsc              whole    start  637 s     39 s   1 job  PASS  |                                  ##
  e2e                  selected start  127 s    371 s   1 job  PASS  |       ####################
  personal-client      whole    start  556 s     81 s   1 job  PASS  |                             ####
  hbots-mobile         whole    start    8 s    120 s   1 job  PASS  |######
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start    0 s     18 s   1 job  PASS  |#
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  127 s    149 s   1 job  PASS  |       ########
```

<!-- gate-timing:end -->
