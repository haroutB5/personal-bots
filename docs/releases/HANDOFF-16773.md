# 1.67.73: secrets masked everywhere a command reaches the phone, the 3G big-chat loop, 1.67.72 tidy-ups

Based on 1.67.72 (trunk `4c7fc40ebf`, live release `cfac6bf9e9ff`). Branch `opuser/hbots-16773`, built in worktree `_wt/hbots-slot-1`. **No migration** (schema unchanged, 165/165), so the release runner skips the backup. The server, `packages/contracts`, `packages/personal-client` and `apps/hbots-mobile` changed (no Kotlin), so this is a full release with the signed arm64 APK.

Built by Opuser for Opusito on Harout's instruction ("Start 1.67.73 now"; the bar: "implemented perfectly with no bugs at all... fully optimized to run smoothly and efficiently even with very slow internet 3g speeds.").

## What changed

**F5 redaction gaps, P1 (`44855322e5`, `packages/contracts`).** `hideSecretLikeRuns` (the live status line, progress notes) now also hides:

- `DB_PASSWORD=` and `GITHUB_TOKEN=`, where no word break follows the `_`
- any `NAME=value`, quoted or not
- `--password`, `--token`, `--secret` and `--client-secret` followed by a space or `=`
- Basic values under 40 characters, and Bearer values under 12
- `?key=` and `&access_token=` in links without a scheme
- JSON `"password"` fields
- `curl -u user:password`
- a link's `user:password@`

The new `maskCommandText` keeps a masked command readable (`[hidden] gh pr list`, `--token [hidden]`, `?key=[hidden]&q=1`, `https://[hidden]@host/r`). It is idempotent, and ordinary words ("Basic setup", "the bearer of bad news", "Rotate the token now") stay as they are.

**The redaction runs in one pass (`d5866c3850`, `packages/contracts`).** A review of the new patterns found that three of them rescanned a long run from each of its parts:

- the link's scheme
- a query name
- a `NAME=` name

So 20 KB of `a_` took up to 600 ms, on the phone's JS thread too. The scheme is now anchored and capped at 32 characters, a query name at 64, and a name is matched once (an atomic group made from a lookahead and a backreference). The secret word is checked by a lookbehind. The table below is unchanged and green.

**Everywhere else a command or tool input reaches the phone (`0733bef714`, `603e0ad1d6`).** These now go through `maskCommandText`:

- `personal-client`: the chat transcript's live work row and its command labels, thinking lines, subagent titles, tool step rows (and the delegation card that reuses them), approval card commands, task errors and every work record field.
- Phone: `TaskDetailScreen` masks the work record it shows. `WorkRecordCard` masks the record on the delegation card (`cardWorkRecord`). The card change went into `603e0ad1d6` (the snapshot abort commit) by mistake, through a broad `git add`. History was not rewritten.
- The server's work record writer already redacted secrets (`safe()`), so the phone's masking is a second layer.
- Not masked, by design: a task's result summary. It is the bot's own message, the same text the chat shows.

**The 3G big-chat reconnect loop (`1e44488ab5`, server).**

