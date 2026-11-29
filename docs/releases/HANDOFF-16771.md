# 1.67.71: the phone on slow 3G, review follow-ups, tool sync

Based on 1.67.70 (trunk `a379a03f78`, live release `fce1691735f5`). Branch `feat/hbots-1.67.71`, built in worktree `_wt/hbots-slot-1`. **No migration** (schema stays 165), so the release runner skips the backup (`--migration-before 165 --migration-after 165`). `packages/shared`, the server, `apps/hbots-mobile` and the `hbots-network` and `hbots-secure` Kotlin modules changed, so this is a full release with the signed arm64 APK.

Built by Opuser for Opusito on Harout's instruction (29 Nov 2026: "Do all of them. Make sure it's implemented perfectly with no bugs at all. Also make sure it is fully optimized to run smoothly and efficiently even with very slow internet 3g speeds... Don't get stuck and you decide what's best.").

## What changed

**3G (A).** Measured first on the emulator through a phone-side slow-3G link (see 3G below), then one offender per commit:

- **Large socket frames go deflated (`e804c6af13`).** The Cloudflare tunnel strips `permessage-deflate`, so every socket frame reached the phone raw (the server config alone is about 42 KB raw, 6 KB deflated). A phone that asks with `frameDeflate` in the socket URL now gets each frame of 1024 characters or more as a raw-deflate binary frame and inflates it. Smaller frames and pongs stay text. A phone that does not ask (every older build), the server switch off (`PB_PERF_OFF=socket-deflate`) and the phone switch off (`android-socket-deflate`) all get plain text, each proven against a real server. The phone inflates with `fflate` 0.8.3, new to `apps/hbots-mobile` (the lockfile already had that version, so only the importer entry is new).
- **The socket's ticket is asked for beside the environment check (`4ea9105fac`).** One round trip less on every connect (400 ms on 3G). A failed check still wins. Switch `android-parallel-socket-ticket`.
- **The socket takes a connection warmed while its ticket is fetched (`4a76b0da67`).** OkHttp's WebSocket speaks HTTP/1.1 only, so it never shares fetch's HTTP/2 connection and paid its own TCP and TLS handshakes after the ticket. A native `preconnectSocket` now GETs `/.well-known/t3/environment` on the socket's host over HTTP/1.1 (its own thread, 10 s bound, never rejects), which leaves that connection idle in the shared pool for the socket. The socket waits for it at most 3 s. Switch `android-socket-preconnect`. The device run proves the reuse (see 3G).
- **Nothing waits forever on a bad link.**
  - A chat's snapshot request gives up after 20 s and the open goes on over the socket (`1f9eb22846`).
  - The Files text preview says it could not load after 30 s (`9b673032fa`).
  - The shared HTTP client fails a read that stays silent for 30 s (`9d3902094d`).
  - Every React Native WebSocket pings every 15 s, so a voice call on a silent link is dropped instead of staying "live" (`36af0d0173`).
  - A sent photo whose download failed shows its name, and draws again on a new link (`bad7c68918`).
- **3G harness and budgets.** `scripts/personal/perf/android3g/` (`4091994819`) and `android3g/budget.json` (`4b4fba597c`), described in the perf README's "Android on slow 3G".

**Review follow-ups from 1.67.69 (B).**

- **B1 and B2, desktop control (`a308a196a4`).** Taking `Control` of the PC needs `environment:maintain`, which only the owner's pairing grants. An owner-approved MCP client can hold `environment:operate`, which still allows watching. Every remote input kind has its own backlog cap (moves 6, scrolls 8, presses 16, releases 24, keys 32, text 4). Past it a move or scroll is dropped, and anything else is refused with "The PC is behind on inputs, so that one was skipped."
- **B3, Stats on 3G (`fe153a4fdd`).** The stream's answer must come within 15 s, and an open stream silent for 10 s is dropped and reopened. Hello sends only the newest `?history=N` samples, and the phone asks for 90: a full 15-minute ring is 271.6 KB raw (21.9 KB gzipped), 90 samples are 53.9 KB raw (4.4 KB gzipped). Without the query hello is unchanged, so older phones keep working.
- **B4, FLAG_SECURE (`861839a03e`).** The hidden password input takes the secure hold in its own `onFocus`, so the screen is secure in the same event that brings up the keyboard. `HbotsSecureModule.apply()` now puts the shield on every Modal window even when there is no current activity.

