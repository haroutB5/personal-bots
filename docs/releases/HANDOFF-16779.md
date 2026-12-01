# 1.67.79: bots open the shared Brave themselves; the phone live view fits the screen

Branch `opuser/hbots-16779` from Neon's `feat/shared-brave-autolaunch` (`75e005753b`, `9c9002bf30`) on trunk `aee8e30103` (1.67.78 live, release `43eb75f6fbe0`), plus the review fix `7c601dead6` and the version bump `3d608958d2`, built in worktree `_wt/hbots-slot-2`. Release `7c601dead6a5`. **No schema migration** (165 → 165), no data step. A phone release: server and APK.

Built and reviewed by Opuser for Opusito (task 034b7dd7); Harout approved shipping the branch in Neon's chat.

## What changed

- **Shared Brave auto-launch (server).** With `T3CODE_PERSONAL_BROWSER_BACKEND=shared`, when Brave-Shared is not running or its `DevToolsActivePort` is stale and no live process holds `SingletonLock`, the server clears the stale lock/port files of that profile only, resolves Brave, picks headed (`--ozone-platform=wayland` when a Wayland session is found) or `--headless=new`, starts Brave detached with `--remote-debugging-port=0`, and polls the port file (15 s, single-flight in-process). A live lock refuses the launch. Files: `sharedBrowser.ts`, `browserBackend.ts`, `driver.ts`, `browserLaunch.ts` and tests.
- **Brave survives hbots restarts (review fix P1-2, `7c601dead6`).** Under systemd (`INVOCATION_ID` set) Brave starts through `systemd-run --user --scope --collect --quiet --unit=hbots-shared-brave-<pid>-<ms> --`, so it lives in its own scope, not in `hbots.service`'s cgroup, which `KillMode=control-group` kills on every release, nightly apply or crash restart. The scope execs Brave, so pid and exit status are Brave's.
- **Live view (phone).** `LiveFrameFit.kt` fits the frame by its bitmap pixel size (device pixel ratio) instead of the CSS-size metadata, which fixes the 2× zoom/crop; touches still map to CSS px. Taking control sends a `Viewport` message at once, so the laptop browser resizes to the phone straight away. Files: `HbotsLiveView.kt`, `LiveFrameFit.kt`, `liveViewport.ts`, `ComputerLiveView.tsx` and tests.

## Known and left for later

- **A bot can open a focused Brave window on the desktop (review P1-1, not changed; Opusito/Harout to decide).** If Brave-Shared is closed, a bot action (new tab, type, takeover) now opens it headed; Hyprland focuses new windows and the new tab focuses the address bar, so keystrokes Harout is typing elsewhere can land there. This is the approved behaviour of the branch. Suggested follow-up: an off switch and/or headed launch only on a human takeover.
- Before login (no graphical session) the launch is headless on the real profile; Harout's own Brave-Shared launch may then hand off to the invisible instance (P2-1). Suggested: launch only with a graphical session.
- Narrow race in stale-lock cleanup if Harout starts Brave-Shared in the same millisecond (P2-2); Chromium clears same-host orphan locks itself, so the cleanup could be dropped.
- P3s: throwaway servers inherit `BACKEND=shared`/`SHARED_DIR` from units that load `~/.config/hbots/env` (no gate triggers a browser action today); a timed-out launch leaves Brave running; a >2 s `/json/version` while starting is classed `wrong-browser`; Brave's stderr is dropped; Brave gets the whole server env (no secrets in it today); texts still say "Ask Harout to open it"; a mistyped `SHARED_DIR` creates a fresh profile; Brave keeps the server's `Nice=-5`. Live view nits: `liveOpenRef` reset ordering, a possible double resize during a full-screen layout change, unused `meta` param.

## Verification