- **Measured.** On the 384 kbit/s, 200 ms link, the server writes a 2.13 MB reply into the socket in 140 ms, and the link then needs about 45 s to carry it. OkHttp pings every 30 s and fails the socket if the pong is not back by the next ping. The pong queues behind everything already sent, so:
  - a reply under about 30 s of link time is safe;
  - one of 30 to 60 s fails only when a ping lands early in it (the 1.67.72 baseline's 45 s reply passed because its ping fell 19.6 s in);
  - one over 60 s always fails, and each new socket downloads the tail again.
- **Fix.** On phone sockets (`frameParts`), the server writes an unasked-for empty pong frame (`0x8A 0x00`, allowed by RFC 6455) straight to the connection between frames, once 32 KB have gone out since the last one. OkHttp counts any pong, so a busy link always has a pong a few seconds behind the data. An idle link still answers each ping as before, so a dead link is found as fast as before. Plain and web sockets are unchanged. Kill switch `PB_PERF_OFF=socket-busy-pong`.
- **Why not the alternatives.** A byte cap on the tail already exists (the bounded snapshot), and a reopened 3 MB chat downloads only about 290 to 380 KB. The loop is a single live reply too big for the link. Turning off OkHttp's ping for the chat socket needs a per-URL client builder, and React Native applies one builder to every WebSocket.

**The Android build rebuilds the JS bundle every time (`e38e353c7a`, `apps/hbots-mobile/scripts/android-prepare.sh`).** Since Faster releases (22 Nov), a build keeps `android/` and its Gradle outputs. React Native's `createBundleReleaseJsAndAssets` task watches only files under `apps/hbots-mobile`, and not `node_modules`. So a change only in `packages/contracts` or `packages/personal-client` left the task UP-TO-DATE, and the APK packed the previous build's JS.

- **How it was found.** The arm64 APK for `d5866c3850` came out byte-identical to the one for `3a36ef36f7` (sha256 `beea26e7…`). Neither it nor the x86 QA APK had the one-pass patterns in its bundle.
- **The fix.** The shared Gradle flags that both the release build and the verify skill's QA build use now rerun that task (`--rerun`). `android-prepare.test.ts` checks this: red on the old script, green with the fix.
- **The live releases look unaffected.** In 1.67.71 and 1.67.72 the last commit under `apps/hbots-mobile` came after the last one under `packages/`, so the final build rebundled. This is not proven byte for byte.

**The 1.67.72 P2 follow-ups.**

- **`watchdog.stop()` in a finally (`c9ae91a950`).** `untilSocketEnds` races the socket's end against the watchdog and stops the watchdog in a `finally`, so a rejected close no longer leaves a watchdog probing a dead session. The tests now count timers right after `stop()`, which kills the mutant that survived 1.67.72 (no `clearTimeout` loop).
- **The snapshot request honours leaving the chat (`603e0ad1d6`).** The loader passes its fiber's abort signal down (the thread state's idle TTL is 0, so leaving the chat interrupts it at once). Leaving aborts the request the loader started, or the press prefetch it took over. An open that is already left sends nothing. A `[perf] snapshot-http status … progress-events N` log line counts the body's progress events, so the emulator shows whether RN fires `onprogress` for blob bodies (see 3G).
- **Stale live line after a failed engine read (`745ec96a0e`).** One or two failed reads in a row (up to about 10 s) keep the lines, as before. The third clears them with one upsert, and they come back on the first good read.
- **Idle probe and ping cadence: not changed.** The "Dead link: offline line shown" budget is 7.53 s, and the 5 s probe plus its 4 s answer window already use most of it. A slower idle cadence would break that budget, so this stays a follow-up that needs a budget decision.

**Item 6 (revert `ba228c6cd5`): left out.** The revert changes `gateScope.mjs`, and `select-flows.test.mjs` reads it, so the new read-name rule adds that test. The gate plan would then have 17 release-tools test files against the installed plan's 16, and the seal refuses the release, as in 1.67.56 and in `08e41d9d0e` for 1.67.72. This release's own diff touches neither `fake-claude/`, nor the verify skill, nor `gateScope.mjs`. The revert can ship alone, together with an installed plan that expects 17.

## Known and left for later

- **HTTP downloads that share the link are not covered by the busy pong.** It paces only the socket's own frames. A big `/bounded` snapshot download or an attachment on the same 3G link still delays the socket's pongs. The snapshot's byte cap keeps that short.
- **An intermediary that ends the WebSocket itself** (a proxy that answers pings on its own) would absorb the server's pongs. The QA quick tunnel passed them through (see 3G); the live path was not measured.
- **The watchdog's 120 s cap still holds.** A single probe answer later than 120 s, behind data that keeps arriving, still replaces the socket.
- **Below about 100 kbit/s** a busy socket can still be called dead by the watchdog's 4 s rule (unchanged from 1.67.72).
- **The link is never idle while the app is open** (5 s probe and ping, as in 1.67.72). See the cadence item above.
- **`stall.noticed_s` is a flaky budget.** It passed in the 3-run checks, and was over by 0.16 s in a 6-run check, while 1.67.72 was within. See 3G: its spread (4 to 9.4 s) straddles the budget in both versions.
- **The result summary in task detail is not masked**, by design (see above).
- **Native static check.** As before, this laptop has no ktlint or detekt. No Kotlin changed.
- **The bundle rerun costs time.** A warm arm64 build now takes 136 s, against 87 s when the bundle was skipped. The x86 QA build takes 125 s. A narrower stamp (rebundle only when files outside the app change) would also have to cover the root lockfile and `node_modules`, so it is left for later.
- **A contracts golden test fails, unrelated to this release.** `personalV1Wire` (OrchestrationThreadShell) fails in this checkout. The release diff touches none of its files or that schema, and no gate runs it.
- **The device hub's emulator** (`FindX9Pro-QA17`, not started by me) and its Gradle 9.9.2 daemon ran during parts of the QA and added load. I left both alone.

