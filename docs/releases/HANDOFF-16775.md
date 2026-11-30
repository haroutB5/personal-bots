# 1.67.75: a chat opens, goes back and scrolls without the stalls

Branch `opuser/hbots-16775` from trunk `ab128ec24b` (1.67.74 live, release `77e83700f6fa`), built in worktree `_wt/hbots-slot-1`. Release `10f074e426ff` (first staged as `06184f2feaf9`; the review's P1 was fixed on top). **No migration** (165/165). Only the phone app and QA tooling changed (the fake CLI and the perf scripts); the server code is unchanged. The gate planner calls it a full release because the phone app changed, so the signed arm64 APK is built.

Built by Opuser for Opusito on Harout's request, with a screen recording of a busy chat: "Optimize this so it doesn't lag at all. Make it 100x better."

## What the recording showed, measured

A new chat-perf probe (`VERIFY_PROBE=chat-perf`, `perfprobe.py`) recreates the recording on the emulator: 24 long markdown reports, a live 150 s streamed turn with wrapping tool steps, then 5 cycles of open, fling-scroll and Back. On 1.67.74 (medians of 5):

- **Open:** 660 ms from the tap until the slide started. About 320 ms was JS rendering the 24 newest rows, and about 270 ms was the UI thread mounting them.
- **Back:** 167 ms before the slide started, because React Native hands Back to JS, and JS was busy with the stream.
- **Jumps:** the header status wrapped to two lines on long tool steps (96 → 126 px), which pushed the whole transcript 30 px down and back. The live work row was 22 px while working and 24 px when settled, so the chat shifted when a turn ended.

## What changed (one change per commit)

| Commit       | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Measured (emulator, live turn)                                                     |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `f0a69513ee` | Probe and the open stage marks (`screen-ms`, `list-start-ms`, `commit-ms` on the chat-open line). Measurement only.                                                                                                                                                                                                                                                                                                                                                                | Baseline above                                                                     |
| `cdef537961` | The header status is one line with a tail ellipsis (`ChatStatusText`).                                                                                                                                                                                                                                                                                                                                                                                                             | Status 96/126 → 96 px; moves 30 → 0 px                                             |
| `bd71b91802` | The live work row has one height, 24, working or settled (`WORK_ROW_MIN_HEIGHT`).                                                                                                                                                                                                                                                                                                                                                                                                  | Test: 22 vs 24 on 1.67.74, 24/24 now                                               |
| `b3b222c892` | A chat opens with only the rows that cover the screen (a low height guess plus one, at most 24) and keeps FlatList's window at one screen until the slide ends. Kill switch `android-chat-open-window`.                                                                                                                                                                                                                                                                            | Tap → slide start 660 → 189 ms; list render ~320 → ~35 ms                          |
| `8fcfec1806` | Back pops the chat on the UI thread. HbotsWindow keeps an `OnBackPressedCallback` ahead of React Native's and dismisses the top react-native-screens fragment the way the native header back button does. React Navigation follows on `onDismissed`. The lock screen and the call screen block it. Kill switch `android-native-back`.                                                                                                                                              | Back → slide start 167 → 40 ms                                                     |
| `74df6a116f` | The probe also reports `app` = DrawStart − HandleInputStart, and `VERIFY_PERF_TRACE=1` records an atrace per scroll.                                                                                                                                                                                                                                                                                                                                                               | See "What the emulator cannot show"                                                |
| `1b03992f71` | Version 1.67.75.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |                                                                                    |
| `f6c4046178` | Review P2: the open-row height guess counts source lines. A code fence or table line counts as one line, link targets are not counted, and prose wraps at 60 characters.                                                                                                                                                                                                                                                                                                           | 2 tests fail on the old rule                                                       |
| `9490e8921a` | Review P2s on native Back: forwards through the current activity after a recreate, removes the callback on a JS reload, and makes the chat root `collapsable={false}`.                                                                                                                                                                                                                                                                                                             | tsc and tests                                                                      |
| `3ce09a2885` | After the slide, the kept rows grow back to 24, one every 48 ms. This stops a scroll back to the newest rows from mounting 16 rows in one frame.                                                                                                                                                                                                                                                                                                                                   | Scroll app max 225–252 → ≤ 28 ms (except one frame, below)                         |
| `06184f2fea` | `chatperf-check.mjs` and `chatperf-budget.json`: 9 budgets that only go down. README section "Android chat perf (1.67.75)".                                                                                                                                                                                                                                                                                                                                                        | rc4 3/3 pass; 1.67.74 fails 7 and 2                                                |
| `c12152521e` | Review P1: a chat tapped during the Back slide opens. The native pop leaves a pending pop (`takeNativePop`) and sends `onNativeBack`; JS takes the leaving chat's route off the stack at once (on that event, before React Navigation's Back handler, and before `openChat`, the camera recovery's open and a link's reset), and the late `onDismissed` finds nothing. Also P2s: the Back callback follows a recreated activity, and a Back handed to JS leaves native Back armed. | `nativeBackNav.test.ts` (real StackRouter): 2 of 7 fail without it; emulator below |
| `6884445b46` | Review P2: vitest pins `NODE_ENV=test`, so the reconciler tests (the 24 px work-row proof among them) pass when run from a shell with `NODE_ENV=production`. The gate always ran them (`NODE_ENV=test vp test run`).                                                                                                                                                                                                                                                               | 25/25 with `NODE_ENV=production`, were "act is not a function"                     |
| `10f074e426` | Flow 8 step: Back out of Researcher, then tap Planner's row within 100 ms of the app getting Back.                                                                                                                                                                                                                                                                                                                                                                                 | 06184f2feaf9: tap 45/48 ms, Planner never opens; now 23–72 ms, opens               |

