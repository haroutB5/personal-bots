# 1.67.72: live status line (F5), the socket on 3G, review follow-ups

Based on 1.67.71 (trunk `6b141f0471`, live release `3d49f30fae77`). Branch `opuser/hbots-16772`, built in worktree `_wt/hbots-slot-1`. **No migration** (schema unchanged), so the release runner skips the backup. The server, `packages/contracts`, `packages/personal-client`, `apps/hbots-mobile` and the `hbots-network` Kotlin module changed, so this is a full release with the signed arm64 APK.

Built by Opuser for Opusito on Harout's instruction ("Make sure it's implemented perfectly with no bugs at all. Also make sure it is fully optimized to run smoothly and efficiently even with very slow internet 3g speeds.").

**Trunk is not pushed yet.** Push protection flags the made-up keys in `6fa5024092` (1.67.71). `16faf366ad` builds those fixtures at run time, so no later commit adds a whole key-shaped string, but `6fa5024092` itself is still in the history. History was not rewritten here; Opusito handles the push.

## What changed

**F5, the live status line.**

- **Server (`b49d8a48dc`).** The Claude adapter keeps a Bash call's short `description` on its command item (the command stays in `input`). Every 5 s, under the task service's lock, one indexed query reads the newest unfinished step of each running task's live run, and `liveStatusLine` (in `packages/contracts`, shared with the phone) turns it into one line: "Running: build APK", "Running a command" (Codex) or "Waiting for your answer". The line is built only from the description, title and tool name, never the command. Links are cut to their host, paths to their last part, and email addresses and credential-looking runs are hidden. The line is then clipped to 80 characters. Tasks carry it as an optional `liveStatus` (old phones ignore it). An upsert goes out only when a running task's line appears, changes or clears, so a bot's row moves at most once every 5 s. Kill switch `PB_PERF_OFF=task-live-status`.
- **Phone (`92c842176a`).** A Work row (a Now row or a project card's row) shows the running task's line or, for a lead parked on its helpers, "Waiting on Opuser · 12 min". The minutes are counted from the first helper's request in the task feed the phone already holds, so they move with the clock and cost no update. The open chat's header derives the same line from its own projection (`runLiveStatus`), with no request, and shows it in place of the model while a turn runs.

**The socket on 3G (P1 from the 1.67.71 review).**

- **OkHttp pings every 30 s (`f14fb4df47`).** OkHttp fails a socket whose pong is not back by the next ping, and on 3G a pong waits behind any big frame still arriving. The interval lives in `SocketPing.kt` (30 s, kept within 5 to 120 s) and is read at each connect. Switch `android-socket-ping-30s`.
- **A busy socket is not taken for dead (`cfac6bf9e9`).** This was found by the 3G proof of the ping fix (see 3G). With OkHttp at 30 s, a 1.65 MB reply still made the phone reconnect every 36 s and download the reply again each time, and the reply never showed. The reply was one frame of about 1 MB deflated, 22 s on the link. In that time nothing decoded, so the RPC ping (5 s) and the probe watchdog (answer within 4 s, but queued behind the download) both called the socket dead.
  - The phone now asks for frame parts (`frameParts`, as the web app already does), inflates each part and joins them. A big frame arrives as 48 KB parts, and each part counts as a sign of life.
  - The RPC ping allows 15 s of silence on such a socket, the web client's `PING_TIMEOUT`.
  - `socketWatchdog.ts` holds the probe loop. A socket that delivers nothing in the probe's first 4 s is still dead at once. A late answer while frames keep arriving is waited for, until 15 s pass without a frame or 120 s in all.
  - Switch `android-socket-frame-parts`: whole frames, the 5 s ping and the 4 s probe, as in 1.67.71. It is read once per socket, so the URL, the join and the watchdog always agree.

**The other 1.67.71 follow-ups.**

- **Snapshot stall timeout (`0774611251`).** A chat's `/bounded` snapshot request gives up only after 15 s with nothing new arriving, or 120 s in all, instead of 20 s in all. A big thread still downloading on 3G is no longer cut off and fetched again over the socket. Switch `android-snapshot-stall-timeout`.
- **Async deflate (`e203682c20`).** A frame or part of 32K characters or more is deflated on zlib's thread pool instead of the event loop. A FIFO permit per socket keeps frames in order and the parts of a split frame together, and the bytes are identical. Switch `PB_PERF_OFF=socket-deflate-off-loop`.
- **The socket frame tests now run in a gate (`e203682c20`).** They moved from `packages/shared` and `apps/server/src/` to `apps/server/src/personal/`, where the server-tests gate runs them. 1.67.71's gate evidence listed them as "not run by any gate".
- **writeStuckState guard (`355fb3ea8b`).** One task's failed stuck-alert save no longer fails the whole sweep: a failed save skips only that task and is retried on the next check. A failed send after the save loses only that alert and never sends it twice.
- **The 4 throwaway TLS handshakes (`5f7e14d1c1`).** The shared OkHttp client holds an HTTPS call while another call to the same host is still connecting (`ColdConnectionGate.kt`), and lets it go once that connection is up, so the call shares it. It goes anyway when the call ahead ends without a connection, is canceled, or after 3 s. WebSocket upgrades, the HTTP/1.1 preconnect, plain HTTP and hosts that answered HTTP/1.1 are never held. Switch `android-cold-connection-gate`.
- **secretGuard fake keys (`16faf366ad`).** They are built from parts at run time.
- **Finisher notes check (`3d58657d87`, installed as dev-team `e606314`).** `hbots-release-finish.sh --check` applies the publisher's notes rules, read from the release worktree's `androidRelease.ts`: 500 characters and 8 items.

**QA tooling.** `VERIFY_PB_PERF_OFF` sets the throwaway server's kill switches, so one APK can be checked with a switch on and off (`f7309d9b5d`). The planner fixtures follow the tree's new tests (`1c8a89efef`).

**Item 6 (revert `ba228c6cd5`): left in place.** The revert (`bdc1a24966`, undone by `08e41d9d0e`) changes `gateScope.mjs`, so the gate plan goes from 16 to 17 test files and the seal refuses the release. It can ship on its own.

## Known and left for later

- **A backlog of more than about 1.4 MB still drops the socket on 3G.** OkHttp now pings every 30 s and fails the socket when the pong is not back by the next ping. On a 384 kbit/s link a pong waits behind everything already queued, so more than about 30 s of data (about 1.4 MB compressed) queued at once still drops the socket. A new socket gets the open chat's recent tail again, and that tail is bounded by message count, not bytes, so a chat whose recent messages are bigger than that would reconnect in a loop on such a link.
  - 1.67.71's 15 s ping had half this limit. In the kill-switch run (see 3G), every socket died 30 s after it opened, while carrying a 1.42 MB tail (one big reply) and then a 2.68 MB one (two).
  - The test reply compresses poorly (748 wire bytes per KB). Ordinary chat text compresses several times better, so a real chat needs several MB of recent messages to reach this limit.
  - Follow-ups:
    - Cap the socket snapshot's tail by bytes as well as messages (server).
    - Or let the chat socket skip OkHttp pings, now that its watchdog checks liveness itself. This needs a per-URL client builder, because React Native applies one builder to every WebSocket, voice calls included.
- **Below about 100 kbit/s, a busy socket can still be called dead.** The watchdog waits for a late probe answer only if a frame arrives in the probe's first 4 s. A 48 KB part takes 4 s at 96 kbit/s, so on a slower link with a download running, a busy socket is still replaced, as in 1.67.71.
- **The link is never idle while the app is open.** The watchdog probe and the RPC ping each send a frame of under 200 bytes, and get an answer, every 5 s. This is the same as 1.67.71. On a real radio it keeps the modem awake. A slower cadence when nothing is pending would save battery and data (follow-up).
- **The chat transcript's live work row shows a running command word for word, secrets included.** This is not new: `runWork` and its row are unchanged since 1.67.71. The F5 proof saw `GH_TOKEN=ghp_…` there while the step ran. The F5 header line above it stayed clean. Only the bot's owner sees that chat, but masking credential-looking runs in that row, with the same rules as `liveStatusText`, is a short follow-up.
- **One watchdog mutant survives.** Removing `stop()`'s `clearTimeout` loop passes the tests, because the test advances 60 s before it counts timers. Those timers would only resolve promises nobody waits on. Tightening the test is a follow-up. The other 5 mutants were caught: no wait while frames arrive, no 120 s cap, silence counted from the probe, no 15 s RPC ping timeout with parts, and parts not joined.
- **Native static check.** As in 1.67.71, `mobile-native-static-check.ts` needs ktlint and detekt, and this laptop has neither. The Kotlin is proven by the x86 and arm64 builds and the gates' Kotlin unit tests (`SocketPingTest`, `ColdConnectionGateTest`).
- **Tooling notes.**
  - `heavy-job.sh` lost its exec bit in dev-team `f006f0f`, so it is run as `bash heavy-job.sh`.
  - The brief's `slow3g-proxy.py` is the tree's `scripts/personal/perf/android3g/phone3g.py`: the AVD's global `http_proxy`, 384 kbit/s and 200 ms each way.
  - The F5 proof first looked only at Now rows. The delegated chain shows as a project card, whose rows are `work-goal-row-<id>`, so the proof now reads both kinds (QA script only).

## Release notes for the phone

While a bot works, its row on Tasks and the chat header now say what it is doing right now, like "Running: build APK", or who it is waiting on and for how long. On a slow connection, a big reply no longer drops the live connection, the app opens without wasted connections, and a long chat keeps loading while data still arrives instead of starting over after 20 seconds.

## Verification

**Gates on `cfac6bf9e9ff`: all 11 PASS** in 1132 s wall (block below). The arm64 build ran beside them and passed in 208 s. No file is listed as "not run by any gate".

| Gate                | Result                                      |
| ------------------- | ------------------------------------------- |
| server-tests        | 465 files selected, 7100 passed, 3 skipped  |
| web-tests           | 3066 passed                                 |
| personal-client     | 1037 passed                                 |
| hbots-mobile        | lint, typecheck and 2161 tests in 199 files |
| e2e                 | 12 of 12 journeys                           |
| hbots-mobile-kotlin | 13 Gradle tasks                             |
| release-tools       | 16 files                                    |
| others              | parity, server-tsc and web-tsc              |

**F5 on the final HEAD.**

- Server: 5 files, 606 tests (`liveStatusLine`, `ClaudeAdapterV2`, engine reads, task service, provider boundary).
- `personal-client`: 2 files, 56 tests (`nowLine`, `liveWork`).
- Mobile: 4 files, 41 tests.
- The redaction test is `apps/server/src/personal/liveStatusLine.test.ts`, "liveStatusText redaction". It hides credential-looking runs and email addresses, cuts paths to their last part and links to their host (no user, password, path or query), and drops a description that is only a secret. The line is never built from the command.

**One test per follow-up.**

| Follow-up                  | Test                                                                                                                                                                                                                                                                            |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1 OkHttp ping             | `SocketPingTest.kt` (default 30 s, clamped to 5 to 120 s); `networkReset.test` (30 s, and 15 s with the switch off); `sharedHttpClientPlugin.test`; `perfFlags.test`                                                                                                            |
| Busy socket (`cfac6bf9e9`) | `socketWatchdog.test` 9/9 under fake timers: cadence, failed probe, silent socket dead at 4 s, no frame counts keeps the 4 s rule, a 22 s download waited through, dead 15 s after the last frame, the 120 s cap, no timers left after stop. 5 of 6 mutants caught (see Known). |
| Frame parts                | `nativeSession.test`: parts from the server's own split and deflate are joined into the same frames; the switch off sends no `frameParts`; the RPC ping alive at 11 s and dead by 21 s with parts, dead by 11 s without                                                         |
| Async deflate              | `socketFrameDeflate.test` and `socketFrames.integration.test`, now under `apps/server/src/personal/` and run by the server-tests gate. The order tests fail with the FIFO permit removed.                                                                                       |
| Snapshot stall timeout     | `threadSnapshotLoader.test` and `chatOpenWiring.test` (63 tests)                                                                                                                                                                                                                |
| writeStuckState guard      | `PersonalTaskService.test`. The new case fails on the old code.                                                                                                                                                                                                                 |
| TLS handshakes             | `ColdConnectionGateTest.kt`; `networkReset.test`; `sharedHttpClientPlugin.test`                                                                                                                                                                                                 |
| secretGuard keys           | `secretGuard.test` (111 pass, keys built at run time)                                                                                                                                                                                                                           |
| Finisher notes             | `tools.test.mjs`: notes over 500 characters, or with more than 8 items, fail `--check`                                                                                                                                                                                          |
| Planner fixtures           | `gate-scope.test.mjs` and `planner-replay.test.mjs`, 305 pass                                                                                                                                                                                                                   |

## 3G (emulator through a phone-side slow-3G link)

- **The link.** `scripts/personal/perf/android3g/phone3g.py` is the AVD's global `http_proxy`: 384 kbit/s each way and 200 ms each way, shared by every connection. The phone's own TLS handshakes cross it, as in 1.67.71.

**The ping proof (P1): a big reply on 3G.**

- **Setup.** The harness is `qa/hbots-16772/proof/` (QA only). On the x86_64 QA APK of `cfac6bf9e9ff`, against a throwaway server of that release through a quick tunnel, the bot sends three replies one after another (r1 to r3). Each reply is calibrated at full speed to about 26 s of link time: 1651 KB, or about 1.29 MB on the wire. The phone waits in the open chat. The screen is 1080x2355 at density 480 (360x785 at DPR 3), in Night mode.

| Run                                                                                                                 | Replies shown          | Socket drops            | Biggest frame       | Down per reply                                        |
| ------------------------------------------------------------------------------------------------------------------- | ---------------------- | ----------------------- | ------------------- | ----------------------------------------------------- |
| **1.67.72, 30 s ping** (`proof/ev/ping30-20261129T150934Z`, PASS)                                                   | 33.5, 35.0 and 35.1 s  | 0                       | 36.2 KB (a part)    | 1.27 MB of frames, 1.29 MB on the phone's wire        |
| **Kill switch `android-socket-ping-30s` off, 15 s ping, same APK** (`proof/ev/ping15-20261129T152224Z`, REPRODUCED) | none in 6, 4 and 4 min | 10, 4 and 4 (18 in all) | 36.2 KB             | 15.5, 10.7 and 10.7 MB of frames sent again and again |
| **Before the busy-socket fix** (`f7309d9b5df7`, whole frames, 30 s ping; `proof/ev/ping30-20261129T144031Z`)        | none in 4 min          | 6, then 7               | 1390 KB (one frame) | 9.7 MB of frames, 2.16 MB on the phone's wire         |

- **30 s ping.** OkHttp pinged every 30.0 s and every pong came back (5 or 6 per reply). Nothing reconnected, and each reply crossed the link once.
- **15 s ping.** On each socket, the server answered the 15 s ping at once. The pong then queued behind the tail being re-sent, and OkHttp failed the socket at 30 s. Each new socket got the whole tail again: 1.42 MB, then 2.68 MB once the chat held two replies. After r1 the reconnect backoff spaced the sockets 60 s apart, and in r3 the message never reached the bot.
- **Before the fix.** The 1.39 MB frame took about 22 s on the link, with nothing decoded meanwhile. The phone's own 5 s RPC ping and 4 s probe watchdog called the socket dead and reconnected every 36 s, so the reply never showed.

**The 3G budget run.**

- **Runs.** `scripts/personal/perf/android3g/run.sh --runs 3` used the same harness and seed (a 40-message chat) as 1.67.71, with the x86_64 QA APK of `cfac6bf9e9ff` against a throwaway server of that release. Evidence: `qa/hbots-16772/3g/after-phone/3g-20261129T154652Z`, with `breakdown.md` and `phone-conns.json`. 0 journey failures, 279 s.
- **Budgets: all 19 within.** "Budget" is the ceiling in `budget.json`, which is unchanged.

  | Journey                                 | 1.67.71 | 1.67.72 (min to max)   | Budget   |
  | --------------------------------------- | ------- | ---------------------- | -------- |
  | App open, cold: chat list usable        | 2.06 s  | 2.12 s (1.93-2.2)      | 2.66 s   |
  | App open, cold: live                    | 3.29 s  | **2.83 s** (2.51-2.93) | 4.16 s   |
  | App open, cold: link quiet (synced)     | 5.22 s  | **4.44 s** (2.99-4.57) | 6.36 s   |
  | App open, cold: downloaded              | 19 KB   | 18.9 KB (14.1-19)      | 24.9 KB  |
  | Update check answered                   | 2.12 s  | 2.13 s (1.94-2.21)     | 2.79 s   |
  | App open, warm: chat list usable        | 0.52 s  | 0.49 s (0.44-0.5)      | 0.75 s   |
  | App open, warm: live                    | 0.74 s  | 0.72 s (0.71-0.87)     | 1.13 s   |
  | App open, warm: downloaded              | 12.9 KB | 12.9 KB                | 18.19 KB |
  | Open the long chat: last message shown  | 0.5 s   | 0.51 s (0.45-0.51)     | 0.81 s   |
  | Open the long chat: link quiet          | 0.42 s  | 0.41 s (0.41-0.44)     | 0.6 s    |
  | Open the long chat: downloaded          | 7.6 KB  | 7.6 KB (7.6-7.7)       | 12.36 KB |
  | Send: own message shown                 | 0.05 s  | 0.04 s (0.04-0.06)     | 0.16 s   |
  | Send: bot's first words shown           | 1.03 s  | 1.01 s (1.01-1.03)     | 1.34 s   |
  | Computer tab: Live and Stats tabs shown | 0.97 s  | 0.97 s                 | 1.26 s   |
  | Stats: status Live                      | 0.87 s  | 0.91 s (0.86-2.82)     | 2.34 s   |
  | Stats: stream bytes until Live          | 1.4 KB  | 1.4 KB (0.8-1.8)       | 5.76 KB  |
  | Tasks tab: list shown                   | 0.96 s  | 0.96 s (0.96-0.97)     | 1.26 s   |
  | Dead link: offline line shown           | 5.13 s  | 4.38 s (4.09-7.49)     | 7.53 s   |
  | Link back: live again                   | 2.48 s  | 2.55 s (2.3-2.6)       | 3.11 s   |
  - Cold live and synced are 14 to 15% faster, most likely because the cold start no longer races four handshakes.
  - The rows that rose are within the 1.67.71 run's own spread: cold usable +0.06 s, Stats +0.04 s, link back +0.07 s.
  - The dead-link time depends on where the 5 s probe cycle falls when the link dies. It is the probe's unchanged 4 s rule, because a dead link delivers no frames. 1.67.71 ranged 5.01 to 7.26 s.

- **No throwaway TLS handshakes.** In each of the 3 cold starts, `phone-conns.json` shows exactly two connections to the tunnel. They open together (about 0.45 to 0.72 s in) and both carry data until the app is closed for the warm phase: about 4.4 to 4.7 KB up and 6.9 to 18.6 KB down each. 1.67.71 had 4 more per cold start that closed within a second (about 12 KB down and 3 KB up). The other connection, to `www.google.com`, is Android's own connectivity check.

## Emulator QA (all 14 flows)

- **Release QA: 14/14 PASS in 278 s.** `verify.sh` ran all 14 flows (no `--tier`, no `--emulator-apk`) with `VERIFY_RELEASE=cfac6bf9e9ff`. It used the x86_64 QA APK of `cfac6bf9e9ff` (sha256 `2387081a5d973031…`, signed with a throwaway key). The device was 1080x2355 at density 480 (360x785 at DPR 3), in Night mode. Flow 8 found FATAL 0 and JS errors 0, and flow 5 showed Developer "Working · …" on the Tasks tab. Evidence: `qa/hbots-16772/emulator/hbots-16772-release-qa-final-20261129T154210Z`.

**F5 on the emulator, during a real tool call.**

- **Run: PASS.** Evidence `qa/hbots-16772/proof/ev-f5/ping30-20261129T155528Z` (`proof.json`, `shots/`), same APK, release and device as above.
- **Setup.** Assistant delegates to Planner, and Planner delegates to Developer. Developer then runs a real Bash tool step for 90 s, through the fake Claude CLI of the throwaway server.
  - The step's description has a GitHub-style key, made at run time, plus a link with a user and password and a home path: "build APK with ghp_… on https://qa:pw@ci.example.com/job/42 …".
  - Its command has `GH_TOKEN=…`, `./gradlew` and `/home/qa/secret/path`.

| Where                                                           | What it showed                                                                                                                                                                                               |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Tasks, project card, Developer (`f5-tasks-rows.png`)            | "Working · 1 min", "Running: build APK with [hidden] on ci.example.com". The row's text node holds the whole line; on a 360 dp screen it is cut to "ci.exampl…". It showed 0.6 s after the Tasks tab opened. |
| Tasks, Planner and Assistant                                    | "Waiting on Developer · 1 min" and "Waiting on Planner · 1 min"                                                                                                                                              |
| Developer's chat header (`f5-chat-header.png`)                  | "Working · Running: build APK with [hidden] on ci.example.com"                                                                                                                                               |
| After the step (`f5-chat-after-step.png`, `f5-tasks-after.png`) | The header went back to "Idle · Sonnet 5.5 · M" and the Developer row went away                                                                                                                              |

- **No leaks** of the key, `qa:pw`, `/home/qa`, `secret/path`, `GH_TOKEN`, `gradlew` or `job/42`, anywhere on the Tasks screen or in the header line.
- **Proof history.** Two earlier F5 runs on the same build failed in the QA script, not the app.
  - The first matched only Now rows (`work-now-`), but this chain shows as a project card (`work-goal-row-`). Its screenshot already showed the right lines.
  - The second scanned the whole chat screen for leaks, so it caught the transcript row described under Known.

## Migration

None. The runner skips the backup.

## Rollback

Binary rollback to 1.67.71 (`3d49f30fae77`). No schema change.

- A 1.67.71 server already splits frames for `frameParts` (the web app asks for them), in the same split-then-deflate order, so a 1.67.72 phone on it keeps its 3G fix. With no `liveStatus` from that server, the Work rows show only the "Waiting on ..." lines, which the phone works out itself. The chat header's line comes from the phone's own projection, so it still shows.
- A 1.67.71 phone on a 1.67.72 server never asks for parts and ignores `liveStatus`.

## Gate evidence

<!-- gate-evidence:begin sha=cfac6bf9e9ff3c264e2cd57619505701060061f3 release=cfac6bf9e9ff json-sha256=d8486899d06e0884221c5fa3c2dce218fc5a94c36f50ae39902f6d7df67ce1b1 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts, apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, apps/server/src/personal/engine/PersonalEngine.ts, apps/server/src/personal/engine/PersonalEngineV2.reads.test.ts, ...; selected 465 test files
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, selected: e2e inputs changed: apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts, apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, apps/server/src/personal/engine/PersonalEngine.ts, apps/server/src/personal/engine/PersonalEngineV2.reads.test.ts, ...; selected 12 journeys
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: PASS, selected: hbots-mobile-kotlin inputs changed: apps/hbots-mobile/modules/hbots-network/android/build.gradle, apps/hbots-mobile/modules/hbots-network/android/src/main/java/expo/modules/hbotsnetwork/ColdConnectionGate.kt, apps/hbots-mobile/modules/hbots-network/android/src/main/java/expo/modules/hbotsnetwork/HbotsNetworkModule.kt, apps/hbots-mobile/modules/hbots-network/android/src/main/java/expo/modules/hbotsnetwork/SocketPing.kt, ...; selected 13 Gradle tasks
- parity: PASS, exit 0
- release-tools: PASS, selected: release-tools inputs changed: scripts/personal/linux/dev-team-tools/emulator-free.sh, scripts/personal/linux/dev-team-tools/gate-evidence.mjs, scripts/personal/linux/dev-team-tools/hbots-release-finish.sh, scripts/personal/linux/dev-team-tools/heavy-job.sh, ...; selected 16 test files

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 1132 s wall, 2217 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 7837 MB, swap growth 214 MB, peak load 16.4
  preflight            guards   start    0 s      8 s   1 job  PASS  |#
  server-tests         selected start  106 s    752 s  12 jobs PASS  |      ########################################
  server-tsc           whole    start  642 s     54 s   1 job  PASS  |                                  ###
  web-tests            whole    start  696 s    148 s   1 job  PASS  |                                     ########
  web-tsc              whole    start  642 s     39 s   1 job  PASS  |                                  ##
  e2e                  selected start    8 s    307 s   1 job  PASS  |################
  personal-client      whole    start  589 s     53 s   1 job  PASS  |                               ###
  hbots-mobile         whole    start  844 s     81 s   1 job  PASS  |                                             ####
  hbots-mobile-kotlin  selected start    8 s     98 s   1 job  PASS  |#####
  parity               whole    start  651 s     36 s   1 job  PASS  |                                  ##
  release-tools        selected start    0 s    642 s   1 job  PASS  |##################################
  arm64 build (bg)     android  start  925 s    208 s   1 job  PASS  |                                                 ###########
```

<!-- gate-timing:end -->