**Review follow-ups from 1.67.70.**

- **P1, a stale auto-goal (`e2350e5828`).** A server-made goal whose step's task ended failed or cancelled closes as dropped. A later delegation with the same title settles the open goal before it would join it, so it never joins a stale one.
- **P2, "Maybe stuck" (`791d228037`).**
  - A turn in its provider's own retry loop (the SDK's `api_retry`, a running error item with `retry`) is a legitimate quiet spell until it should have resumed: its last report, plus its retry delay, plus the 15-minute stall window the session manager gives it.
  - Each running task's stuck state (attempt, quiet since, alerts sent) is kept in `personal_meta` under `task-stuck:<id>` and read back the first time the sweep sees the task after a restart, so a restart never repeats an alert. Rows of tasks that ended are pruned.

**QA tooling and tools.**

- **Flow 11 driver (`9e56941dac`).** The Restart laptop row is dragged to mid-screen before the hold-hint check (the flake was 5 failures in 32 runs in 1.67.70).
- **Tool sync (D, `0e9d6247ec`).** `emulator-free.sh` is new in the repo copy, `throwaway-server.mjs` stops the server's whole process group, and its test makes 0700 roots. `restore-test.mjs` stays as it is: the repo copy is newer than the installed one. Re-checked after 1.67.70 went live: every other copied tool is byte-identical to `dev-team/tools`.
- **A stopped gate run can no longer leak its e2e server.** A 1.67.69 gate run (release `8daeebd64a7f`) that was stopped at 01:51 left its e2e throwaway server serving in `heavy-job-1991423.scope` for nine hours. There were two holes:
  - The collector's stop handler used `process.once`, which puts SIGTERM back to its default before the handler runs. That run was stopped with a group kill and then a PID kill, and the second SIGTERM ended the collector before its scope sweep. It is now `process.on` with a once-only guard (`929f21e7fe`). This is the repo copy of `gate-evidence.mjs`; the installed one gets it from `install.sh` once this release is live, as the handbook says.
  - `e2e-smoke.mjs` had no signal handler, so its `throwaway.mjs stop` never ran. The server runs detached, and after a resilience journey restarted it, nothing in the run was its parent. The suite now runs the throwaway stop on SIGINT and SIGTERM. Its leftover check now finds the real `hbots-tw-<name>-<8 hex>` root; it used to look for `hbots-tw-<name>`, which never exists (`5a037d53ba`).
  - The leaked scope was stopped with `systemctl --user stop heavy-job-1991423.scope`, and the server logged a clean shutdown. Its folder `/tmp/hbots-gate-rdxoZU` (132 MB) is still there for Harout to delete.
  - The lesson for whoever stops a gate run: stop it by its scope (`systemctl --user stop heavy-job-<pid>.scope`), never by a list of PIDs.

Item 6 (`git revert ba228c6cd5`) is not in this release, per Opusito: this diff touches the verify skill (flow 11), so item 6 ships on its own later.

## Known and left for later

- **Throwaway TLS handshakes at cold start.** In every cold start the proxy sees 4 extra connections to the tunnel of 723 B up and 2.8 to 3.3 KB down that close within a second of their handshake. They are OkHttp's HTTP/2 race: requests that start before the first connection finishes its handshake each open their own, and the losers are closed. About 12 KB down and 3 KB up per cold start. Not new; holding the first burst until one connection is up is a follow-up.
- **Cold "chat list usable" is unchanged (about 2.05 s).** The list draws from the phone's cache, so it does not wait on the network; the time is the app's own start.
- **Native static check.** `mobile-native-static-check.ts` needs ktlint and detekt, which this laptop does not have. The Kotlin is proven by the x86 and arm64 builds and the gates' Kotlin unit tests.
- **Two new tests no gate runs.** The gate evidence lists `packages/shared/src/socketFrameDeflate.test.ts` (no gate covers `packages/shared`) and `apps/server/src/socketFrames.integration.test.ts` (outside the server-tests config) as "not run by any gate". Both were run by hand on the final HEAD `3d49f30fae77`: 5/5 and 1/1 (`qa/hbots-16771/ungated-deflate-tests.log`). The third file in that list, `throwaway-stop.test.mjs`, does run: `tools.test.mjs` imports it. A gate for `packages/shared` is a follow-up.
- **A known typecheck finding in `packages/shared`** (`src/testing/xdgGlobalSetup.ts`, effect `nodeBuiltinImport`, TS377057) also fails on the 1.67.70 base. This release does not touch that file.

