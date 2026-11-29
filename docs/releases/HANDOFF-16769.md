# 1.67.69: Computer tab: take control of the desktop, Follow bot, Live | Stats

Based on 1.67.68 (trunk `70717d8cd1`, live release `83983927f318`). Branch `feat/hbots-computer-tab-1.67.69`, built in slot `_wt/hbots-slot-1`. **No migration** (schema stays 165), so the release runner skips the backup (`--migration-before 165 --migration-after 165`). `apps/hbots-mobile` (including the `hbots-liveview` and `hbots-secure` Kotlin modules) and `apps/server` changed, so this is a full release with the signed arm64 APK.

Built by Opuser for Opusito's brief of 29 Nov 2026, from Harout's words: "In computer tab, what's the auto button? Seems to not do anything. Also why I can't take control of the pc from that screen? Also the machine stats put them in another tab inside that page and when I click it, it shows all the data for this machine and then a toggle to see the server old omarchy machine stats. Make sure there are no bugs."

## What changed

- **Desktop: Take control / Hand back on the phone (`a8313c636e`).** The Desktop view was watch-only on the phone. The desktop bar under the stage now has Take control (Hand back while in control), and full screen has the same pair. In control:
  - a tap clicks, a double tap snaps onto the first point, a long press right-clicks, hold then move drags, and a move with two fingers scrolls;
  - a dock sends text from the phone keyboard, Esc, Tab, Enter, the arrows, sticky Ctrl/Alt/Shift/Super for the next key or tap, and a More sheet (Copy, Paste, Undo, Select all, Alt+Tab, Home/End, Page up/down, Delete, Backspace);
  - the lock key types a password with typing hidden, and the window is FLAG_SECURE while it is open.

  Closing the socket hands control back: leaving the tab, the Stats page, the app going to the background, or picture-in-picture. Taking the PC from a bot stops that bot after a confirm. The surface that opens (stage or full screen) asks for control again.

- **Follow bot (was Auto).** The switch now says what it does: "Follow bot", with a one-line hint underneath ("Pinned to the desktop. Turn on to follow the bot.", "No bot is working. Switches when one starts.", "Following Neon on the browser.", "Stays here while you're in control."). It follows only a bot that is using the browser or the desktop now, not the newest event ever seen. The 3 s grace after the tap is gone. The dot shows whether it is following.
- **Live | Stats.** The Computer tab has a Live | Stats tab pair under its title, and the old machine card left the Live page. Stats has a This laptop / App server toggle with one shared layout:
  - meters (CPU, memory, disk) and a CPU history strip;
  - per-thread bars, memory and swap, disk, network, battery, graphics;
  - top processes, hbots, and system (model, OS, kernel, uptime, load, cores, temperature).

  The laptop page reads the live performance stream. The stream is open only while that page is on screen, and it updates every 2 s. The App server page reads the 10 s summary. A summary older than 45 s shows "Waiting for a reading".

- **Server, Linux desktop (`9384ae085d`).** Owner input:
  - Omarchy's screensaver refused the owner's remote input like a bot's, so Take control never reached a PC that was idle. The owner's first input now closes the screensaver with one Esc and says so ("tap or type again"). A bot is still refused and never closes it.
  - The owner's remote input also skips the bot take-back refusal.
  - The "someone at the PC stopped it" notice names the PC's own stop key (Super+Shift+F12 on Linux) instead of Esc.
- **Server, Stats figures (`88187d64a1`).** More figures:
  - The App server's ssh stats script (now tagged `hbs2`) also reads swap, uptime, load averages, the core count and the CPU package temperature, all read-only from `/proc` and `/sys`.
  - The summary route adds this laptop's swap, uptime, load and core count.

  Both are optional keys, so a 1.67.68 phone ignores them.

- **Kotlin.** `HbotsLiveView.kt` forwards the desktop `FocusChanged.password` flag (one line), so a desktop field that reports a password turns on password mode.
- **Kotlin, `hbots-secure` (`d4807b44cf`).** Found while building this release, and present in 1.67.68 as well: React Native copies the activity's FLAG_SECURE into a Modal's window only when the Modal opens. Full screen is a Modal, so password mode turned on inside full screen left that window open to screenshots and screen recording. The module now listens for extra windows through `ReactContext.addExtraWindowEventListener`. When the shield changes it is applied to every open Modal window, and each new one opens with it. `ExtraWindows.kt` is the pure part, with 4 unit tests, and `build.gradle` adds `react-android` to compile against `ReactContext`.
- **Review fixes (`d3a81aeb59`, `2ed2f62a5b`).** From an independent read-only review of the branch:
  - The lock key's password mode now holds until the lock is turned off. Before, a later "text" focus report from the PC (it often cannot tell a password box from a text box) brought back the plain field and showed what was typed.
  - Losing control unmounts the hidden field without a blur, so password mode outlived it and the next Take control opened with the lock on. It now ends with control.
  - Android can report one Enter on the phone keyboard as both a key press and a submit. A pair from different sources within 150 ms now sends one Enter (`createSoftEnterFilter`).
  - Server: a Cancel during "Taking control…" followed by Take control again left the phone waiting, because the second request was dropped while the stale take was still on its way. The socket handler now remembers it and starts a new take once the stale one settles. A stale take's late refusal is not sent, since the Cancel already said Control off.
