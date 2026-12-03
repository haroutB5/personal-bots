# 1.67.83: less Android battery in the background (the laptop socket closes a minute after hbots leaves the screen), fewer laptop-check wakeups

Branch `opuser/hbots-16783` from main `99030b41d1` (1.67.82, release `df88723530ae`). Commits:

| Commit       | What                                                                      |
| ------------ | ------------------------------------------------------------------------- |
| `a476eb5015` | `android-laptop-watch-proof`: a connected app stands in for alarm checks  |
| `bcb9376eb0` | `android-background-suspend`: socket closes 60 s after leaving the screen |
| `d9d61b502a` | the burst of held-back frames on return does not close the socket         |
| `fe8094c23d` | review round 1: send hold, stale arming, call end                         |
| `c032a115e0` | review round 1: only a frame proves the laptop reachable                  |
| `241a277e4f` | review round 1: the bots-working notice stays, marked not live            |
| `182e4c6ecf` | version bump (both files)                                                 |
| `7ee2bf4365` | review round 2: the not-live notice goes when the run ends or hbots opens |
| `81f00feab7` | review round 2: a frame never ends a laptop outage on record              |
| `70e9ace1c5` | review round 3: a run ending right after a return still clears            |
| `52ee6c865d` | battery probe background window and resume check; perf README             |

- Built in worktree `_wt/hbots-16783`.
- Release `52ee6c865df8`, rollback `df88723530ae`.
- **No schema migration** (165 → 165).
- Phone release: every change is in the APK (JS and the `hbots-notify` Kotlin module). The server is unchanged apart from the version.

Built and reviewed by Opuser for Opusito (task bcee176a).

## Why hbots used battery behind other apps

Field data from Harout's Find X9 Pro on 1.67.82 (`dumpsys batterystats`): 37.1 mAh of hbots CPU in an hour on screen, 14.2 mAh of it `cpu:cached` (hbots behind another app), plus 2.52 mAh cached with the screen off; and 47 `LAPTOP_WATCH` wakeup alarms in about 17 h.

1. **Cached CPU.** The WebSocket to the laptop stayed open while hbots was in the background, and while a bot worked the server kept streaming its deltas and events into it. The JS thread decoded and applied every frame (store updates, off-screen renders). ColorOS neither freezes nor firewalls a cached app the way stock Android does, so that work ran for the whole turn. Reproduced on the emulator once the app is kept unfrozen and on the battery-saver allowlist, as there: 1.67.82 spends 185 ms of CPU per second in the background while a bot streams, 98% of it on the JS thread (`mqt_v_js` 182 ms/s). RN 0.86 pauses JS timers in the background, so nothing timer-based could have stopped it.
2. **LaptopWatch wakeups.** `LaptopWatch` set an `ELAPSED_REALTIME_WAKEUP` alarm every 5 minutes, always, to ask the laptop what the open socket already showed.

## What changed

### `android-background-suspend` (`personal/backgroundSuspend.ts`, `backgroundSocket.ts`, `backgroundHolds.ts`)

- A socket still open 60 s after hbots leaves the screen closes and stays closed until hbots is back; then it reopens at once (no backoff). A switch back inside the 60 s changes nothing.
- Runs on the socket's own inbound frames, since JS timers are paused in the background: a frame past the 60 s arms the close, and a frame at least 1 s later (and within 10 s) does it. Coming back, Android delivers held-back frames before the app hears it is on screen; without the confirm step one of them closed the socket as the app reopened it (resume 4.6 s in one emulator rep, fixed in `d9d61b502a`).
- Holds that keep it open: a voice call and 15 s after it ends (`callIsOver`), any send from the chat box or a wrap-up while it runs (`withSendHold`: uploads ask the socket for their addresses and the ack comes over it), and an outbox message waiting or sending.
- While closed the app reads "connecting", never offline, and the network client is not reset.
- The "bots working" notice: without the socket the JS feed stops, so on suspend native re-posts the newest list marked "Open hbots for live progress" with a 10-minute timeout. A reply, task or failure push drops its bot (the last one clears it); opening hbots replaces it with the live one, also after the process was killed.
- Kill switch: `PB_PERF_OFF=android-background-suspend` (documented in `scripts/personal/perf/README.md`). Off, the socket and the notice behave as in 1.67.82.

### `android-laptop-watch-proof` (`notifications/laptopProof.ts`, `LaptopWatch.kt`, `LaptopWatchModel.kt`)

- An inbound frame proves the laptop reachable: the app reports at most one a minute and native moves the pending alarm check to 5 minutes after it (a move needs at least 50 s), so an app that stays connected needs no alarm check (simulated hour: 0 checks against 12).
- A hung laptop sends no frames, so the alarm chain finds the outage alone and the 10-minute alert keeps its 10 to 17 minute timing (`LaptopWatchProofTest`, the laptop dying at every second of a 5-minute cycle).
- A frame never changes the watch state: with a failure streak or an alert on record it only brings a real check to within a minute, and only that check ends the streak or takes the alert down.
- Kill switch: `PB_PERF_OFF=android-laptop-watch-proof`.