## Release notes for the phone

On a slow connection the app is live about a second sooner after it opens, and it downloads about a quarter as much when it opens or opens a long chat. Nothing waits forever on a bad link any more: a chat, a file preview or a photo that cannot load says so and tries again, Stats reconnect on their own, and a call on a dead link ends instead of hanging. Taking control of your PC now needs your own sign-in, and the screen is hidden from screenshots as soon as you tap the PC password field. A task waiting on its provider's retry is no longer marked Maybe stuck, a restart never repeats a stuck alert, and a goal whose task failed or was cancelled now closes.

## Verification

**Unit and integration tests, per change** (each also in its commit message):

- Frame deflate: shared `socketFrameDeflate` 5/5 (a compressible 990-character frame stays text, and fails with the size floor removed); server `socketFrames.integration.test`, one test on a real server (old phone, old phone with `frameParts`, switch off and a Pong stay text; deflated and deflated+parts replies decode to the same config), passed 4 of 4 runs; phone `nativeSession` + `pairing` 18/18.
- Parallel ticket: `pairing.test` 16/16 with the order proven both ways; forcing either path fails the other's tests.
- Preconnect: `networkReset` 10/10, `nativeSession` 6/6; mutants caught (no wait, no kill switch, a 30 s bound).
- P1: goalWaits, projectHandlers, PersonalProjectRepository and PersonalGoalKeeper 70/70; mutants caught (joining without settling, never dropping).
- P2: engine reads, task service, repository and the stuck sweep 195/195, including a restart over the same database file that sends no repeat alert and keeps the badge; 6 mutants caught.
- B1 to B4 and the timeouts: see their commits (desktop 247, Stats 14 + 5, secure 372 plus 2 Kotlin `ExtraWindowsTest` runs in the gates, snapshot 17, file text 4, shared client 6, photos 10).
- Gate leak: the `tools.test` case "a second stop signal while the collector is stopping still ends in the scope sweep" fails on the old handler (no sweep line) and passes 3 of 3 on the new one. `e2e-smoke-stop.test` passes 2/2, and both of its tests fail on the old suite.
- Server typecheck (all five configs) and mobile `tsc` exit 0.

## 3G (emulator through a phone-side slow-3G link)

- **The link.** `scripts/personal/perf/android3g/phone3g.py` is the AVD's global `http_proxy`: 384 kbit/s each way and 200 ms each way (a 400 ms round trip), shared by every connection, with one more round trip for each CONNECT. The phone's own TLS handshakes to the tunnel's edge cross the slow link, so a new connection costs what it costs on a radio link. (`emu network speed umts` does not slow this AVD, as 1.67.70 found.)
- **Runs.** Same harness, same seed (a 40-message chat), 3 runs each, x86_64 APK against a throwaway server of the staged release:
  - before: 1.67.70 (APK and release `fce1691735f5`), `qa/hbots-16771/3g/baseline-phone/3g-20261129T090753Z`;
  - after: 1.67.71 (APK and release `4091994819b2`), `qa/hbots-16771/3g/after-phone/3g-20261129T095313Z`.