- **Server, Desktop bar title (`a71734a6a3`).** Found on the emulator: the phone's desktop bar always said "Desktop" instead of the focused window ("QA notepad"). `PersonalDesktop` called the Linux driver's `currentWindow` unbound, and the probe is a class method that needs its `this`, so every read threw and the title stayed empty. It is now called on the driver, with a test that uses a class-based driver.
- **Desktop dock above the phone keyboard (`3d3d88bc1c`).** Found on the emulator: Android draws the app, and full screen's Modal, edge to edge, so the phone keyboard covered the bottom of the screen instead of shrinking it. It covered the dock with it (Esc, Tab, Enter, the modifiers, Hide keyboard): a tap meant for Enter landed on the keyboard's own bar. While the keyboard is up in control, the dock now sits above the stage, inline and in full screen. Otherwise it stays below. The stage keeps its place, so the live view and the hidden field are not remounted.
- **Full screen: Back and the phone keyboard (`3303669bee`).** Found on the emulator. Full screen is a Modal, and Android hands its Back to the Modal as well as to the phone keyboard. One Back hid the keyboard and closed full screen with it, and control carried on inline. Full screen's Back now asks the live view first. A Back while the keyboard is up, or within 600 ms of it going down (the two arrive in either order), only hides the keyboard (`fullScreenBackHidesKeyboard`). This applies to browser full screen too, which had the same behaviour in 1.67.68. While the keyboard is up in full screen, the picture sits at the top under the dock instead of being centred with its lower half under the keyboard. On a 360x785 phone the whole 16:10 desktop now shows above the keyboard.
- **QA check (`e2f8e3e742`).** Flow 8 of `verify-hbots-android` (open-and-back) waited for the old machine card on the Computer tab. It now knows the tab by Live | Stats, and the feature note says the same. No app code changed.
- **Version:** `scripts/personal/app-version.txt` and `apps/hbots-mobile/package.json` are bumped to `1.67.69` (`8daeebd64a`).

## Release notes for the phone

The Computer tab's Desktop view now has Take control: tap, drag, scroll and type on the PC from the phone, with a hidden password mode, and Hand back when you are done. Auto is now "Follow bot" and says what it is following. Machine stats moved to their own Stats tab, with every figure for this laptop and a toggle for the app server.

## Verification

- **Before the release build:**
  - server desktop tests: 241 passed (`apps/server/src/personal/desktop`);
  - server typecheck: 5/5 tsconfigs, plus lint;
  - `hbots-mobile`: lint, `tsc`, and 1,971 tests in 192 files;
  - `hbots-secure` Kotlin unit tests (`:hbots-secure:testDebugUnitTest`, with the 4 `ExtraWindows` tests): passed on the Android lane;
  - `vp fmt`, `vp lint` and `vp run knip:check` on every commit.
- **Stage:** release `e2f8e3e7421b` staged (`externals=copied`, not activated). Log `dev-team/qa/hbots-16769/stage.log`.
- **Gates:** full (untiered) `gates-linux.scoped.json` on `e2f8e3e7421b`. Preflight passed, 6 gates ran (server-tests, e2e and the Kotlin gate selected by scope) and 4 were skipped by scope, all PASS. 2,742 s wall, most of it the Kotlin gate and the arm64 build waiting for the Android lane while other bots' jobs held it. Section below. Log `dev-team/qa/hbots-16769/gates.log`.
- **Release APK (arm64):** built inside the gates: `hbots-1.67.69-arm64-release.apk`, versionCode 1067069, 50,122,063 bytes, sha256 `6fa50ebde31d280534de4fb53fe7a2ee4c0ee815ee0374b019296c448c1786d9`.
- **Emulator, Computer tab.** 18 of 18 checks passed on `3303669bee33` with its x86_64 build. Its app and server code are the same as `e2f8e3e7421b`, which changes only the flow 8 check. The setup was dark mode, 360x785 dp, against a nested Hyprland QA desktop, never the live one. Evidence `dev-team/qa/hbots-16769/computer-qa/cq-20261129T025929Z/cq/` (`results.tsv`, `shots/`). The checks:
  - Live | Stats shows.
  - Follow bot toggles, with its hints.
  - The Desktop bar names the focused window ("QA notepad").
  - Take control: the server logs "started"; a tap at 25%/30% lands at 317,237 of 1280x800; a drag works.
  - Typing at a person's pace works, with the dock's sticky Ctrl+U and its Enter. Every dock key sits above the keyboard.
  - Password mode: FLAG_SECURE is on while locked and off after, and the text reaches the PC. In full screen, both app windows (the activity and the Modal) carry FLAG_SECURE.
  - Closing the socket (the Stats tab while in control) ends control on the server and ends password mode with it, so the next take starts plain.
  - Full screen: a view-only tap sends nothing, a tap in control moves the cursor, and Hand back works. One Back with the keyboard up keeps full screen open.
  - Stats: the laptop page is live with every section and the 2 s footnote. The App server page is Live with CPU, Memory, Disk and System. The toggle returns to the laptop.
  - No overflow on 14 screens, and no FATAL or ReactNativeJS line in logcat.
