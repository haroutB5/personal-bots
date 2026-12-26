---
name: verify-hbots-android
description: "Installs an hbots APK on a throwaway Android emulator, pairs it with a throwaway server and a fake Claude bot, and drives nineteen daily-use flows (a phone release runs all nineteen before it arms) the way a thumb does: chat send and reply, swipe-to-quote, long-press then Reply, one camera entry, three photos at once, work card for unread questions only, in-app versus push, open and back with a clean logcat, pinch zoom and landscape in the Computer live view, a delegated task card with its progress points, the helper status chip and helper reports kept out of the chat. Run it before every phone release and before committing changes to the chat screen, composer, attachments, Work view, presence or push code. Does not cover a real arm64 phone, FCM, voice, most of Settings, Team, Files content or light mode."
---

# Verify hbots Android

Surface: the hbots Android app (`apps/hbots-mobile`). One command installs an APK on a throwaway emulator, pairs it to a throwaway server, drives the flows in `features/`, and prints PASS or FAIL per flow with screenshots and logs.

```bash
env -u NODE_ENV bash apps/hbots-mobile/.claude/skills/verify-hbots-android/scripts/verify.sh <apk> [label] [--only 1,2 | --tier blocking|async --base <live release sha>]
```

### Two emulators side by side

`verify-shards.sh` takes the same arguments and gives the same exit codes and last RESULT line, but splits the flows over two emulators. Each half is a full `verify.sh` run with its own AVD (`hbots-verify-17`, `hbots-verify-17-2`), ports, server, tunnel and evidence folder. It never puts more than two emulators on the machine, everyone's counted: when one is already up, it runs the flows on the one that is left. The second emulator boots only after the first is up, and both stay off the first physical core, which is left for hbots. Do not run it beside the release gates or another heavy job: on 26 Dec 2026 a run with all 12 cores full had 7 of 19 flows failing from dropped taps, lost characters and timeouts, and held the laptop at 100°C.

Once per AVD, and again after a new system image: `device.sh snapshot` (with `VERIFY_AVD=hbots-verify-17-2` for the second). Later runs load that snapshot instead of booting. When it does not load, the run says `QUICK BOOT FAILED` and boots cold; the `booted in` line always names which boot it was.

### A failed flow is filmed and tried once more

A flow that fails is run once more on its own, with a screen recording and its own logcat in the evidence folder. If it passes then, its line starts with `FLAKY` and says why the first try failed. It is still a FAIL, because a real bug that shows half the time looks the same: watch the film first. `VERIFY_FLAKY_OK=1` lets it count as a PASS, still marked. `VERIFY_RETRY=0` turns the retry off. `VERIFY_FAIL_ONCE=<flow>` forces a first failure, to test the retry itself.

### A phone release runs all 19 flows before it arms (1.67.56; 19 since the skill picker)

Run `verify.sh <apk> <label>` (or `verify-shards.sh`) with no `--tier`, with `VERIFY_RELEASE` set to the staged release, before arming, and pass no `--emulator-apk` to `tools/hbots-release-finish.sh`. Opusito's decision after Fable's review (P1, 23 Nov 2026): replayed over the last 25 releases the selector picked all 14 flows for 23 of them, so it saved almost nothing, and the split between tiers could leave a flow in neither (F3). A full run takes about 4.3 min.

**Parked, not used by releases:** `select-flows.mjs` and `--tier blocking|async --base <sha>` (the core is setup, flow 1 and flow 8; the rules are in `RULES`; any shared or unsure change selects all 18), and the async emulator tier (`hbots-release-finish.sh --emulator-apk`, which runs `--tier async` against the live release, retries a failed flow once, and rolls back only for a flow that fails twice). Both keep their tests (`select-flows.test.mjs`, `tools.test.mjs`). `node select-flows.mjs --repo . --base <sha> --head HEAD` still prints the split and why.

Exit 0 is every flow PASS. Exit 1 is a failed flow. Exit 2 is a setup, device, doctor or link failure: a refusal, a usage error, a rig that is not free, or the link to the throwaway server dropping mid-run (below). The last line is always a RESULT line, also after a refusal: `RESULT PASS|FAIL|SETUP-FAIL (<why, for SETUP-FAIL>) in <total>s total, <queue>s waiting for a heavy-job slot, <work>s of work`. Judge speed by the work number.

