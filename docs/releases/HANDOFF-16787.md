# 1.67.87: the plus sheet's photo grid scrolls, and sheet handles close on drag

Branch `fix/hbots-picker-scroll` from `personal-bots/main` (`a7609eaaed`, 1.67.86, release `d034c77bb953`).

| Commit       | What                                                                                  |
| ------------ | ------------------------------------------------------------------------------------- |
| `292366a13a` | `fix(hbots)`: the plus sheet's photo grid scrolls through the whole library (1.67.87) |
| `31569f95e2` | `fix(hbots)`: dragging a sheet's handle down closes it again (1.67.87)                |
| `fc4b8309fd` | `test(hbots)`: flows find the photo row once the picker has drawn it (1.67.87)        |

- Built in worktree `_wt/hbots-picker-scroll`.
- Release `fc4b8309fde0`, rollback `d034c77bb953`.
- **No schema migration** (165 → 165).
- Android only: the changes touch `apps/hbots-mobile` (one Kotlin view, `SheetShell.tsx`, the verify skill) and the version files.

Built by Opuser for Opusito (task 91b42c09).

## Why

Harout reported that the photo grid in the Android plus sheet (Plus → Add) does not scroll and is not smooth.

Root cause: the embedded photo picker was left in its collapsed state, which Android draws as a fixed grid that does not scroll (only small nudges move it), and the app never called `notifyPhotoPickerExpanded`. Scrolling the collapsed state needs `setCollapsedModeScrollingEnabled` (U extension 23, compileSdk 37), past our compileSdk 36. Separately, dragging any sheet's handle down did nothing on Android: the handle's PanResponder only asked for the gesture on move, and that ask never reached it (touch moves did reach JS), so the brief's "dragging the handle still closes it" was already broken in 1.67.86.

## What changed