### Battery probe (`batteryprobe.py`)

- New `bgstream` window: a PERFLIVE turn streams while hbots is in the background (HOME in the open chat), measured 75 s after, past the grace.
- Resume check after it: launcher intent to the first change of the streamed reply on screen, and whether an offline banner showed.
- `VERIFY_BATTERY_BG_UNFREEZE=1` (default) runs the app in the background as ColorOS does: `am unfreeze --sticky` and `cmd deviceidle whitelist`. Each window records `frozen` and `netBlocked`.
- `VERIFY_BATTERY_FOREGROUND=0` runs only the background window and the resume check.

## Measurements

Emulator FindX9Pro-QA (x86_64, software GPU), 3 reps of 40 s per window, ms of app CPU per second (median):

| Window                                 | 1.67.82 (`base7`) | 1.67.83 (`fix6`) | Notes                                        |
| -------------------------------------- | ----------------- | ---------------- | -------------------------------------------- |
| bgstream, field-like                   | 185.2             | 0.0              | reps 288.9 / 169.9 / 185.2 against 0 / 0 / 0 |
| resume after 75 s away                 | 1263 ms           | 2019 ms          | one reconnect; 0 offline banners in both     |
| idle                                   | 25.9              | 26.8             | noise                                        |
| stream (on screen)                     | 228.9             | 229.3            | unchanged                                    |
| live view                              | 306.8             | 302.9            | unchanged                                    |
| bgstream, stock emulator (`fixstock6`) | 2.2–2.7 (`base2`) | 2.2              | the stock freezer cuts both builds off       |

- `fix6` and `fixstock6` ran the d9d61b502a build. The later review fixes touch the holds, the working notice and the laptop proof, not the close or the reconnect.
- A switch back inside 60 s keeps the socket and runs 1.67.82's code. It was not measured: trycloudflare refused the probe's tunnels (429).

## Reviews

Four Opus review rounds. The reports are in `qa/hbots-16783/review/`.

**Round 1, up to `d9d61b502a`: P1 1, P2 3, P3 4.** All fixed in `fe8094c23d`, `c032a115e0` and `241a277e4f`.

1. P1: a send from the chat box was not covered by the hold. Fixed with `withSendHold`.
2. P2: a stale "connected" state could clear a real laptop-offline alert. Now only an inbound frame is proof.
3. P2: an old arming could close the socket on the burst of frames as the app returns. Fixed with `ARM_EXPIRES_MS`.
4. P2: the "Bots working" notice dropped out mid-run. It is now the not-live notice.

**Round 2, up to `241a277e4f`: P1 0, P2 1, P3 7.** The P2 was that the not-live notice could stay up to 10 minutes after the run ended, even with hbots reopened. Fixed in `7ee2bf4365`: a reply, task or failure push drops the bot, and opening hbots clears the notice. Its P3 B, held-back frames wiping a failed check, was fixed in `81f00feab7`.

**Round 3, `7ee2bf4365` and `81f00feab7`: P1 0, P2 0, P3 8.**

- N3 was fixed in `70e9ace1c5`. Opening hbots made the app forget a notice was up, so a run ending right after that did not clear it.
- R11 (a VERIFY record) is answered by `qa/hbots-16783/VERIFY.md`.
- The other six P3s are accepted and listed below.

**Round 4, `70e9ace1c5`: P1 0, P2 0, P3 0.** Ready to ship.

## Known risks and left for later

- **A return after more than 60 s costs one reconnect.** Resume took 2.0 s against 1.3 s on the emulator. The app reads "connecting" in the meantime, never offline. A switch back inside 60 s is unchanged.
- **The not-live notice can be wrong for up to 10 minutes.**
  - N1: a done push drops the whole bot, not one chat. A bot working in two chats, or a stuck alert, can vanish from the notice early.
  - N2: some run endings send no push: the web acknowledged the reply, the notify prefs are off, muted or quiet hours, group members, or child tasks. The notice then stays until it times out.
  - Dropping one bot gives the rest a new 10 minutes.
  - In 1.67.82 the live notice was accurate, but it dropped out mid-run in the background.
- **Accepted P3s:**
  - R1 #6: a queued follow-up keeps the socket open for the whole bot run. This costs battery only.
  - R1 #7: every return after 60 s counts as a reconnect for the update check. That check is rate-limited to once a minute and is only an HTTP call.
  - R2 D: a long held-back burst can cost one extra reconnect.
  - R2 E: an FCM token refresh while suspended registers on the next open.