- **Medians (min to max), laptop clock.**

  | Journey                                           | 1.67.70              | 1.67.71             | Change  |
  | ------------------------------------------------- | -------------------- | ------------------- | ------- |
  | App open, cold: chat list usable                  | 2.05 s (1.91-2.51)   | 2.06 s (2.03-2.2)   | 0%      |
  | App open, cold: live (socket up, no offline line) | 4.32 s (4.28-4.73)   | 3.29 s (3.21-3.48)  | -24%    |
  | App open, cold: link quiet (synced)               | 6.84 s (6.74-7.95)   | 5.22 s (5.04-5.22)  | -24%    |
  | App open, cold: downloaded                        | 85.5 KB (85.5-102.3) | 19 KB (19-19)       | -78%    |
  | Update check answered                             | 2.17 s (2.12-2.56)   | 2.12 s (1.97-2.37)  | -2%     |
  | App open, warm: chat list usable                  | 0.49 s (0.49-0.65)   | 0.52 s (0.5-0.56)   | +6%     |
  | App open, warm: live                              | 0.72 s (0.71-1.21)   | 0.74 s (0.72-0.98)  | +3%     |
  | App open, warm: downloaded                        | 51.6 KB (51.6-51.7)  | 12.9 KB (12.9-12.9) | -75%    |
  | Open the long chat: last message shown            | 0.59 s (0.48-0.68)   | 0.5 s (0.49-0.68)   | -15%    |
  | Open the long chat: link quiet                    | 0.43 s (0.41-0.51)   | 0.42 s (0.41-0.42)  | -2%     |
  | Open the long chat: downloaded                    | 43.7 KB (43.6-92.2)  | 7.6 KB (7.6-7.6)    | -83%    |
  | Send: own message shown                           | 0.04 s (0.04-0.05)   | 0.05 s (0.03-0.05)  | +0.01 s |
  | Send: bot's first words shown                     | 1.22 s (1.2-1.25)    | 1.03 s (1.02-1.04)  | -16%    |
  | Computer tab: Live and Stats tabs shown           | 0.97 s (0.97-0.98)   | 0.97 s (0.96-0.97)  | 0%      |
  | Stats: status Live                                | 0.93 s (0.87-2.81)   | 0.87 s (0.85-2.87)  | -6%     |
  | Stats: stream bytes until Live                    | 1.4 KB (0.8-1.9)     | 1.4 KB (0.8-1.8)    | 0%      |
  | Tasks tab: list shown                             | 0.97 s (0.96-0.97)   | 0.96 s (0.96-0.98)  | -1%     |
  | Dead link: offline line shown                     | 8.42 s (7.78-8.74)   | 5.13 s (5.01-7.26)  | -39%    |
  | Link back: live again                             | 3.09 s (2.86-3.1)    | 2.48 s (2.29-2.54)  | -20%    |

  The warm and send rows that went up are inside the before run's own spread. The first Stats open of each run is slow on both builds (2.81 and 2.87 s).