- **Review (one Claude subagent, not Fable):** `qa/hbots-16779/review/REVIEW.md`. 2 P1: P1-2 fixed with tests in `7c601dead6`; P1-1 returned as above. No unit test starts a real Brave (spawn is injected). A nested `systemd-run --user --scope` from inside a transient user service was checked to land in its own `app.slice/*.scope` and pass the exit code through.
- **Browser tests:** `src/personal/browser/` 533 pass, 12 skipped (real-Brave tests off with `PB_SKIP_REAL_BRAVE=1`).
- **Full gates:** PASS, 677 s wall with the background arm64 build (table below), run with `NODE_ENV`, `PB_SECRET_*`, `T3CODE_PERSONAL_BROWSER_BACKEND` and `T3CODE_PERSONAL_BROWSER_SHARED_DIR` unset and `PB_SKIP_REAL_BRAVE=1`.
- **arm64:** `qa/hbots-16779/hbots-1.67.79-arm64-release.apk`, sha256 `467b1987e74607d3bbd027ef649e400136b99029f9426a4ab545f12a7422e461`.
- **14 emulator flows:** 14 PASS, 0 FAIL in 226 s against the staged release, x86 QA APK `qa/hbots-16779/apk/hbots-release-qa-7c601dead6a5-x86_64-qa.apk` (`qa/hbots-16779/emulator/hbots-16779-release-qa-7c601dead6a5-20261201T172735Z`).
- **Slot note:** slot 2's `node_modules/.pnpm/typescript@6.0.3/lib/typescript.js` (written 29 Nov) had a one-bit flip (a space became `0` at byte 9085468), which broke the knip pre-commit hook. A checksum compare of the slot's `.pnpm` tree against a fresh install found no other damaged file; the good copy was restored and the bad one kept at `qa/hbots-16779/review/typescript-6.0.3.js.slot2-corrupt`. Other checkouts' copies are intact. Worth watching given the 1 Dec btrfs freeze.

## Gate evidence

<!-- gate-evidence:begin sha=7c601dead6a5a6d647b331c0bfbd31b48830ba1f release=7c601dead6a5 json-sha256=b0fa79c41a6701a397c2ac2ce13203453ec7ac993603cb93f11df7d869369a1a result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/personal/browser/browserBackend.ts, apps/server/src/personal/browser/browserLaunch.ts, apps/server/src/personal/browser/driver.test.ts, apps/server/src/personal/browser/driver.ts, ...; selected 287 test files
- server-tsc: PASS, exit 0
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- e2e: PASS, selected: e2e inputs changed: apps/server/src/personal/browser/browserBackend.ts, apps/server/src/personal/browser/browserLaunch.ts, apps/server/src/personal/browser/driver.test.ts, apps/server/src/personal/browser/driver.ts, ...; selected 12 journeys
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: PASS, selected: hbots-mobile-kotlin inputs changed: apps/hbots-mobile/modules/hbots-liveview/android/src/main/java/expo/modules/hbotsliveview/HbotsLiveView.kt, apps/hbots-mobile/modules/hbots-liveview/android/src/main/java/expo/modules/hbotsliveview/LiveFrameFit.kt, apps/hbots-mobile/modules/hbots-liveview/android/src/test/java/expo/modules/hbotsliveview/LiveFrameFitTest.kt; selected 1 Gradle tasks
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 677 s wall, 1308 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 11561 MB, swap growth 68 MB, peak load 17.3
  preflight            guards   start    0 s      5 s   1 job  PASS  |#
  server-tests         selected start    5 s    620 s  12 jobs PASS  |#######################################################
  server-tsc           whole    start  526 s    151 s   1 job  PASS  |                                               #############
  web-tests            skip     start    0 s      0 s   0 jobs SKIP  |
  web-tsc              skip     start    0 s      0 s   0 jobs SKIP  |
  e2e                  selected start  225 s    301 s   1 job  PASS  |                    ###########################
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start    5 s     91 s   1 job  PASS  |########
  hbots-mobile-kotlin  selected start   96 s    129 s   1 job  PASS  |         ###########
  parity               whole    start    0 s     11 s   1 job  PASS  |#
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start   96 s    245 s   1 job  PASS  |         ######################
```

<!-- gate-timing:end -->