- **Lab numbers only.** They come from the x86_64 emulator, made to behave like ColorOS with unfreeze and the allowlist. There are no field numbers yet. The 47 LaptopWatch wakeups are not measured on a device; the simulated hour shows 0 checks against 12.
- **Probe builds.** `fix6` and `fixstock6` ran the `d9d61b502a` build. The quick-switch probe (`quickbase`, `quickhead`) and a final probe on the head could not run, because trycloudflare refused tunnels (429).
- **Not run on a device:** the notice's attach and push-clearing paths. They are covered by unit tests only.
- **Build machine.** The worktree's oxfmt native binding had one flipped bit (byte 395740, `0x08` to `0x00`) and segfaulted. It was replaced from the main checkout. This may point to a memory fault, so a memtest is worth running.
- **Kill switches.** `PB_PERF_OFF=android-background-suspend` and `PB_PERF_OFF=android-laptop-watch-proof` each bring back 1.67.82's behaviour.

## Verification

Full record: `qa/hbots-16783/VERIFY.md`.

- **Unit tests:**
  - mobile: 2321/2321 in 216 files at `70e9ace1c5`, including `src/working` (41/41);
  - hbots-notify Kotlin: 174 PASS, including `WorkingGateTest` and `LaptopWatchProofTest`;
  - parity: PASS.
- **Battery probe:** `qa/hbots-16783/battery/`. The kept runs are `battery-base7.out`, `battery-fix6.out`, `battery-fixstock6.out` and `battery-base2.out`.
- **The chain on `52ee6c865df8`** ran with no edits during the run. Log: `qa/hbots-16783/chain-52ee6c865d.log`.
  - **Stage:** ok in 18 s.
  - **Full gates:** PASS in 307 s wall, including the background arm64 build, with `NODE_ENV` unset. The scoped config ran hbots-mobile, hbots-mobile-kotlin and parity; the others were skipped because no input changed (table below).
  - **x86 QA APK:** built in 102 s. The only dirty path was this untracked handoff, which the gates write.
- **arm64:** `qa/hbots-16783/hbots-1.67.83-arm64-release.apk`, sha256 `318e6628b477bb413d473d16466b80336d88fa3f3233b56947ee6d549be18fc3`.
- **16 emulator flows:** 16 PASS, 0 FAIL, in 288 s against the staged release `52ee6c865df8`, using the x86 QA APK of the same commit on FindX9Pro-QA. Evidence: `qa/hbots-16783/emulator/hbots-16783-release-qa-52ee6c865df8-20261203T143022Z`.

## Gate evidence

<!-- gate-evidence:begin sha=52ee6c865df8aa060ebabcb47fcb214a982367f6 release=52ee6c865df8 json-sha256=898203ecce509cb4d5ed7fc0b8c312b98f8598d99bec4b08ea8580712688f94f result=PASS -->

- server-tests: SKIPPED, skip: no changed path is an input of server-tests: apps/server, packages, scripts/personal/adblock, scripts/personal/dsh-runtime, scripts/personal/updates, scripts/personal/sync, scripts/personal/testing (not packages/personal-client/, packages/client-runtime/)
- server-tsc: SKIPPED, skip: no changed path is an input of server-tsc: apps/server, packages (not packages/personal-client/, packages/client-runtime/)
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- e2e: SKIPPED, skip: no changed path is an input of e2e: apps/server, apps/web, packages, scripts/personal/e2e, scripts/personal/node/e2e-smoke.mjs, scripts/personal/testing
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: PASS, selected: hbots-mobile-kotlin inputs changed: apps/hbots-mobile/modules/hbots-notify/android/src/main/java/expo/modules/hbotsnotify/HbotsNotifyModule.kt, apps/hbots-mobile/modules/hbots-notify/android/src/main/java/expo/modules/hbotsnotify/LaptopWatch.kt, apps/hbots-mobile/modules/hbots-notify/android/src/main/java/expo/modules/hbotsnotify/LaptopWatchModel.kt, apps/hbots-mobile/modules/hbots-notify/android/src/main/java/expo/modules/hbotsnotify/PushIngest.kt, ...; selected 1 Gradle tasks
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 306 s wall, 227 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 19047 MB, swap growth 0 MB, peak load 10.4
  server-tests         skip     start    0 s      0 s   0 jobs SKIP  |
  server-tsc           skip     start    0 s      0 s   0 jobs SKIP  |
  web-tests            skip     start    0 s      0 s   0 jobs SKIP  |
  web-tsc              skip     start    0 s      0 s   0 jobs SKIP  |
  e2e                  skip     start    0 s      0 s   0 jobs SKIP  |
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start    0 s     95 s   1 job  PASS  |###################
  hbots-mobile-kotlin  selected start   11 s    122 s   1 job  PASS  |  ########################
  parity               whole    start    0 s     11 s   1 job  PASS  |##
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start   95 s    212 s   1 job  PASS  |                   #########################################
```

<!-- gate-timing:end -->
