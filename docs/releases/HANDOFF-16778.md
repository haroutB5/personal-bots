# 1.67.78: the phone tells you when the laptop has been offline for 10 minutes

Branch `opuser/hbots-16778` from trunk `4ee521b34e` (1.67.77 live, release `b4c722d4c207`), built in worktree `_wt/hbots-slot-2`. Release `43eb75f6fbe0`. **No schema migration**, no data step. Only the phone app changed (the native hbots-notify module and the APK verifier); the server code is unchanged. A phone release: the signed arm64 APK is built and published by the finisher.

Built by Opuser for Opusito, task "hbots-rebootd stuck-disk fix + laptop-offline push alert" (fix 8 of `dev-team/qa/laptop-freeze-20261201/REPORT.md`). Fix 5 (hbots-rebootd) is not part of this release: it is a root daemon outside hbots, installed by Harout with `tools/hbots-rebootd/install-stuck-disk-fix.sh` (dev-team branch `fix/rebootd-stuck-disk`).

## Why on the phone

On 1 Dec the laptop froze (btrfs writes hung) and nothing told Harout. Every hbots push is sent by the laptop's own server through FCM, so it dies with the laptop, and the relay in front of it (T3 Connect, Cloudflare) is not ours to change. The only thing that is always running and is Harout's is the phone app, so the phone checks the laptop itself. No new service, account or secret.

## What changed

- **`LaptopWatchModel.kt`** (pure rules, timed on phone uptime so a clock change cannot shorten it): one outage gives one notification. It alerts when the laptop has failed at least two checks spanning 10 minutes, each within 16 minutes of the previous one, with no success in between. When the phone can only check rarely (App Standby allows a few alarms an hour once hbots is idle), three failures in a row more than 16 minutes apart with no success also alert. A check the phone cannot make never counts. A successful check takes the notification down; a later outage alerts again. A phone reboot restarts the timing but never re-alerts the same outage.
- **`LaptopProbe.kt`**: an anonymous GET of `<paired server>/api/personal/client-compat` (no session token, `User-Agent: hbots-laptopwatch`, 6 s). Only a 2xx carrying the handshake's `minimumNativeVersion` field counts as up; a relay or tunnel error (530/1033, 502, HTML or JSON) counts as down. No answer at all is ambiguous (a hung laptop behind a live tunnel, or the phone on a bad signal), so when the server sits behind Cloudflare (seen from `cf-ray`) the phone asks the same host's edge for `/cdn-cgi/trace` (3 s): any answer means the laptop is the one not answering, no answer means the check says nothing. A direct pairing (Tailscale Serve) has no edge, so no answer counts as down. Checks count only while Android says the phone has a validated connection the app may use.
- **`LaptopWatch.kt`**: an inexact `setAndAllowWhileIdle` alarm chain (every 5 min, every 2 while a failure is unconfirmed; no WorkManager, so no exported JobService). Started on app open and after each policy sync (sign-in), and by a non-exported receiver on `BOOT_COMPLETED` / `MY_PACKAGE_REPLACED`. A lost alarm (overdue 20 min, other boot) is set again on app open. Only a missing session stops it; an unreadable one keeps the state and retries. The server address is cached, so a check never decrypts the session. Channel "Laptop offline" (high), title "Laptop offline for 10 minutes", text "hbots has not reached your laptop since HH:MM. Open hbots to restart it."; tapping opens hbots. If notifications are off the outage stays unannounced and is shown once they are on.
- **App**: the channel shows in Settings > Notifications (after bots working); sign-out (`wipe`) stops the watch and deletes the channel. `SessionSource.isStored` added to hbots-updater (checks the key without decrypting).
- **Manifest**: `ACCESS_NETWORK_STATE` (already in the app) and `RECEIVE_BOOT_COMPLETED`; two receivers, both `exported="false"`. **`verify-apk.mjs`** requires both permissions, checks both receivers are not exported, that the boot receiver answers exactly `BOOT_COMPLETED` and `MY_PACKAGE_REPLACED`, and that the alarm receiver has no filter.

## Known and left for later

- An idle phone may alert later than 10 minutes (App Standby alarm quota; Doze). Never sooner.
- A force-stopped app gets no alarms or boot broadcast until it is opened again (Android rule).
- About 288 small HTTPS requests a day while paired (more during an unconfirmed failure), roughly 1–2 MB a day on cellular.
- A hung laptop on a Tailscale pairing and a phone on a bad signal look the same; there it may alert falsely after 10+ minutes of a bad signal.
- If the server address changes without a sign-out, checks follow it on the next app open.