## Before and after

Pooled runs on the same emulator (FindX9Pro-QA, 1080x2355 at 480 dpi, dark, animations on, swiftshader at 60 fps, so the budget is 16.7 ms and 2x is 33.3 ms), during the live turn. 1.67.74 is 10 cycles (ab-base1/2); 1.67.75 is 15 cycles (rc4-1/2/3).

| Interaction | Measure                                     | 1.67.74       | 1.67.75                                       |
| ----------- | ------------------------------------------- | ------------- | --------------------------------------------- |
| Open        | tap → slide start, median / worst           | 604 / 891 ms  | 175 / 245 ms                                  |
| Open        | tap → first frame, median                   | 642 ms        | 212 ms                                        |
| Open        | tap → content, median                       | 791.5 ms      | 213 ms                                        |
| Open        | app per frame, p99 / max                    | 9.1 / 26.7 ms | 33.7 / 46.7 ms (growth steps after the slide) |
| Back        | key → slide start, median / worst           | 133 / 883 ms  | 21 / 89 ms                                    |
| Back        | key → first frame, median                   | 166 ms        | 63.4 ms                                       |
| Back        | path                                        | JS            | native 15/15                                  |
| Scroll      | app per frame, p99 / max                    | 8.5 / 21.9 ms | 12.7 / 215 ms (one frame, below)              |
| Layout      | content move on a status or work-row change | 30 px         | 0 px                                          |

## What the emulator cannot show

- **The `ui` frame time** (SyncQueued − IntendedVsync) has spikes of 200–330 ms on both 1.67.74 and 1.67.75. atrace shows the main thread in `postAndWait` while the RenderThread sits in `eglSwapBuffers`. That is swiftshader, the emulator's software GPU, not app work. It is reported and not budgeted. Its janky % is about the same on both builds (scroll 7.9 → 6.4 %).
- **"No frame over 2x budget" is not met on the emulator.**
  - On open, the growth steps after the slide land at 30–47 ms of app work while the 150 s stream also mounts.
  - One scroll frame reached 215 ms of app work. It was cycle 1 of rc4-2, the first scroll of the session, before the kept rows had grown back. The other 14 cycles stayed at 28 ms or less.
  - A real phone at 120 Hz with a hardware GPU is needed to judge frames. None of these numbers are field numbers.

## On the release APK, and under machine load