The default device is the laptop emulator. The script re-runs itself under `tools/heavy-job.sh`, so a slot wait is possible, and after the run it checks that its own heavy slot is released and prints that. A slot still held by this run's own processes after the run turns the exit into 2. `HBOTS_VERIFY_DEVICE=rig` opts in to the gaming PC rig (the handbook's rig route): no heavy-job slot is taken, and a rig that is not free (`rig.sh free` not 0) is exit 2 with the rig's answer, never a silent fall back to the laptop. On the 31 GB laptop the rig is not worth being the default: its runs take about 625 s of work against about 240 s (measured, one run each, 18 Nov) and it needs retries for the PC's sshd.

If the link to the throwaway server drops mid-run, cloudflared aborts the app's requests and the app shows its Offline banner. The driver checks the link before each flow and after any failing flow: the tunnel unit is gone, the public URL stops answering twice, cloudflared logged a serve error or a retry (`Serve tunnel error`, `no recent network activity`, `Retrying connection`, at any log level) during a failing flow, the screen shows `Not sent` together with the Offline banner, or the Offline banner shows while cloudflared logged aborted requests. The Offline banner strings are matched from `packages/personal-client/src/bots/offlineBanner.ts`, never from the composer's own offline line, whose copy changes. Then it records `LINK-LOST` for the flow, does not judge the flows after it, and exits 2 with `link to the throwaway server lost at flow N`. A flow that fails with the link up stays a FAIL (exit 1). `HBOTS_VERIFY_EVIDENCE=<dir>` moves the evidence folder (see Evidence). `VERIFY_ADB_PORT`, `VERIFY_EMU_PORT`, `VERIFY_AVD`, `VERIFY_SERVER_PORT` and `VERIFY_RELEASE` change ports, AVD and the staged server release. `VERIFY_PB_PERF_OFF` becomes the throwaway server's `PB_PERF_OFF`, so one APK can be checked with a server kill switch on and off.

From a bot session that stops long commands, run it detached and read the exit file:

```bash
systemd-run --user --unit=pstack-hbots-verify-wrap-$(date +%s) --collect --working-directory="$PWD" bash -c 'env -u NODE_ENV bash apps/hbots-mobile/.claude/skills/verify-hbots-android/scripts/verify.sh /path/app.apk label > /path/out.txt 2>&1; echo $? > /path/out.exit'
```

## Never

- Never run against `~/.personal-bots/dev` or port 38472. `env.sh` refuses port 38472 and any checkout, scratch, evidence, temp, state or log folder inside `~/.personal-bots/dev` (exit 2). `doctor.sh` checks the same and `srv.mjs` refuses a data dir there.
- Never use the release signing key. `build-apk.sh` makes a throwaway key and `doctor.sh` rejects an APK signed with the release cert (`apk is signed with the RELEASE key`), unless `VERIFY_RELEASE_APK_SHA256` is exactly that file's sha256: that is how the APK that will ship is tested itself.
- Never press Redeem. No flow reaches it.
- Never put a pairing link, token or key in a log. The driver types the link into the app and does not print it. The dump and logcat saved on a failed pairing have the link and `token=` values blanked first.
- Never restart or deploy personal-bots. The throwaway server reads the staged release folder read only.

## What this proves and what it does not

It proves the client app at phone size against the real server code, with a fake Claude CLI standing in for the model. Each flow asserts text the user sees and requires the node to be drawn on screen. Where the screen draws only an icon or an image, the flow reads the content description of a drawn node instead: the composer buttons (flow 3) and the photo previews and sent thumbnails (flow 2). The photos flow also compares sha256 of the three files the bot received with the three fixtures. The camera flow checks that the composer row holds a closed set of controls. Flows 5 and 6 read the server log for the in-app or push decision, which the screen does not show, and assert the visible half on the screen: the working card and its clearing, the reply preview on the bot's row.

Not proven: a real arm64 phone, FCM push, the camera itself, voice, reconnect windows, Settings, Team, Files content, light mode, predictive back. The server binary is the staged release, not built from the checkout, so a server change in the same commit is not tested here.

## Build an APK