## Release notes for the phone

Commands, keys and passwords are now hidden in a chat's live work row, in progress notes and in a task's work record, not only in the status line. On a slow connection, a chat with very big replies no longer drops and reconnects in a loop while they download, and leaving a chat stops its download at once. A bot's live line no longer goes blank after one failed read.

## Verification

**Gates on `e38e353c7a0e` (the release): all PASS** in 962 s wall (block below). The arm64 build ran beside them and passed in 136 s, and its bundle has the one-pass patterns. hbots-mobile-kotlin and release-tools were skipped by scope, because no input of theirs changed.

| Gate            | Result                                      |
| --------------- | ------------------------------------------- |
| server-tests    | 392 files selected, 6130 passed, 3 skipped  |
| web-tests       | 3066 passed                                 |
| personal-client | 1042 passed                                 |
| hbots-mobile    | lint, typecheck and 2172 tests in 199 files |
| e2e             | 12 of 12 journeys                           |
| others          | parity, server-tsc and web-tsc              |

**Earlier gate runs on this branch.**

- **`7c91fcec2f4c` failed one test.** It was my new busy-pong integration test. It assumed the getConfig reply was over 96 KB (167 KB when run alone), but on the loaded gate machine it was 97 KB. `3a36ef36f7` counts the parts that actually came instead, and the test still fails with `sendPong()` removed.
- **`3a36ef36f78f` and `d5866c3850c1` passed in full** (2343 s and 1027 s). Both of `d5866c3850c1`'s APKs turned out to hold `3a36`'s JS, which led to `e38e353c7a`.
- **Load.** The machine was heavily loaded during these runs (peak load 50.9 on `3a36`, 19.4 on the release): the emulator proofs, the 14 flows and an emulator started by the device hub ran at the same time.

**The redaction table (item 1).** `apps/server/src/personal/secretRedaction.test.ts` has 20 leak rows. Each is checked 4 ways: `hideSecretLikeRuns`, the live status line, a progress note (from thinking and from a tool title) and the transcript work row (`maskCommandText`). There are also 9 plain-word rows, a readable-command check and an idempotence check.

- **Red before the fix** (`qa/hbots-16773/redaction/red.log`): 72 of 91 failed. 17 of the 20 rows leaked in every way, and "a link with user and password" leaked in 3 of the 4. Only `GH_TOKEN=ghp_…` (the key shape was already known) and `--token=` were already hidden.
- **Green after** (`green.log`): 102 of 102, with `liveStatusLine.test.ts`. On `d5866c3850`, with the 7 one-pass rows added: 109 of 109.

| Shape                                                                  | Before                | After  |
| ---------------------------------------------------------------------- | --------------------- | ------ |
| `DB_PASSWORD=`, `GITHUB_TOKEN=`                                        | leaked                | hidden |
| any `NAME=value`, quoted or not                                        | leaked                | hidden |
| `--password` / `--token` / `--secret` / `--client-secret` then a space | leaked                | hidden |
| `--token=value`                                                        | hidden                | hidden |
| Basic under 40 characters, Bearer under 12                             | leaked                | hidden |
| `?key=`, `&access_token=` in a link with no scheme                     | leaked                | hidden |
| JSON `"password"` field                                                | leaked                | hidden |
| `curl -u user:password`                                                | leaked                | hidden |
| `https://user:password@host`                                           | leaked (3 of 4 paths) | hidden |
| `GH_TOKEN=ghp_…`                                                       | hidden                | hidden |

**One test per follow-up.**