Three probes of the release x86 APK (`release-06184f`, `-3`, plus `-2`, which failed on a send flake, "the bot never received 'PERFDOC23'") ran while another task's Gradle and ConnectIQ builds held two heavy-job slots (load 13–30 on 12 cores). The rc4 runs had load 10–14. So 1.67.74 and the release were then probed back to back under the same load (`ld-*`):

| Run                | open tap → slide (ms) | open tap → content (ms) | back → slide (ms) | open frames > 2x (app) | scroll frames > 2x (app) | scroll app p99 (ms) | status move (px) |
| ------------------ | --------------------- | ----------------------- | ----------------- | ---------------------- | ------------------------ | ------------------- | ---------------- |
| ld-base1 (1.67.74) | 768                   | 1049                    | 218               | 3                      | 1                        | 11.9                | 30               |
| ld-base2 (1.67.74) | 1171                  | 1462                    | 380               | 2                      | 5                        | 27.9                | 30               |
| ld-rel1            | 329                   | 484                     | 98                | 13                     | 42                       | 130.9               | 0                |
| ld-rel2            | 198                   | 258                     | 18                | 21                     | 5                        | 22.5                | 0                |
| release-06184f     | 206                   | 272                     | 67                | 23                     | 9                        | 33.0                | 0                |
| release-06184f-3   | 232                   | 320                     | 106               | 23                     | 22                       | 50.5                | 0                |

- **Open, Back and the jumps** stay far ahead under load. Every Back took the native path, 5/5 in every run.
- **Frames over 2x go up under load.** 1.67.74 mounts its 24 rows in one freeze before the slide. That freeze shows in "tap → slide", not as frames. 1.67.75 does the same mounting after the slide, as the window grows from 1 to 9 screens and the kept rows grow back to 24, so under load it shows as 13–23 frames over 2x per 5 opens.
- **Under load, that work spills into the scroll.** It is still running at the end of the probe's 2.2 s open window (heavy frames at index 82–97 of about 100), and the probe scrolls straight after. On a quiet machine (rc4) it ends by about frame 76, and the scroll stays clean (0–2 frames over 2x per scroll).
- **The FlatList settings after the slide are 1.67.74's** (24 kept, batches of 16, 9 screens), so this is the same work moved later, not new work.
- **The budget gates a quiet machine.** The release runs under load fail `open.appP99` (57.4 and 63.3 against 52.3) and `scroll.appP99` (33 and 50.5 against 24.9). 1.67.74 under the same load fails `open.toNativeMsMedian`, `open.tapToContentMsMedian`, `back.*` and `layout.*`. Run `chatperf-check` only when no other heavy-job lane is busy (load under about 14 on this machine), and compare against back-to-back 1.67.74 runs when in doubt.
- **Next offender.** The post-slide mount itself. Options: smaller refill batches until the kept rows are grown, or growing only while the list is idle. Each costs blank rows during a fast fling, or a later full chat, so it needs Harout's ruling on the look first.

## Known and left for later

- **A tap in the pop's own frame** (about 20 ms after the app gets Back) is dropped before JS on both 06184f2feaf9 and this build, on the emulator. A tap from about 23 ms on opens the chat. Flow 8 retries its step once for this.
- **A second Back during the slide** acts on the screen beneath. On the Chats tab with nothing to go back to, that is Android's own Back (the app goes to the background), as on 1.67.74 when JS was busy.
- **At cold start the kill-switch list is not known** until the first compat check answers, so `android-native-back` is on until then. (Review P2, left as is.)
- **Native Back on Android 13 and up only.** Older Android keeps the JS Back. (Review P2.)
- **The native pop skips `beforeRemove`.** A future `usePreventRemove` on the chat must also block the native path (`useNativeBackBlocker`). This is noted in `useNativeBack.ts`.
- **The reveal-card fallback and the blocker mount race.** Both are Review P2s, judged harmless now, and noted in code.
- **`hbots-mobile-kotlin` was skipped by the gate planner** because hbots-window has no Kotlin unit tests. The arm64 and x86 builds compile it, and the 14 flows and every perf run exercise it (flow 8 uses the system Back key).

## Release notes for the phone