An arm64 APK runs on the x86_64 emulator only when its native libraries are compressed (`useLegacyPackaging: true` in `app.config.ts`); `doctor.sh` refuses it otherwise. To build a test APK, `--arch x86_64` (default) or `--arch arm64-v8a`:

```bash
env -u NODE_ENV HEAVY_JOB_MEMORY_MAX=7G HEAVY_JOB_SWAP_MAX=8G bash /home/harout/Claude/AI/dev-team/tools/heavy-job.sh --label "builder: hbots apk" --work-dir "$PWD" -- bash apps/hbots-mobile/.claude/skills/verify-hbots-android/scripts/build-apk.sh /path/out.apk
```

It signs with a throwaway key, builds one ABI, and prints the sha, commit and version. Expect 10 to 20 minutes and several GB of memory. The two caps lift the heavy-job limits (6G memory, 4G swap) that killed the first build. systemd-oomd killed one build under memory pressure anyway, so run it when the gate is quiet. The exit code of the build is the only signal, read it.

## Launch

`verify.sh` does this in order. Each step can be run alone.

1. `doctor.sh --pre <apk>`. No release armed, port free, no folder inside `~/.personal-bots/dev`, release binary present, fake Claude has `LATEQ`, adb, emulator, python3 and node present, no `.env` in the checkout (`verify.sh` parks a release slot's `.env*` files in `<checkout>/../.<name>.verify-env-hold/` (0700) before the doctor and puts them back on every exit, also on a failure, TERM or INT; a hold left by a killed run is restored first, and when both copies exist the run refuses), APK is x86_64 (or arm64 with compressed libraries) and signed by a throwaway key (an unreadable signer fails too), the adb and emulator ports free.
2. `device.sh up`. The laptop emulator `hbots-verify-17` (Android 17) on its own adb server (port 5171) and emulator port 5672, headless, 1080 x 2355 at 480 dpi (360 x 785 CSS px, DPR 3), dark, animations off. If the AVD does not exist (a new laptop), `avd.sh ensure` creates it first (Android 17 google_apis x86_64 image, `avdmanager`, 1080 x 2355 at 480 dpi; the emulator raises its memory to 4 GB). `avdmanager` writes `target=android-0` for this image, which makes Android restart every 15 seconds, so `avd.sh` corrects it. `FindX9Pro-QA` is not used here: it forces a cold boot. With `HBOTS_VERIFY_DEVICE=rig`: `rig.sh free`, then `up FindX9Pro-Rig`, each retried up to 5 times, 4 s apart, when the answer is "PC unreachable" or "rig session ended early". The rig session is owned by the run's own process, so it lives until cleanup, and `device.sh down` releases it.
3. `srv.mjs start`. A throwaway server on port 34671 with an empty data dir, the fake Claude CLI from `scripts/personal/testing/fake-claude`, and four seeded bots. The personal schedulers run (the data dir is always fresh), so a delegated task starts (flow 14); `VERIFY_SCHEDULERS=off` turns them off.
4. `tunnel.sh up`. A cloudflared quick tunnel as the user unit `pstack-hbots-verify-tunnel-<run id>`, because the app only pairs over https. It reports `up` only after the public URL answers the server's `/.well-known/t3/environment` with http 200, first with the name resolved through 1.1.1.1 and then through this machine's resolver, which the emulator is expected to share (inferred). Since 15 Dec 2026 Cloudflare publishes the name minutes late (measured 7 and 15 min), so it waits up to 40 minutes (`VERIFY_TUNNEL_WAIT`, seconds) on one tunnel. The URL goes to the run's state file and is never printed.
5. `drive.py`. Installs the APK, pairs, and drives the flows. Pairing makes up to 3 attempts, each with a fresh link and a freshly started app, 40 s each. A failed attempt saves `pair-fail-<n>-dump.xml`, `pair-fail-<n>-logcat.txt` and a screenshot (the pairing screen draws black, the dump has its text). A setup failure saves `setup-fail-dump.xml` and `setup-fail-logcat.txt` before exit 2.

Each run keeps its own state file, logs and tunnel unit inside its evidence folder, so a second run (even one that fails at doctor) cannot stop what another run started. Two runs at once still cannot share the fixed ports, and the second one stops at doctor.

Fake bot triggers: `LONGMSG` (1009 character report), `CHOICES` (a choices question at once), `SLOW<n>` (a reply after n seconds), `LATEQ<n>` (a choices question n seconds later, to land after the user left). `SAFETYQ` (a Bash approval request like Claude Code's safety check; flow 10). Any other text gets `Got it.` plus the quote it received.

## Drive

`drive.py` runs the flows in order: 1, 7, 9, 3, 2, seed, 5, 4, 6, 8, 10, 11, 12, 13, 14, 15. Each flow has its own file in `features/`. To run a subset use `--only 1,7`. Flow 4 needs the seed. Flow 8 needs the seed too, for the two questions it looks for.

Before every flow the driver resets to a known screen: it closes a message menu or plus sheet (Back), cancels an open reply bar, removes leftover photos from the tray, clears leftover draft text, and shows the Chats tab. It prints `reset: closed ...` when it had to clean something. Opening a chat also empties its composer (tray photos and draft text), because a draft is saved per chat and survives leaving it. Every flow then checks that the prompt the bot received equals the text the flow sent, exactly (the reply quote and attached-photo notes taken off, outer whitespace trimmed); a prompt that only contains it, such as a stray draft glued in front, is a FAIL. Every chat flow opens its own chat, so a failing flow (flow 9 with its reply bar open) cannot turn the next one red, and `--only 2` works alone.

`ui.py` reads the screen through one persistent dumper (`scripts/uidump/Dumper.java`, built with javac and d8 from the SDK on first use and cached in `~/.cache/hbots-verify-uidump`). It runs uiautomator.jar's own dump code in one `app_process` that stays connected, so a dump costs about 0.02-0.1 s instead of the 2.1 s of `uiautomator dump`, which starts a new process and waits a fixed second for idle each time (measured on 1.67.55: 190 dumps took 402 s, 60% of the flow time). It waits for the screen to be idle for 300 ms (`VERIFY_DUMP_IDLE_MS`), at most 3 s (`VERIFY_DUMP_GLOBAL_MS`). On an error it falls back to `uiautomator dump` for that read and restarts the dumper (at most 3 times). `VERIFY_FAST_DUMP=0` turns it off. Handles that never move are cached. Waiting for the bot to receive a message polls the fake Claude log, and waiting for the in-app or push path polls the server log. Every other wait polls the screen (a sleep of 0.35 s plus the dump).

Flow 10's timeout leg waits for the server's real 2-minute auto-decline. The driver asks for that approval first, in the Researcher chat (its own flows, the seed, 6 and 8, run after the decline), then runs the fillers during the wait: flows 1, 7, 9, 3, 2, 11, 13 and 12 (the Developer chat and Settings; none opens the Researcher chat, the Work or Tasks tab or the Bots list, or goes to the background). A filler starts only if its usual time ends before 116 s. Then the driver reopens the Researcher chat, checks the card is still waiting, watches the decline land and times it from the fake CLI's log (the `safety answered` line against its `SAFETYQ` prompt: under 119 s is a FAIL, whenever the screen was read) and checks the Chats row cleared. Flow 10's other legs (the card, the Needs approval row opening the chat at the card, Approve, Deny) run on Developer in their usual place, and flow 10 has one verdict. `VERIFY_F10_OVERLAP=0`, or a run with no filler, runs flow 10 straight through on Developer. `drive.json` and the `timing fN` lines split each flow into reset, link check and flow, and each of those into dumps, adb calls, sleeps and host time.

### Prewarm probe (1.68.18)

`VERIFY_PROBE=prewarm` skips the flows and runs `scripts/prewarmprobe.py` after pairing: it waits until the server has stopped the idle session of the Developer chat (about 2 to 3 minutes), then needs that opening the chat for 15 s starts nothing, that one typed character opens exactly one session with no prompt and no run, and that the send that follows uses it with one CLI start (a Claude session starts its CLI with the first send, not when it is opened). Writes `<evidence>/probe-prewarm.json`; a failed step exits 1. Run it when the composer, `sessionPrewarmTrigger.ts` or the server's prewarm changes.

### Chat perf probe (1.67.75)

`VERIFY_PROBE=chat-perf` skips the flows and runs `scripts/perfprobe.py` after pairing: it seeds the Developer chat with `VERIFY_PERF_SEED` (24) long markdown replies (fake CLI `PERFDOC<k>`: tables, lists, code), starts a busy live turn of `VERIFY_PERF_LIVE` (150) seconds (`PERFLIVE<n>`: a Bash step with a description long enough to wrap, then a markdown section streamed in 40 ms deltas, over and over), watches the open chat for 30 s with screen dumps, then runs `VERIFY_PERF_CYCLES` (5) cycles of open, fling up and down, and Back, all while the turn streams. It writes `chat-perf.json` and `perf:` lines. Device animations are turned on for it. Read these numbers:

- `layout.maxMovePx`: how far the status line's height, the list's top and the first text under the header moved when only the status changed (0 is the goal).
- `toNativeMs` (open and back): from the input (marks around `cmd input`, `markSpreadMs` apart) to the native stack's fragment transaction (`log.tag.FragmentManager=VERBOSE`), the moment the slide can start. `toFirstFrameMs` adds that transition's first drawn frame. `longestGapMs` is the longest time with no frame after the input (a frozen screen).
- Frame stats per interaction: total frame time and `ui*` (the main thread's part, IntendedVsync to SyncQueued). The emulator draws with a software GPU (swiftshader), so the total is mostly that and says little about a phone: judge the `ui*` numbers and the latencies.

### Photo scroll probe (1.67.87)

`VERIFY_PROBE=video` (1.67.95) skips the flows and runs `scripts/videoprobe.py` after pairing: it copies `VERIFY_VIDEO_FILE` (default the closecall replay mp4 from `dev-team/qa/linecall-closecall3d/`) into the evidence folder, sends `VIDEOLINK <path>` to Developer (the fake CLI answers with a markdown link to it), needs a `Play video <name>` card and no file chip, taps it, needs the player's own Play control (nothing autoplays), plays and needs the position to move, pauses as soon as it moved, drags along the seek bar (inside it: a drag from the screen edge is the back gesture) to 25% or 85%, whichever is further from the thumb, and needs the position within 1.5 s of that, then taps the mute switch once and needs `Muted`. That single tap is the first JS tap after a native scrub, which expo-video lost before `patches/expo-video@57.0.5.patch` (so expo-video builds from source: `expo.autolinking.buildFromSource` in `package.json`). The VIDEOLINK text is typed in 16-character chunks so a busy machine's keyboard drops nothing. It fails on `Can't play this video` or `Couldn't load the video`. Writes `video-play.json` and `shots/video-*.png`.

`VERIFY_PROBE=photo-scroll` skips the flows and runs `scripts/scrollprobe.py` after pairing: animations on, `VERIFY_SCROLL_PHOTOS` (60) numbered photos pushed to `/sdcard/Pictures/scroll/`, then in the Developer chat's plus sheet it swipes up inside `attach-photos` until two swipes in a row move nothing. Each swipe's displacement comes from raw `screencap` frames: rows of the grid that changed vote for the offset at which they appear in the previous frame (rows that did not change, like the expanded picker's Photos/Collections chips, do not vote; a swipe that moves past the whole grid counts as its full height). It fails when the total is under 80% of the library's height. `screenrecord` (`VERIFY_SCROLL_RECORD=0` to skip) and `dumpsys gfxinfo` frame stats for the app and the picker's process (`VERIFY_SCROLL_GFX=0` to skip) run alongside. Then it taps three photos in the first photo row (order badges in `scroll-picked-badges.png`), needs `Add 3 photos` and 3 tray previews, and drags the sheet's handle down, which must close it. Writes `photo-scroll.json`, `photo-scroll.mp4` and `scroll-*.png`; under 3 moving swipes it also writes `scroll-diag.txt` (focus, input, SurfaceFlinger, the picker's threads). `VERIFY_SCROLL_DEBUG=1` runs input checks instead (`VERIFY_SCROLL_DEBUG_DRAG=1` a recorded handle drag and the Chat options sheet for comparison, `=2` a held finger on the handle with the input dispatcher's touch state). Before 1.67.87 the grid sat in the picker's collapsed state, which Android draws without scrolling (a 1.67.86 swipe moves it 40 to 110 px).

The picker's surface is not in the UI dump, so flows that pick photos find the first photo row with `Device.photo_row_y(box)`: expanded, the picker draws its chips and a privacy note above the photos, inset from the edges, while the photos run edge to edge.

## Evidence

`<evidence>/<label>-<UTC stamp>/` holds `run.log`, `results.tsv`, `drive.json` (seconds per flow), `shots/`, `logcat.txt`, `server.log`, `fake-claude.log`, `tunnel.log`, `tunnel-probe.log`, `emulator.log` or `rig-up.log`, `state.env`, `f4-work-texts.txt`, `f5-paths.txt`, `f6-paths.txt`, any `pair-fail-*` and `setup-fail-*` files, and the server data dir. The default is `.scratch/evidence/` in the worktree, which dies with `git worktree remove`. For proof that must last, set `HBOTS_VERIFY_EVIDENCE=/home/harout/Claude/AI/dev-team/qa/<task>/` so the folder lands outside the worktree. Cleanup never deletes evidence.

## Cleanup

`cleanup.sh` runs from a trap. It reads this run's own state file and stops the server by recorded PID, uninstalls the app, stops the one tunnel unit this run recorded, stops the emulator by recorded PID or runs `rig.sh down`, runs `adb kill-server` on port 5171, and prints the listener count, any tunnel units still active (other runs' are left alone), and the heavy slot this run held. After the run `verify.sh` looks up the slot's lock in `lslocks` and prints `released` only when no process of this run holds it. Check `lslocks | grep omarchy-heavy`, `systemctl --user list-units 'pstack-hbots-verify-tunnel-*'` and the ports if a run was killed from outside.

## Proof standards

- A PASS needs the visible text on screen. A content description is used only where the screen draws no text (see What this proves).
- Every flow sends its own trigger text. The two presence flows also use different bots (flow 5 `Developer` with `SLOW6`, flow 6 `Researcher` with `SLOW7`) and each asserts text on its own bot, so one cannot pass on the other's data. Flows 1, 7, 9, 2 and 5 share the `Developer` chat with different triggers.
- A FAIL keeps a `f<N>-fail` screenshot in `shots/` and the failing assertion in `run.log`.
- When you change a flow, plant a break in the app, build, and confirm the flow goes red. Revert the plant with `git apply -R`. The plant must sit on the path the flow drives: a break in the long-press menu escapes the swipe flow 7 and is caught by flow 9.

## Gotchas

- `KEYCODE_ESCAPE` closes the keyboard. `KEYCODE_BACK` closes it first, so the system Back test presses Back twice.
- A dump lists nodes hidden behind an open sheet. Read the composer row before the sheet opens.
- The photo picker renames files, so match on sha256.
- A web push recipient must be bound to a live auth session or the server logs no `push` line.
- A question card needs the reply to land after the user left the chat. That is why `LATEQ` exists.
- A stray `adb -P 5091` call while the rig is down starts a local adb server and the next `rig.sh up` fails. Stop it with `adb -P 5091 kill-server`.
- The rig yields under memory pressure on the PC and shows as exit 2, not a flow FAIL. Rerun.
- `~/.config/environment.d/android.conf` is gone on the new laptop. `env.sh` and `build-apk.sh` fall back to `~/Android/Sdk` and `~/.android/avd`. A bare shell without `ANDROID_HOME` fails the Gradle build with "SDK location not found".
- The PC's sshd refuses a share of new connections with "Exceeded MaxStartups" (5 of 14 measured on 18 Nov), which `rig.sh` prints as "PC unreachable", or as "rig session ended early" with an empty log (inferred to be the same cause). `device.sh` retries those two answers. If all 5 attempts fail the run falls back to the laptop and says so in `device: mode=laptop (...)`.
- The rig emulator boots with airplane mode on and can show a "System UI isn't responding" box. `device.sh` turns airplane mode off and `ui.py` taps Wait on that box (not on an app's own ANR box). Typing the pairing link over the remote adb drops characters, so the driver clears the field and retypes in smaller chunks. A rig run takes about 625 s of work against about 240 s on the laptop (measured, one run each), which is why the laptop is the default.
- A brand new tunnel name looked up too early is cached as NXDOMAIN by `systemd-resolved` for about 60 s (measured in two runs of this skill's own probe). The emulator most likely uses the same cache (inferred). `tunnel.sh` therefore asks 1.1.1.1 over https first and only then this machine's resolver.
- `systemd-oomd` can kill a build or an emulator under memory pressure on the laptop. A kill is exit 137.