- **`HbotsPhotoStripView.kt`:** `onSessionOpened` calls `notifyPhotoPickerExpanded(true)` (logged and ignored if it throws). Expanded, the picker scrolls the whole library and shows its Photos/Collections chips and a one-time privacy note above the photos. Our own Add button stays; the picker's own `× N Done` bar also appears once photos are selected and ends in the same `onSelectionComplete` copy.
- **`SheetShell.tsx`:** the handle claims the touch at start (`onStartShouldSetPanResponder`) and keeps it (`onPanResponderTerminationRequest: false`). It holds only the grabber, so nothing else competes for it. Fixes drag-to-close for every Modal sheet.
- **Verify skill (`apps/hbots-mobile/.claude/skills/verify-hbots-android`):** new `VERIFY_PROBE=photo-scroll` probe (`scrollprobe.py`): 60 numbered photos, swipes measured by row-hash displacement against the library height, pick 3 + Add + tray, handle drag must close; debug modes for input and held touches. `Device.photo_row_y` finds the first photo row from the screen (the picker's surface is not in the UI dump), polling until the picker has drawn; flows 2, 3 and 17 use it.
- Version 1.67.87 (`apps/hbots-mobile/package.json`, `scripts/personal/app-version.txt`).

## Verification

- **Photo-scroll probe, before and after (laptop emulator FindX9Pro-QA, API 37 google_apis x86_64, swiftshader, 60 photos, library about 6700 px):**
  - 1.67.86 (`hbots-release-qa-d034c77bb953-x86_64-qa.apk` on `d034c77bb953`): 20 swipes moved the grid 46 to 108 px each, 1580 px in all (FAIL); Add 3 photos and 3 tray previews OK; handle drag did not close the sheet (FAIL). Evidence `dev-team/qa/hbots-16787/emulator/hbots-16787-scroll-before-final-20261207T033013Z`.
  - 1.67.87 (`hbots-fix-31569f95e2-x86_64-qa.apk` on staged `31569f95e274`; the app code is unchanged in `fc4b8309fd`): swipes moved a full page or more each (734 to over 1149 px), 8772 px over 9 swipes to the end of the library, then 0; order badges 1 to 3, `Add 3 photos`, 3 tray previews; handle drag closed the sheet. PASS. Evidence `dev-team/qa/hbots-16787/emulator/hbots-16787-scroll-after-final-20261207T042140Z`.
  - Proof: `dev-team/qa/hbots-16787/proof/` (`before-1.67.86.png`, `after-1.67.87.png`, and both screen recordings).
- **Root-cause evidence:** `dev-team/qa/hbots-16787/emulator/*debug-sheetdbg*/debug-held.txt` (an instrumented throwaway build: touch moves reach JS on the Add and Chat options sheets, `onMoveShouldSetPanResponder` never runs; Chat options only seemed to close because a drag there started on the backdrop).
- **Helper suites no gate runs:** `test_drive.py` 23/23, `select-flows.test.mjs` 9/9.
- **Android emulator QA (release `fc4b8309fde0`, x86_64 QA APK `hbots-fix-31569f95e2-x86_64-qa.apk`, SHA-256 prefix `9fafb0c8e39a7889`; the app code is the same in `fc4b8309fd`):**
  - Full 17-flow run (`dev-team/qa/hbots-16787/emulator/hbots-16787-release-qa2-20261207T045514Z`, flows 515 s): 16/17 PASS, including flow 2 `pick-three-photos` (3 tray photos, 3 distinct files received) and flow 17. Flow 9 `long-press-reply` failed once on its second leg (long press on the bot reply opened no menu, machine load about 20; the same APK passed flow 9 in the run on `31569f95e274`); `--only 9` rerun passed (`hbots-16787-f9-r2-20261207T051921Z`, 13 s). The rerun before it (`f9-r1`) stopped in setup (pairing), not in the flow.
  - Earlier full run on `31569f95e274`: 15/17; flows 2 and 17 tapped before the picker had drawn and hit its chips, fixed in `fc4b8309fd` and passed on rerun (`hbots-16787-f2f17-20261207T042354Z`, 2/2).
- **Signed arm64 release APK (`versionCode 1067087`):** `dev-team/qa/hbots-16787/hbots-1.67.87-arm64-release.apk`, `50363311` bytes, SHA-256 `ef7764a7687abd7013f1ddff24ce1a013a1c5ca8c246647b787851f1f8733ab6`.

## Gate evidence

<!-- gate-evidence:begin sha=fc4b8309fde078229fcb40b655c006545548970a release=fc4b8309fde0 json-sha256=152c98a65a8e6be4ab5d682cd9542856004d4cea244a53d8ff89ab4236fc4448 result=PASS -->

- server-tests: SKIPPED, skip: no changed path is an input of server-tests: apps/server, packages, scripts/personal/adblock, scripts/personal/dsh-runtime, scripts/personal/updates, scripts/personal/sync, scripts/personal/testing (not packages/personal-client/, packages/client-runtime/)
- server-tsc: SKIPPED, skip: no changed path is an input of server-tsc: apps/server, packages (not packages/personal-client/, packages/client-runtime/)
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- e2e: SKIPPED, skip: no changed path is an input of e2e: apps/server, apps/web, packages, scripts/personal/e2e, scripts/personal/node/e2e-smoke.mjs, scripts/personal/testing
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: PASS, selected: hbots-mobile-kotlin inputs changed: apps/hbots-mobile/modules/hbots-share/android/src/main/java/expo/modules/hbotsshare/HbotsPhotoStripView.kt; selected 1 Gradle tasks
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 679 s wall, 526 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 11442 MB, swap growth 0 MB, peak load 41.8
  server-tests         skip     start    0 s      0 s   0 jobs SKIP  |
  server-tsc           skip     start    0 s      0 s   0 jobs SKIP  |
  web-tests            skip     start    0 s      0 s   0 jobs SKIP  |
  web-tsc              skip     start    0 s      0 s   0 jobs SKIP  |
  e2e                  skip     start    0 s      0 s   0 jobs SKIP  |
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start    0 s    191 s   1 job  PASS  |#################
  hbots-mobile-kotlin  selected start   31 s    305 s   1 job  PASS  |   ###########################
  parity               whole    start    0 s     30 s   1 job  PASS  |###
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  192 s    487 s   1 job  PASS  |                 ###########################################
```

<!-- gate-timing:end -->