- **Emulator, 14 flows:** all 14 passed against staged `e2f8e3e7421b` with the x86_64 build of that commit, in 266 s. Evidence `dev-team/qa/hbots-16769/emulator/hbots-16769-release-qa-3-20261129T031458Z`. The run before, on `3303669bee33`, failed two flows:
  - Flow 8: its check still looked for the old machine card on the Live page (fixed in `e2f8e3e742`).
  - Flow 13, once: the Email row tap did not open the page. It passed on the re-run, and in all 22 earlier recorded runs.
- **Not seen on a device:** Follow bot switching between the browser and the desktop as a bot starts and stops is covered by unit tests only, because no bot drives the QA desktop. Harout checks the arm64 phone build on the real desktop after the update.

## Known and accepted

- **Fast typing garbles:** a burst of keys sent faster than a person types (adb, a hardware keyboard) can garble the text. This is the hidden field's `value=""` race, present in 1.67.68 and in browser mode too. Typing at a person's pace is correct.
- **Browser address bar:** in browser full screen, a Back while typing in the address bar still closes full screen. The fix covers the hidden typing field the live view owns.
- **Remote owner input:** the browser, Bots-app and password-manager guards still refuse the owner's remote input, as before.
- **Lock oracle:** Omarchy 4.5's lock-state script exits 0 with no output, which does not match the lock oracle's contract. Not changed here.
- **QA memory figure:** under `heavy-job` the laptop's memory figure is the job's cgroup limit. This affects QA only; the live service has no cap.

## Migration

None (165 -> 165). The runner skips the backup.

## Rollback

Binary rollback to 1.67.68 (`83983927f318`). No schema change. The new summary keys are optional, and 1.67.68 never sends desktop control frames, so the server half needs no rollback of its own.

## Gate evidence

<!-- gate-evidence:begin sha=e2f8e3e7421b973b06f1db93fdda284098edb8b3 release=e2f8e3e7421b json-sha256=ddd98e6c7a3c6d4a68efb1fedef4268503852738d095438c5201efdd379a82ea result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/personal/desktop/PersonalDesktop.remote.test.ts, apps/server/src/personal/desktop/PersonalDesktop.test.ts, apps/server/src/personal/desktop/PersonalDesktop.ts, apps/server/src/personal/desktop/linux/driver.test.ts, ...; selected 280 test files
- server-tsc: PASS, exit 0
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- e2e: PASS, selected: e2e inputs changed: apps/server/src/personal/desktop/PersonalDesktop.remote.test.ts, apps/server/src/personal/desktop/PersonalDesktop.test.ts, apps/server/src/personal/desktop/PersonalDesktop.ts, apps/server/src/personal/desktop/linux/driver.test.ts, ...; selected 12 journeys
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: PASS, selected: hbots-mobile-kotlin inputs changed: apps/hbots-mobile/modules/hbots-liveview/android/src/main/java/expo/modules/hbotsliveview/HbotsLiveView.kt, apps/hbots-mobile/modules/hbots-secure/android/build.gradle, apps/hbots-mobile/modules/hbots-secure/android/src/main/java/expo/modules/hbotssecure/ExtraWindows.kt, apps/hbots-mobile/modules/hbots-secure/android/src/main/java/expo/modules/hbotssecure/HbotsSecureModule.kt, ...; selected 2 Gradle tasks
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 2742 s wall, 3141 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 8131 MB, swap growth 557 MB, peak load 26.8
  preflight            guards   start    0 s     10 s   1 job  PASS  |#
  server-tests         selected start   11 s    682 s  12 jobs PASS  |###############
  server-tsc           whole    start    0 s     41 s   1 job  PASS  |#
  web-tests            skip     start    0 s      0 s   0 jobs SKIP  |
  web-tsc              skip     start    0 s      0 s   0 jobs SKIP  |
  e2e                  selected start   11 s    334 s   1 job  PASS  |#######
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start  693 s    116 s   1 job  PASS  |               ###
  hbots-mobile-kotlin  selected start  519 s   1934 s   1 job  PASS  |           ##########################################
  parity               whole    start  344 s     24 s   1 job  PASS  |        #
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  809 s   1933 s   1 job  PASS  |                  ##########################################
```

<!-- gate-timing:end -->