- **The socket takes the warmed connection.** In each cold start the proxy's connection log (`phone-conns.json`) shows the preconnect's connection (#3, #22, #43) opening together with fetch's, before the ticket, and then carrying the socket for the rest of the run (about 4.5 KB up and 18.6 KB down). No connection opens when the socket comes up.
- **Budgets.** `scripts/personal/perf/android3g/budget.json` caps the median of all 19 numbers (times p75 + 20% + 0.1 s, bytes p75 + 10% + 4 KB). 1.67.71 is within on all 19; 1.67.70 is over on 6 (cold live and synced, the three download sizes, the dead link), so a revert is caught. `run.sh` checks it after every run.

## Emulator QA (all 14 flows)

- **Release QA: 14/14 PASS in 280 s.** `verify.sh` ran all 14 flows (no `--tier`) on the x86_64 QA APK of `3d49f30fae77` (sha256 `d0dfae1fb3a3a661…`), with `VERIFY_RELEASE=3d49f30fae77`. The device was 1080x2355 at density 480 (360x785 at DPR 3), in Night mode. Flow 8 found FATAL 0 and JS errors 0, and flow 11 passed with its new drag. Evidence: `qa/hbots-16771/emulator/hbots-16771-release-qa-final-20261129T122243Z`.
- **Earlier the same day, on `e1049986a637`:** 14/14 in 278 s, plus the three 14/14 runs of the P2 trial below. The only change since then is the gate leak fixes, which touch only gate tooling.

## P2 trial: the blocking QA beside the gates (measurement only)

The release rule is unchanged, and this release's QA ran on its own. For the trial, the full gates ran on `e1049986a637` (with `--skip-notes`) while three 14-flow QA runs went one after another on the android lane. Evidence: `qa/hbots-16771/p2-trial-evidence/`, `gates-trial.log`, `timing.log`, and `emulator/hbots-16771-p2-trial-{1,2,3}-*`.

| Run                                                  | Wall                                                         |
| ---------------------------------------------------- | ------------------------------------------------------------ |
| Gates with 3 QA runs beside them (trial)             | 1497 s, and the 3 QA runs ended at 1072 s                    |
| Gates alone on `3d49f30fae77` (with other bots busy) | last gate at 1818 s; 3714 s with the arm64 build (lane wait) |
| 1.67.70 gates alone, for reference                   | 1209 to 1395 s                                               |
| One 14-flow QA run alone                             | 278 s and 280 s                                              |

- **QA in the trial.** 3 of 3 PASS, 42 of 42 flows, no retry: 293 s, 299 s and 470 s, of which 0 s, 2 s and 159 s were spent waiting for the lane. Flow 10's auto-decline came at 121 to 129 s, as in solo runs. No flake.
- **Gates in the trial.** All PASS. The cost landed on the android lane: the Kotlin gate took 743 s, of which 419 s was its own work. It waited about 5 minutes because QA run 2 took the lane first, since the lane lock is not first-come, first-served.
- **The solo run is not a clean baseline.** While it ran, other bots held the android lane (a rainhb emulator until 12:10, then a CalTrack emulator) and ran a 4-worker Playwright suite. Every gate was slower than in the trial (e2e 413 s against 296 s, release-tools 796 s against 541 s, server-tests 1389 s against 1117 s), and the background arm64 build waited about 26 minutes for the lane.
- **Reading.** Running the one blocking QA run beside the gates saves at most its own 280 s per release, minus the lane contention it adds. In the trial, three runs added about 5 minutes of lane waiting to the Kotlin gate, so one run would save roughly 1 to 4 minutes. The bigger risk is that the lane lock is not first-come, first-served: a QA run can push the Kotlin gate or the arm64 build back. Nothing was flaky.

## Migration

None (165 -> 165). The runner skips the backup.

## Rollback

Binary rollback to 1.67.70 (`fce1691735f5`). No schema change.

- A 1.67.70 server ignores `frameDeflate` and `history`, so a 1.67.71 phone gets text frames and the full Stats ring, as before.
- The `task-stuck:<id>` rows in `personal_meta` are keys 1.67.70 does not read.
- A 1.67.71 phone on a 1.67.70 server keeps working: the preconnect GETs a route 1.67.70 serves, and the ticket and descriptor are the same calls.

## Gate evidence

<!-- gate-evidence:begin sha=3d49f30fae771b465d507907685f7ba87b4b9b2a release=3d49f30fae77 json-sha256=1b5ace28c5b0c678ec664841ca40885bec4a2a34ed9213ed8231cbd8e2d14b2b result=PASS -->

- server-tests: PASS, exit 0
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, exit 0
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: PASS, exit 0
- parity: PASS, exit 0
- release-tools: PASS, exit 0
- not run by any gate: apps/server/src/socketFrames.integration.test.ts
- not run by any gate: packages/shared/src/socketFrameDeflate.test.ts
- not run by any gate: scripts/personal/linux/dev-team-tools/tests/throwaway-stop.test.mjs

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 3714 s wall, 3856 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 7800 MB, swap growth 4480 MB, peak load 34
  preflight            guards   start    0 s     17 s   1 job  PASS  |#
  server-tests         whole    start  430 s   1389 s   4 jobs PASS  |       ######################
  server-tsc           whole    start  912 s     61 s   1 job  PASS  |               #
  web-tests            whole    start 1493 s    196 s   1 job  PASS  |                        ###
  web-tsc              whole    start  973 s     36 s   1 job  PASS  |                #
  e2e                  whole    start   17 s    413 s   1 job  PASS  |#######
  personal-client      whole    start  811 s    101 s   1 job  PASS  |             ##
  hbots-mobile         whole    start 1689 s    129 s   1 job  PASS  |                           ##
  hbots-mobile-kotlin  whole    start   17 s    686 s   1 job  PASS  |###########
  parity               whole    start 1009 s     32 s   1 job  PASS  |                #
  release-tools        whole    start    0 s    796 s   1 job  PASS  |#############
  arm64 build (bg)     android  start 1818 s   1896 s   1 job  PASS  |                             ###############################
```

<!-- gate-timing:end -->