## Verification

- **Unit tests:** `:hbots-notify:testDebugUnitTest` 158 tests, 0 failures. `LaptopWatchModelTest` (16) drives the rules the way the alarm chain does: 10 minutes unreachable gives exactly one notification 10–17 minutes after the laptop went down, for every start phase of the 5-minute cycle; outages of 1–9 minutes and a laptop flapping 6 min down / 6 up for four hours never notify; checks 17, 25 or 60 minutes apart (App Standby) still alert once; an old stray failure does not turn a 2-minute blip into an alert; recovery clears and a new outage alerts again. `LaptopProbeTest` (8): relay and tunnel errors are down, the handshake is up, no answer counts only when the same host's edge answers (or always for a direct pairing). Settings screen model test lists the new channel. Mobile lint, tsc and vitest pass.
- **Full gates:** PASS, 280 s with the background arm64 build (table below). The APK verifier on the arm64 build: both permissions present, both receivers not exported, boot receiver actions exactly `BOOT_COMPLETED`, `MY_PACKAGE_REPLACED`, alarm receiver no filter.
- **arm64:** `qa/hbots-16778/hbots-1.67.78-arm64-release.apk`, sha256 `a7e200f4fd015ccf39c03876ae37e7cf160094f6d8976c4355913c83338183b4`.
- **14 emulator flows:** 14 PASS, 0 FAIL in 224 s against the staged release, x86 QA APK `qa/hbots-16778/apk/hbots-release-qa-43eb75f6fbe0-x86_64-qa.apk` (`qa/hbots-16778/emulator/hbots-16778-release-qa-43eb75f6fbe0-20261201T140640Z`).
- **Review (Claude subagents, not Fable):** `qa/hbots-16778/review/REVIEW.md` (1 blocker, 6 should-fix, all fixed in `0747788bbc`) and the re-review `qa/hbots-16778/review/REVIEW-2.md` (no blockers; 3 should-fix fixed in `67826187a7`; nits N2–N6 left as noted above or informational).

## Gate evidence

<!-- gate-evidence:begin sha=43eb75f6fbe023d5934d3bcd81f888c739c06c0a release=43eb75f6fbe0 json-sha256=6350047c3ee461ff6b1c1a4189e997c165b61eb7e5c5bad8180ae87f0e21eaec result=PASS -->

- server-tests: SKIPPED, skip: no changed path is an input of server-tests: apps/server, packages, scripts/personal/adblock, scripts/personal/dsh-runtime, scripts/personal/updates, scripts/personal/sync, scripts/personal/testing (not packages/personal-client/, packages/client-runtime/)
- server-tsc: SKIPPED, skip: no changed path is an input of server-tsc: apps/server, packages (not packages/personal-client/, packages/client-runtime/)
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- e2e: SKIPPED, skip: no changed path is an input of e2e: apps/server, apps/web, packages, scripts/personal/e2e, scripts/personal/node/e2e-smoke.mjs, scripts/personal/testing
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: PASS, selected: hbots-mobile-kotlin inputs changed: apps/hbots-mobile/modules/hbots-notify/android/src/main/AndroidManifest.xml, apps/hbots-mobile/modules/hbots-notify/android/src/main/java/expo/modules/hbotsnotify/HbotsNotifyModule.kt, apps/hbots-mobile/modules/hbots-notify/android/src/main/java/expo/modules/hbotsnotify/LaptopProbe.kt, apps/hbots-mobile/modules/hbots-notify/android/src/main/java/expo/modules/hbotsnotify/LaptopWatch.kt, ...; selected 2 Gradle tasks
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 279 s wall, 210 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 16398 MB, swap growth 0 MB, peak load 11.6
  server-tests         skip     start    0 s      0 s   0 jobs SKIP  |
  server-tsc           skip     start    0 s      0 s   0 jobs SKIP  |
  web-tests            skip     start    0 s      0 s   0 jobs SKIP  |
  web-tsc              skip     start    0 s      0 s   0 jobs SKIP  |
  e2e                  skip     start    0 s      0 s   0 jobs SKIP  |
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start    0 s     93 s   1 job  PASS  |####################
  hbots-mobile-kotlin  selected start    0 s    107 s   1 job  PASS  |#######################
  parity               whole    start   93 s     10 s   1 job  PASS  |                    ##
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start   93 s    186 s   1 job  PASS  |                    ########################################
```

<!-- gate-timing:end -->
