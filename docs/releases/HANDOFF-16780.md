# 1.67.80: pinch zoom, pan, double tap and landscape in the phone's full-screen live view

Branch `opuser/hbots-16780` from main `109544934b` (1.67.79, release `7c601dead6a5`): feature `8a0f297afc`, flow-found fix `de06452ccf`, emulator flow 15 `60b834d51d`, version bump `1ad0a9bd3c`, review fixes `725cd1a2de`. Built in worktree `_wt/hbots-slot-2`. Release `725cd1a2de3f`, rollback `7c601dead6a5`. **No schema migration** (165 → 165), no server code change. A phone release: APK (the server release carries the same code as 1.67.79 plus the docs).

Built and reviewed by Opuser for Opusito (task 75baaf7b).

## What changed

- **Zoom model (`src/computer/liveZoom.ts`, pure TS).** Fit (1×) to 5×, pan clamped to the picture, pinch about the finger midpoint, double tap 2.5× / fit, refit on a new box or frame (rotation, keyboard) that keeps the zoomed centre, `screenToFrame` inverse for taps and scroll deltas, `screenInFrame` (2 px slop) so taps on the black bars never click.
- **Native transform.** `HbotsLiveView.kt` draws fit × zoom with one `Matrix` (view `AsyncFunction setZoom(scale, x, y)` in dp, prop `fitAlign`); JS calls it imperatively, no React render per move. `LiveRotation.kt` / module `setRotationAllowed`: `requestedOrientation` SENSOR only while full screen is open, PORTRAIT on Exit, Back, unmount and hand-back.
- **Gestures (`liveZoomGesture.ts`, `ComputerLiveView.tsx`), full screen only; nothing is sent to the laptop for a zoom or pan.**
  - Watch mode: pinch zooms, one finger pans while zoomed, double tap toggles 2.5× / fit. No page or PC input.
  - Take control: one-finger tap clicks at the inverse-transformed point; one-finger drag keeps its meaning (desktop drag, browser scroll); double tap stays a double-click; two fingers always pinch/pan and never click (in full screen they replace the desktop two-finger remote scroll); the Fit chip resets the zoom.
  - Landscape: the view fills the wider screen, refits keeping the zoomed centre; browser control re-sends the Viewport; Exit / Hand back stay reachable.
- **Fixes found by flow 15 (`de06452ccf`).** Browser control gave the touch away on the second finger (termination request now refused in full screen); RN Android still lists the lifting finger at release (`zoomTouchList`: an end drops the changed touches, a release has none).
- **Review fixes (`725cd1a2de`).** P1-1 taps/long press/drag starting on the black bars or the keyboard gap no longer click the picture's clamped edge (desktop and browser). P1-2 after a desktop pinch the stale last finger is no longer fed to the recognizer as a new touch (no stray right-click/click). P2-3 a control or full-screen flip mid-gesture cancels all gesture state. P2-4 a turn or keyboard change mid-pinch rebases the gesture instead of jumping.
- **Emulator flow 15 `computer-zoom-landscape`** (`computer_zoom.py`, `drive.py`, `select-flows.mjs`, docs `features/computer-zoom.md`): browser source on the throwaway server's own headless Brave and a local test page; multitouch via `adb emu event send`, rotation via the emulator accelerometer; page hits proven from the test page's request log. Never touches the real desktop.

## Known and left for later

- **Desktop source is unit-tested, not emulator-tested (P3-8).** Flow 15 drives the browser source; the desktop path (zoomed click mapping, scroll deltas, two fingers never reaching the PC, black-bar taps) is covered by unit tests only.
- **Frame refresh after a resize is not guaranteed quickly.** In one of four flow-15 runs on `725cd1a2de` the browser picture stayed the old (blurred, portrait-shaped) frame for >8 s after the landscape Viewport was re-sent; the same APK passed flow 15 alone twice and in the full re-run. Taking over a bot's tab can also show a stale/blurry frame until Reload. Looks server-side (screencast after resize), not changed here.
- Rotation uses SENSOR, so it ignores the phone's auto-rotate lock while full screen is open.
- P3-5 `setZoom` promise not caught (possible unhandled rejection after unmount). P3-6 the Fit chip sits under the keyboard in control. P3-7 the rotation unlock is not re-applied if the activity is missing or recreated while full screen stays open.
- Slot note: a corrupt `kotlin-compiler-embeddable` 2.1.20 jar in the Gradle cache was replaced (sha1 verified) during the build.