Chats open about three times sooner: the newest messages show first and the rest fill in after the slide. Swiping back moves the chat on the very first frame instead of after a pause. While a bot works, the header status stays on one line and the work row keeps its height, so the chat no longer jumps.

## Verification

- **Full gates:** PASS (666 s, with the background arm64 build), release `10f074e426ff`. (06184f2feaf9: PASS, 683 s.)
- **arm64:** `qa/hbots-16775/hbots-1.67.75-arm64-release.apk` and `apk.sha256`.
- **x86 QA APK:** `qa/hbots-16775/apk/hbots-release-qa-10f074e426ff-x86_64-qa.apk`.
- **14 emulator flows:** 14 PASS, 0 FAIL against the staged release (`qa/hbots-16775/emulator/hbots-16775-release-qa-10f074e426ff-*`). Flow 8's Back-then-tap: Planner tapped 32 ms after the app got Back (native), opened.
- **P1 on the emulator, flow 8 only:** 06184f2feaf9's APK, taps 45 and 48 ms after Back: Planner never opens (`qa/hbots-16775/f8d-ab.log`, `f8e-ab.log`). The fix APK: 72 and 23 ms, opens (`f8d-ab.log`, `f8f-new.out`).
- **Batched replies:** PASS, all 7 scenarios (tool, no_tool, approval, bookkeeping, bookkeeping_oc, setting_on, interrupt) on the release APK (`qa/hbots-16775/batched3/batched-20261130T192132Z`). The harness copy in `qa/hbots-16775/batched-harness` anchors its fake-CLI patch on the LONGREPLY pacer, because the new PERFLIVE pacer made the old anchor match twice.
- **Perf:** `qa/hbots-16775/perf/` (rc4-_, ab-base_, base16774*, release-06184f*, ld-_, traces in rc2-trace-_ and base-trace2-*). `chatperf-check.mjs` passes on rc4-1/2/3 and fails on 1.67.74. On the release APK under load it fails 2 app-frame budgets (see above). Release `10f074e426ff`, quiet probe (`release-10f074-20261130T192412Z`, check log `release-10f074-check.log`): all 9 budgets pass; open tap → slide 165 ms, tap → content 288 ms, app p99 31.5 ms (3 frames over 2x); Back native 5/5, 17 ms to the slide, 49.5 ms to the first frame; scroll app p99 8.5 ms, max 28.3 ms, 0 frames over 2x; layout 0 px.

## Gate evidence

<!-- gate-evidence:begin sha=10f074e426ff5d2654cc89b48ee908d3a09ba564 release=10f074e426ff json-sha256=bc58f2ab50fd5b6842ece199939a3d4fc6acfd2d3944683ba620a70b6297cde9 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: scripts/personal/testing/fake-claude/cli.js; selected 253 test files
- server-tsc: SKIPPED, skip: no changed path is an input of server-tsc: apps/server, packages (not packages/personal-client/, packages/client-runtime/)
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- e2e: PASS, selected: e2e inputs changed: scripts/personal/testing/fake-claude/cli.js; selected 12 journeys
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: hbots-mobile-kotlin inputs changed (apps/hbots-mobile/modules/hbots-window/android/build.gradle, apps/hbots-mobile/modules/hbots-window/android/src/main/java/expo/modules/hbotswindow/HbotsWindowModule.kt) but hbots-window has no unit tests and no tested dependent
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 660 s wall, 921 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 4624 MB, swap growth 343 MB, peak load 14
  preflight            guards   start    0 s      6 s   1 job  PASS  |#
  server-tests         selected start    6 s    524 s  12 jobs PASS  | ################################################
  server-tsc           skip     start    0 s      0 s   0 jobs SKIP  |
  web-tests            skip     start    0 s      0 s   0 jobs SKIP  |
  web-tsc              skip     start    0 s      0 s   0 jobs SKIP  |
  e2e                  selected start    6 s    290 s   1 job  PASS  | ##########################
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start  382 s     92 s   1 job  PASS  |                                   ########
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start    0 s     11 s   1 job  PASS  |#
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  474 s    187 s   1 job  PASS  |                                           #################
```

<!-- gate-timing:end -->