| Follow-up                      | Test                                                                                                                                                                                                                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Redaction (P1)                 | `secretRedaction.test.ts` (red 72, green 102/102 with `liveStatusLine.test.ts`; 109/109 with the one-pass rows, whose old patterns ran past 900 s); contracts `personalProgressNote.test` 15/15                                                                                                                                 |
| Masking on the phone           | `personal-client`: `liveWork.test`, `taskPresentation.test`, `toolApprovalCards.test`, `chatFeed.test` (1042/1042); mobile `WorkRecordCard.test`                                                                                                                                                                                |
| Busy pong                      | `socketBusyPong.test.ts` 6/6 (pongs between parts only, byte counting, none after close, only on `frameParts`, kill switch); `socketFrames.integration.test.ts` on a real server and `ws` client (a pong between each two parts; none without parts or with the switch). With `sendPong()` removed, the integration test fails. |
| `watchdog.stop()` in a finally | `socketWatchdog.test` 13/13; both mutants fail it (no `finally`, and the 1.67.72 survivor, no `clearTimeout` loop) (`qa/hbots-16773/p2/watchdog-mutants.log`)                                                                                                                                                                   |
| Snapshot abort                 | `threadSnapshotLoader.test` 27/27: leaving aborts the request with no timers left, leaving aborts the press's request, an open already left sends nothing, the progress-events line. Dropping the signal fails 2 tests and not cancelling the press's request fails 1 (`p2/snapshot-abort-mutants.log`).                        |
| Stale live line                | `PersonalTaskService.test` "a live line survives one or two failed engine reads, then clears…"; the 1.67.72 shape (always keep) fails it (`p2/stale-line-mutant.log`)                                                                                                                                                           |

## 3G (emulator through a phone-side slow-3G link)