## Verification

- **Review (one Claude Opus subagent, not Fable):** `qa/hbots-16780/review/REVIEW.md`. 2 P1, 2 P2, 4 P3; both P1s and both P2s fixed with unit tests in `725cd1a2de`; P3s above.
- **Unit tests:** `src/computer` 18 files, 312 tests pass (transform math, inverse taps under zoom and top align, pinch, double tap, refit, `screenInFrame`, `zoomTouchList`, rebase, stale-finger desktop diff); Kotlin `LiveFrameFitTest` (zoomed matrix equals `liveZoom.ts`) in the hbots-mobile-kotlin gate; rotation lock is checked by flow 15 only.
- **Full gates:** PASS, 273 s wall with the background arm64 build (table below), `NODE_ENV` and `PB_SECRET_*` unset.
- **arm64:** `qa/hbots-16780/hbots-1.67.80-arm64-release.apk`, sha256 `eda87a4a9b6b23cdd05088d2e520d1d21d8f120ffb3c1899c8f4754f55322ddb`.
- **15 emulator flows:** 15 PASS, 0 FAIL in 437 s against the staged release `725cd1a2de3f`, x86 QA APK `qa/hbots-16780/apk/hbots-release-qa-725cd1a2de3f-x86_64-qa.apk` (`qa/hbots-16780/emulator/hbots-16780-release-qa2-725cd1a2de3f-20261201T224110Z`). The first full run in the chain was 14/15 (flow 15 control-landscape: frame not refreshed after the resize, see Known; `hbots-16780-release-qa-725cd1a2de3f-20261201T223004Z`). Pre-review build `1ad0a9bd3c` also passed all 15.
- **Flow 15 alone on the same APK:** PASS twice (`qa/hbots-16780/emulator/hbots-16780-f15v-20261201T223700Z`, `hbots-16780-f15w-20261201T223854Z`).

## Gate evidence

<!-- gate-evidence:begin sha=725cd1a2de3fe7d284e264ebaad9efae87fc22f9 release=725cd1a2de3f json-sha256=8f8819aba8eed5377261bab933f2141e199cc321213758adb025890f6e9ddc9e result=PASS -->

- server-tests: SKIPPED, skip: no changed path is an input of server-tests: apps/server, packages, scripts/personal/adblock, scripts/personal/dsh-runtime, scripts/personal/updates, scripts/personal/sync, scripts/personal/testing (not packages/personal-client/, packages/client-runtime/)
- server-tsc: SKIPPED, skip: no changed path is an input of server-tsc: apps/server, packages (not packages/personal-client/, packages/client-runtime/)
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- e2e: SKIPPED, skip: no changed path is an input of e2e: apps/server, apps/web, packages, scripts/personal/e2e, scripts/personal/node/e2e-smoke.mjs, scripts/personal/testing
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: PASS, selected: hbots-mobile-kotlin inputs changed: apps/hbots-mobile/modules/hbots-liveview/android/src/main/java/expo/modules/hbotsliveview/HbotsLiveView.kt, apps/hbots-mobile/modules/hbots-liveview/android/src/main/java/expo/modules/hbotsliveview/HbotsLiveViewModule.kt, apps/hbots-mobile/modules/hbots-liveview/android/src/main/java/expo/modules/hbotsliveview/LiveFrameFit.kt, apps/hbots-mobile/modules/hbots-liveview/android/src/main/java/expo/modules/hbotsliveview/LiveRotation.kt, ...; selected 1 Gradle tasks
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner
- not run by any gate: apps/hbots-mobile/.claude/skills/verify-hbots-android/scripts/select-flows.test.mjs

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 273 s wall, 236 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 18964 MB, swap growth 0 MB, peak load 9.2
  server-tests         skip     start    0 s      0 s   0 jobs SKIP  |
  server-tsc           skip     start    0 s      0 s   0 jobs SKIP  |
  web-tests            skip     start    0 s      0 s   0 jobs SKIP  |
  web-tsc              skip     start    0 s      0 s   0 jobs SKIP  |
  e2e                  skip     start    0 s      0 s   0 jobs SKIP  |
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start    0 s    101 s   1 job  PASS  |######################
  hbots-mobile-kotlin  selected start    0 s    123 s   1 job  PASS  |###########################
  parity               whole    start  101 s     12 s   1 job  PASS  |                      ###
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  101 s    172 s   1 job  PASS  |                      ######################################
```

<!-- gate-timing:end -->