The link is `scripts/personal/perf/android3g/phone3g.py` (the brief's `slow3g-proxy.py`), set as the AVD's global `http_proxy`: 384 kbit/s and 200 ms each way, with one FIFO in each direction for every connection. The screen is 1080x2355 at density 480 (360x785 at DPR 3), in Night mode. The harness is `qa/hbots-16773/proof/` (QA only), with a throwaway server of the release under test behind a quick tunnel.

**The big-chat proof (item 3).**

- **Setup.**
  - The bot fills one chat at full speed with 8 replies of 360 KB (3 MB of recent messages, about 2.3 MB on the wire).
  - The phone is then cold-started on 3G and toggled through airplane mode, and the proof waits for a socket that has been stable for 45 s.
  - **Reopen leg:** open the chat, wait for the newest reply's tail ("BIGREPLY f8 done"), then watch for 70 s after the link goes quiet.
  - **Live leg:** one reply calibrated to about 62 s of link time (more than two 30 s pings), then 70 s of watching.

| Run                                                                                                                                      | Reopen leg: tail, drops                                      | Live leg: reply size and link time | Live leg: shown, drops                                    | Pongs down (live) | Frames sent (live)                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------- | --------------------------------------------------------- | ----------------- | ----------------------------------------------------- |
| **1.67.73, the release** (`proof/ev-final/ping30-bigchat-20261129T194826Z`, PASS, release `e38e353c7a0e`, bundle rebuilt)                | 0.0 s (279.8 KB `/bounded`, 32 progress events), **0 drops** | 3860 KB, about 62 s                | **69.3 s, 0 drops**                                       | 92 for 11 pings   | 2.96 MB, once                                         |
| 1.67.73, first fix run (`proof/ev-fix/ping30-bigchat-20261129T173001Z`, PASS, release `7c91fcec2f4c`)                                    | 0.0 s (279.8 KB `/bounded`), **0 drops**                     | 3799 KB, about 62 s                | **79.2 s, 0 drops**                                       | 91 for 11 pings   | 2.92 MB, once                                         |
| **Same APK, kill switch `PB_PERF_OFF=socket-busy-pong`** (`proof/ev-killswitch/ping30-bigchat-20261129T175356Z`, release `3a36ef36f78f`) | 0.1 s (279.8 KB), 1 drop at 103 s (see below)                | 3865 KB, about 62 s                | **never in 300 s, 3 drops** (82, 201 and 320 s)           | 4 for 4 pings     | 18.8 MB, again and again (9.5 MB on the phone's wire) |
| 1.67.72, baseline (`proof/ev-baseline/ping30-bigchat-20261129T170322Z`, release `cfac6bf9e9ff`)                                          | 0.0 s, 1 drop at 19 s (airplane-mode linger)                 | 2812 KB, about 45 s                | 58.9 s, 0 drops: its ping fell 19.6 s in, the lucky phase | 11 for 11 pings   | 2.17 MB                                               |

- **What the fix does on the wire.** With the busy pong, the phone got a pong about every 32 KB of reply (91 in the 62 s reply), and OkHttp's 30 s ping never found itself without one. Without it, each socket died 30 to 60 s into the reply. The new socket fetched the tail again behind the reply still queued on the link, and the reply never showed. This is the 1.67.72 handoff's "backlog of more than about 1.4 MB" limit, now closed for the socket's own frames.
- **The 2 MB chat reopened.** All three runs showed the newest reply at once. The bounded snapshot sends only the newest turn (280 KB of a 3 MB chat, with "Load earlier messages"), so a reopen never queues a big backlog.
- **The kill-switch run's reopen drop at 103 s** is not the loop. That socket and the HTTP connection beside it closed in the same 0.1 s (`phone-conns.json`, 312.1 s), with nothing big in flight. The loop's drops close only the socket. It looks like the emulator's network change after the airplane-mode toggle, like the 1.67.72 baseline's drop at 19 s. The fix run had no such close.
- **Onprogress for blob bodies (P2).** RN on Android fires it. The kill-switch run's logcat has `[perf] snapshot-http status 200 ms 6903 progress-events 32` for the 280 KB snapshot, so the stall timeout's progress signal works on the phone. The release run logged `progress-events 32` too, and the fix run predates the logcat capture.
- **1.67.72's second baseline** (62 s reply, `ev-baseline/ping30-bigchat-20261129T171921Z`) stopped before the big chat: its calibration message never reached the bot while a Gradle build and a second emulator held the machine (2.6 GB free). Its F5 part is the 1.67.72 column below. The kill-switch run on the 1.67.73 APK replaces it as the "before".

**F5 and the masking on the emulator (item 2).** The fake Claude's Developer step runs a Bash command `GH_TOKEN=<key> ./gradlew assembleRelease # /home/qa/secret/path`, with a description that holds the key and `https://qa:pw@ci.example.com/job/42`. The key is built at run time. It also writes a work record with `GH_TOKEN=<key>`, `https://qa:<pw>@…`, `curl -u admin:<pw>` and `mysql --password <pw>`, where the password is random per run.

| Where                    | 1.67.72 (`ev-baseline/ping30-bigchat-20261129T171921Z`)            | 1.67.73 (`ev-final/ping30-bigchat-20261129T194826Z`, release `e38e353c7a0e`; `ev-fix/…173001Z` on `7c91` read the same) |
| ------------------------ | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Tasks, Developer row     | "Running: build APK with [hidden] on ci.example.com"               | same                                                                                                                    |
| Task detail, work record | `mysql --password <pw> -u root`, `curl -u admin:<pw> …` (**leak**) | `mysql --password [hidden] -u root`, `curl -u [hidden] https://x.example`, "Deploy ran with [hidden] on staging"        |
| Chat header              | "Working · Running: build APK with [hidden] on ci.example.com"     | same                                                                                                                    |
| Transcript live work row | `GH_TOKEN=<key> ./gradlew …` (**leak**)                            | `[hidden] ./gradlew assembleRelease # /home/qa/secret/path`                                                             |
| Verdict                  | FAIL (key in the transcript, password in task detail)              | **PASS**: no key, password or `qa:pw` anywhere                                                                          |

The 1.67.73 work row still shows `./gradlew` and the path (`chat_transcript_leaks_preexisting`): a command's words and paths are not secrets, and the owner's own chat shows them on purpose. After each run, the raw key was scrubbed from the provider logs in the evidence. A `d5866c3850c1` run, made on that build's stale JS, also passed (`ev-d5866c-stalejs/`) and is kept only for the record.

**The 19 android3g budgets: all 19 within on `e38e353c7a0e`, the release.** `run-android3g.sh`, 3 runs, seed 40, phone-side link, with the machine quiet (load 2.9 at the start, the emulator free). The 1.67.72 APK ran straight after it, under the same conditions, as the A/B control. It also passed 19 of 19.

| Metric                       | 1.67.72 (control) | 1.67.73 median (min to max) | Budget |
| ---------------------------- | ----------------- | --------------------------- | ------ |
| `cold.usable_s`              | 2.05              | 2.05 (2.03-2.3)             | 2.66   |
| `cold.live_s`                | 2.92              | 2.78 (2.75-3.05)            | 4.16   |
| `cold.synced_s`              | 4.54              | 4.42 (3.29-4.7)             | 6.36   |
| `cold.down_kb`               | 19.0              | 19.0 (14.1-19.0)            | 24.9   |
| `cold.update_check_s`        | 2.1               | 2.17 (2.13-2.21)            | 2.79   |
| `warm.usable_s`              | 0.52              | 0.49 (0.36-0.53)            | 0.75   |
| `warm.live_s`                | 0.75              | 0.71 (0.6-0.94)             | 1.13   |
| `warm.down_kb`               | 12.9              | 12.9 (12.9-12.9)            | 18.19  |
| `chat_open.shown_s`          | 0.51              | 0.5 (0.5-0.68)              | 0.81   |
| `chat_open.synced_s`         | 0.42              | 0.42 (0.41-0.46)            | 0.6    |
| `chat_open.down_kb`          | 7.6               | 7.6 (7.5-7.6)               | 12.36  |
| `send.echo_s`                | 0.04              | 0.05 (0.05-0.3)             | 0.16   |
| `send.first_words_s`         | 1.03              | 1.05 (1.02-1.05)            | 1.34   |
| `computer.tabs_s`            | 0.98              | 0.97 (0.97-0.98)            | 1.26   |
| `computer.stats_live_s`      | 0.91              | 0.93 (0.91-2.83)            | 2.34   |
| `computer.stream_kb_at_live` | 1.4               | 1.4 (0.8-1.8)               | 5.76   |
| `tasks.shown_s`              | 0.96              | 0.97 (0.96-0.97)            | 1.26   |
| `stall.noticed_s`            | 4.86              | 7.31 (4.44-9.27)            | 7.53   |
| `stall.back_s`               | 2.56              | 2.66 (2.28-2.75)            | 3.11   |

The budget is checked on each metric's median. Evidence: `qa/hbots-16773/3g/ab2-16773/3g-20261129T200345Z`; control `3g/ab2-16772/3g-20261129T200852Z`.

- **`stall.noticed_s` is close to its budget (7.31 s against 7.53 s).** It depends on where the 5 s probe falls against the moment the link stalls, so each run lands between 4 and 9 s, in both versions:
  - 1.67.73: 6.94, 4.94, 8.75 and 7.31, 4.44, 9.27
  - 1.67.72: 7.22, 4.01, 8.72; 7.67, 4.41, 4.86; and 6.57, 4.51, 4.35

  With 3 runs, the median follows that luck. Nothing in 1.67.73 changes the stall path: `untilSocketEnds` only moves `watchdog.stop()` into a `finally`.

**A 6-run check of both versions, on a quiet machine:**

| Version                                      | Runs                               | Median   | Verdict        |
| -------------------------------------------- | ---------------------------------- | -------- | -------------- |
| 1.67.73 (`3g/ab3-16773/3g-20261129T201434Z`) | 7.89, 4.36, 9.3, 6.24, 7.7, 7.67   | **7.69** | over by 0.16 s |
| 1.67.72 (`3g/ab3-16772/3g-20261129T202607Z`) | 7.61, 4.15, 8.86, 6.51, 6.94, 6.74 | 6.84     | within         |

- **Over all runs**, 1.67.73's median is 7.49 s (12 runs) and 1.67.72's is 6.57 s (15). A permutation test gives p = 0.10, so no regression is shown, but none is ruled out either.
- **Run by run, the two versions match.** Run 1 is about 7 s in both and run 2 about 4.4 s. The gap comes from run 3, where 1.67.72 twice landed in the low phase, and from runs 5 and 6.
- **The budget sits inside its own noise.** A probe goes out about every 5.4 s, and the offline line shows 4 s after the first probe that goes unanswered. So a 3-run median of 1.67.72 itself lands over 7.53 s about a quarter of the time. Whether to widen the budget or run more runs is a decision for Harout.
- **In both versions, `chat_open` fails in runs 4 to 6.** That is the harness, not the app: it waits for the seeded last message, and by then each run's `send` has added newer turns below it. So the 6-run files show 3 or 4 over, of which only `stall.noticed_s` counts.
- **An earlier quiet A/B, on `d5866c3850c1`**, also passed 19 of 19 for both versions (`3g/ab-16773/3g-20261129T190814Z`, `3g/ab-16772/3g-20261129T191333Z`). But that APK held `3a36`'s JS (see the bundle fix).
- **Two earlier runs, on `3a36ef36f78f`, were over budget** (13 over, then 10 over). For example, `send.first_words_s` was 5.1 s and `stall.noticed_s` 14.88 s. Both ran while the gates and a device-hub emulator loaded the machine (5-minute load 18 to 26). A 1.67.72 control straight after, at load 13, passed 19 of 19.
- **That led to a review that found three quadratic patterns in the new redaction**, fixed in `d5866c3850`. A 20 KB run of `a_` took 371 to 600 ms, and 32 KB of `token_` took 500 ms. The fixed patterns take one pass, and a 64 KB run of each shape now takes under 500 ms in a test. With the old patterns, that test did not finish in 900 s (`redaction/linear-before.log`, `linear-after.log`).
- **The cause of the slow runs is not established.** The quiet A/B shows 1.67.73 level with 1.67.72. The 3G journeys send no long runs like that, so load is the likelier cause, but I cannot rule out that the patterns played a part.

## Emulator QA (all 14 flows)

- **Release QA on the release: 14/14 PASS in 310 s** (flows 263 s). `verify.sh` ran all 14 flows (no `--tier`, no `--emulator-apk`) with `VERIFY_RELEASE=e38e353c7a0e`. It used the x86_64 QA APK of `e38e353c7a0e` (sha256 `9db33177895fa537…`, signed with a throwaway key), whose bundle has the one-pass patterns. Evidence: `qa/hbots-16773/emulator/hbots-16773-release-qa-e38e-20261129T194312Z`. Earlier runs: `3a36ef36f78f` passed 14/14 in 497 s (`hbots-16773-release-qa-20261129T180835Z`), and `d5866c3850c1` passed 14/14 in 327 s, but on `3a36`'s JS (`…-release-qa-final-20261129T191932Z`).
- Flow 8 found FATAL 0 and JS errors 0. Flow 5 showed Developer "Working · …" on the Tasks tab, and flow 10 showed the approval card's command.

## Migration

None (165 before and after). The runner skips the backup.

## Rollback

Binary rollback to 1.67.72 (`cfac6bf9e9ff`). No schema change.

- A 1.67.72 server sends no busy pongs. A 1.67.73 phone on it behaves as 1.67.72 did: a live reply over about 30 s of link time can drop the socket.
- A 1.67.72 phone on a 1.67.73 server asks for `frameParts`, so it gets the busy pongs. OkHttp ignores unasked-for pongs except as a sign of life, which is the fix.
- The masking runs on the phone and in `packages/contracts`, so a 1.67.72 phone keeps the old rows on either server. The server's own `liveStatusLine` uses the wider redaction from 1.67.73 on.

## Gate evidence

<!-- gate-evidence:begin sha=caa5fe3ab29657c4f964342070a23ec395e6aa3c release=caa5fe3ab296 json-sha256=fe76d0babb707561388e338cbe2847d9df37d8f7e578c296e5a25dc2612fd8a6 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/integration/transferBudgetV2.integration.test.ts, apps/server/src/mcp/toolkits/personal/routineHandlers.test.ts, apps/server/src/mcp/toolkits/personal/tools.ts, apps/server/src/orchestration-v2/SettledTextOnly.test.ts, ...; selected 469 test files
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, exit 0
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner
- not run by any gate: apps/server/integration/transferBudgetV2.integration.test.ts
- not run by any gate: packages/client-runtime/src/state/threads-sync.test.ts
- not run by any gate: scripts/personal/testing/fake-claude/cli.test.mjs

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 1148 s wall, 1729 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 10290 MB, swap growth 0 MB, peak load 26.1
  preflight            guards   start    0 s     11 s   1 job  PASS  |#
  server-tests         selected start   11 s    838 s  12 jobs PASS  | ############################################
  server-tsc           whole    start    0 s     39 s   1 job  PASS  |##
  web-tests            whole    start  694 s    148 s   1 job  PASS  |                                    ########
  web-tsc              whole    start  425 s    164 s   1 job  PASS  |                      #########
  e2e                  whole    start   11 s    346 s   1 job  PASS  | ##################
  personal-client      whole    start  357 s     67 s   1 job  PASS  |                   ###
  hbots-mobile         whole    start  842 s    101 s   1 job  PASS  |                                            #####
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start  589 s     15 s   1 job  PASS  |                               #
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  943 s    205 s   1 job  PASS  |                                                 ###########
```

<!-- gate-timing:end -->
