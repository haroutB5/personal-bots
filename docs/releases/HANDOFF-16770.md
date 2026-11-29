# 1.67.70: stuck-task alerts, laptop health, password guard, goals that wait on you

Based on 1.67.69 (trunk `7142b53d41`, live release `e2f8e3e7421b`). Branch `feat/hbots-1.67.70`, built in worktree `_wt/hbots-slot-2`. **No migration** (schema stays 165), so the release runner skips the backup (`--migration-before 165 --migration-after 165`). `packages/contracts`, `packages/shared`, `packages/personal-client`, `apps/hbots-mobile` and the `hbots-notify` Kotlin module changed, so this is a full release with the signed arm64 APK.

Built by Opuser for Opusito on Harout's instruction (29 Nov 2026: "Do all of them. Make sure it's implemented perfectly with no bugs at all. Also make sure it is fully optimized to run smoothly and efficiently even with very slow internet 3g speeds."). Item 5 (the live one-line status) is deferred to a follow-up, as the brief allowed ("ship 1-4 plus 6 ... leave 5 for a follow-up rather than rushing it"). Design below. Item 6 (the release-tools gate change) moves to 1.67.71, because it cannot ship in the same release as this one's QA fake fix (see What changed).

## What changed

- **F1, stuck-task alerts (`d33a277301`).** A running task with no new output for 20 minutes (`T3CODE_PERSONAL_STUCK_TASK_MINUTES`, `off` disables) gets an alert that reaches someone. The sweep looks at every running task each 30 s, server side. Output counts from the chat's newest items and from background command output files, so a gate that is still printing is never flagged; a wait on the owner or on another chat restarts the quiet spell. The alert is steered into the delegating lead's running turn, put first in its next turn, or wakes a lead parked on its children. With no lead that can act, Harout gets one push. At most one alert per threshold, three per attempt. The phone shows an amber "Maybe stuck · 25 min" on Work rows and task detail from a new optional `maybeStuckSince` field (old phones ignore it; it clears when output resumes).
- **F2, errors that name the real cause, and a laptop health check (`a29901c69b`, `849df1b282`).** A provider or start error caused by the laptop itself (systemctl SIGSEGV / exit 139, a full or read-only disk, an unreachable user manager) reads as plain words with a next step, via the shared `packages/shared/src/systemFailure.ts`. A cheap health check runs at start, every 5 minutes and on demand: `systemctl --user` answers, the data drive is writable, free disk, crashes of system programs in the last hour (kernel segfault lines and coredumps; SEGV, BUS, ILL, FPE), failed user units. A check that newly fails sends one notification (web push and a new FCM `system` kind) and shows a banner on the phone (Check again, Hide) that rides the existing 60 s update poll. Announced problems persist in `personal_meta`, so a restart does not repeat them. `GET /api/personal/system/health` serves the report; `POST .../check` runs one now and reuses a report under 15 s old.
  - Fix found while preparing the emulator proof (`849df1b282`): a server started outside a login session (no `XDG_RUNTIME_DIR` / `DBUS_SESSION_BUS_ADDRESS`, as every throwaway QA server is) could only fail to reach the user manager, so the check reported "user service manager isn't answering" and the banner showed on every emulator run. Both systemctl checks are now "unknown: Not checked: this server runs outside a login session" there; the live server runs under `systemd --user` and always has the bus. The probe test that crashed `sh` with SIGSEGV now uses SIGKILL: the SEGV left a real coredump in the laptop's journal on every gate run. A health round that cannot finish in 20 s is dropped once (load can do that); the second in a row reports a stuck disk instead of leaving a stale "all good". The announce-then-record order is kept on purpose: after a crash between the two, a problem is announced twice rather than never.
- **F3, password guard in the composer (`6fa5024092`).** Before the chat or group composer sends, a phone-only check looks for a handed-over password ("the password is", "pass:", "pwd", "sudo password" followed by a token that reads as one) and keys in known formats (ghp_, github_pat_, sk-, AKIA, xox, JWT, AIza, glpat-, private keys, a password inside a link). A find asks "This looks like a password" with Use secure form, Remove it and Send anyway. Nothing is logged or sent. Not guarded yet: free-text answers in a QuestionCard and the share sheet.
- **F4, goals (`cb560412fb`, parity `f1a27e6084`).** Every lead delegation that names no goal joins the lead's open goal of the task's name or makes a one-step goal tied to the request; a server-made goal closes itself once its request and linked tasks finish (`PersonalGoalKeeper`, on task endings and every 5 min). `update_project` steps take `waitsOnYou`; the phone shows "Waiting on you" (amber) instead of a growing "Overdue", and the server sends one reminder after 4 h (`T3CODE_PERSONAL_GOAL_REMIND_MINUTES`), never in quiet hours, as the new `goal` push kind. The goal sheet offers Done, Snooze 1 day and Drop goal (Drop asks first) via the new `personalProjects.ownerAction` RPC. The wait lives in the steps JSON: no migration. MCP tool list bytes 65,623 -> 65,620.
  - Fixes from review (`5805fddaa5`): a step flagged `waitsOnYou` ahead of time starts its wait (and its 4 h clock) only when it becomes the step holding the goal, through the lead's update, Done or a linked task completing. The reminder is recorded only if the wait is unchanged inside the same transaction (same step and start, not reminded, not snoozed), and the push goes out only when that write happened, so a Snooze tapped at that moment wins. `ownerAction` takes the optional `stepLabel` the owner saw: Done or Snooze for a step that no longer holds the goal changes nothing, so a doubled or retried tap never finishes the next step or closes the goal (old phones send none). On the phone the goal sheet takes the goal on the tap itself (a double tap sends once), gives the buttons back after 30 s with "No answer from the laptop yet", and a late success closes the sheet only while it still shows that goal. The laptop banner's Hide holds while only a number in the same problem changes. "Use secure form" reopens the form when Passwords or API keys is already open under the chat.
- **Item 6: not in this release after all (`2371109398`, reverted in `fce1691735`).**
  - `2371109398` re-applied the release-tools gate change that 1.67.56 reverted (`ba228c6cd5`), so the gate would run the fake Claude CLI's and the emulator skill's node tests again. That change needs a release whose diff touches neither `scripts/personal/testing/fake-claude/` nor the verify-hbots-android skill.
  - The QA fake fix below touches `fake-claude/`. With both in, the release-tools plan for this diff gained `cli.test.mjs`. The installed runner seals with the live `gateScope.mjs`, so `--prepare` refused: "gate release-tools args differ from the recomputed plan".
  - `fce1691735` reverts it, so `gateScope.mjs` is again byte-identical to the installed runner's and to live. Item 6 ships on its own in 1.67.71.
  - After the revert, the release-tools and fake CLI tests pass 337/337 (`qa/hbots-16770/reltools-after-revert.log`), but no gate in this release runs the fake CLI's 11 tests.
- **Test lane only (`d712a0b056`).** `PullRequestSyncReactor.test.ts` moves to the isolated server lane (`scripts/personal/node/server-isolated-tests.txt`), like `ThreadFind.test.ts`: its "a finished sweep's links go" case counts live heap objects, and in the reused worker other files' leftovers moved the count (30, expected 0), which failed shard 3/4 of the gate. It passes 60/60 in its own worker; shard 3/4 then passes 2168 tests.
- **QA fake only (`8e22216872`).** The fake Claude CLI (`scripts/personal/testing/fake-claude/cli.js`, used by the e2e journeys and the emulator QA) now reads the owner's text after the server's `User message:` label, which ends every context the server puts in front of a prompt (`ContextHandoffDelivery.ts` `withInlineContext`). It only knew the older handoff and memory shapes. Since F4 gives every lead delegation a goal, a lead's continuation turn starts with "Open projects", so the fake no longer saw `[Task continuation]` first and ran the quoted `MCPONCE delegate_task` again. Release QA flow 14 then found a second Planner task still "Working in background" after Interrupt. The 06:24 run on `d712a0b056ff` had passed only because its row check landed in the 2 s before the second task started. The app does not change; the new fake test fails on the old `cli.js`.
- **Version:** `1.67.70` (`f0a4623298`).

## Deferred: F5, the live one-line status

Not in this release. Harout's brief: "Show one line, like 'Running: build APK' or 'Waiting on Opuser · 12 min' ... Derive it from the current tool call (tool name plus its short description) or from the wait state. Throttle it to at most 1 update every 5 s per bot, sent as small deltas. No secrets: never send raw command text, only the description."

Why it needs its own release: the Claude adapter keeps only a Bash call's raw command (`input`) on the `command_execution` item; the CLI's short `description` is dropped (`ClaudeAdapterV2.ts`), and the open chat's work steps show the raw command. A safe line needs:

1. `ClaudeAdapterV2`: keep the tool's `description` on the item (new optional field; Codex has none, so it falls back to a generic "Running a command").
2. Server: a live-status tracker per bot that reads the current tool item or the task's wait state, throttled to one change per 5 s per bot, merged into the existing tasks delta stream as an optional `liveStatus` (old phones ignore it). Never the raw command.
3. Phone: the line on the Tasks rows and in the chat header. "Waiting on X · N min" can come from the task feed the phone already has.

## Known and left for later

- F4: an auto-goal closes as done once its request and helpers finish, even when a helper failed (the request itself completed). The owner's Done, Snooze and Drop do not wake the lead. Non-lead delegations only inherit a goal. The goal reminder push opens the goal's chat, not the sheet. The lead's step rewrite matches steps to their wait by label.
- F3: free-text answers in a QuestionCard and the share sheet are not guarded yet.
- F4: because every lead delegation now has a goal, each task result that reaches the lead carries the existing "Project X: update its steps and estimate with update_project" line, plus "Add why it matters" while the goal has no why. A real lead may spend one `update_project` call per result.
- `packages/shared/src/systemFailure.test.ts` (new, F2) is not run by any gate, as the gate evidence lists; it runs with `vp test` in `packages/shared` (7 tests, pass), and the server and client tests that use `systemFailure.ts` are gated.
- QA driver, not the app: flow 11's `restart_row` (verify-hbots-android `drive.py`) stops once any part of the Restart laptop row is drawn, after a flinging 1000 px swipe. When the row lands on the bottom edge, the hold hint or the "Restarting" note under it is off-screen and the check misses it. This happened on 1.67.64 (`qa/hbots-16764`) and three times here: at 06:27 and 08:31 on the hint, and at 07:43 on the note. In the 07:43 dump, `restart-laptop-restarting` sits at y 2327 to 2355 under the gesture bar, and the server logged "would reboot". In the 08:31 dump, the hint sits at y 2271 to 2355. That is 5 failures in 32 recorded flow-11 runs. Follow-up: scroll the row to mid-screen before the checks. Not changed here, so the gates stay on this release's code.
- QA tooling, not the app: on this AVD, `emu network speed umts` and `emu network delay umts` do not slow the emulator's traffic, though the console reports them on. An emulator "3G" timing taken that way measures full speed. This release's 3G pass used `dev-team/qa/hbots-16770/slow3g-proxy.py` instead (see 3G). Moving that proxy into the verify-hbots-android skill is a follow-up. The emulator's own clock also under-read a 5.9 s download as 1.66 s, so use the laptop's clock for timings.
- Not from this release: `apps/server/src/provider/acp/AcpJsonRpcConnection.test.ts` ("retains the signal and sanitized stderr when ACP exits before initialize") failed once in shard 2 of the first gate run on `8e22216872c4`. Under load (peak 22) it got `AcpTransportError` instead of `AcpProcessExitedError`: the child exits while the runtime writes `initialize`. It passes 5/5 alone (`qa/hbots-16770/acp-x5.log`), it passed in the `d712a0b056ff` gates, and this release does not touch `provider/acp`. The gates were re-run in full with no retry.
- Not from this release: `packages/contracts/src/personalV1Wire.test.ts` fails on the base too (`OrchestrationThreadShell` gained `usageLimit` in `7851cb7672`, so the vendored v1 schema no longer matches its golden file). No gate runs the contracts tests, and this release does not touch those files.

## Release notes for the phone

A task that goes quiet for 20 minutes is marked Maybe stuck in Work, and its lead (or you) gets one alert. Errors caused by the laptop itself now say so in plain words, and a banner tells you when the laptop needs attention, with Check again. Before a message with a password or key goes out, the app asks first and offers the secure form. A goal step that needs you shows Waiting on you, with Done, Snooze 1 day and Drop, and one reminder after 4 hours.

## Verification

- **Before the release build** (each commit's `Verified:` line):
  - F1: server lean typecheck (5 configs) exit 0; server `src/personal/{tasks,engine,push}` 564 tests in 29 files, 7 of them new stuck-task tests.
  - F2: server push 131/131, health and update status 56/56, `personal-client` 213/213, `packages/shared` `systemFailure` 7/7. Follow-up: `src/personal/health` 39 tests in 4 files.
  - F3: `secretGuard` corpus 111/111 (24 handed-over passwords, 13 key formats, 66 false-alarm cases including reset emails, code, URLs, commit hashes and a bare `1qaz2wsx`), `secretPrompt` 7/7, `hbots-mobile` 2,001/2,001.
  - F4: server bots, push and projects 293 plus budget, ws and auth 20; client work and automation 99; mobile work and sheets 105; Kotlin `hbots-notify` 134. Follow-up: server 396, mobile 155, `personal-client` 13, release-tools `gate-scope` 42.
  - `tsc` clean for server, mobile and client on every commit.
- **Stage:** release `fce1691735f5` staged (`externals=copied`, not activated) in 25 s. Log `dev-team/qa/hbots-16770/stage.log`.
  - It differs from `8e22216872c4` only in `gateScope.mjs`, its planner fixture and this handoff. `8e22216872c4` is where the first gates, the 14-flow runs 4 and 5, and the emulator proofs ran.
  - Earlier stages: `d712a0b056ff` (the rebased branch) and `8e22216872c4` (after the QA fake fix). Log `stage-8e22216872.log`.
- **Gates:** full (untiered) on `fce1691735f5`: preflight and all 10 gates PASS, scoped against trunk `7142b53d41` (Kotlin and release-tools selected by scope, the other 8 whole), in 1,207 s wall, peak load 25. Totals:
  - server tests: 9,494 passed and 21 skipped, over 4 shards and the isolated lane;
  - web 3,066; `personal-client` 1,029; `hbots-mobile` 2,100 in 196 files;
  - release-tools 587 passed and 4 known-gap todo, of 591 (with item 6 reverted, the fake CLI's tests are not selected);
  - e2e 12 of 12 journeys; Kotlin `hbots-notify` unit tests.
    Log `dev-team/qa/hbots-16770/gates.log`, evidence `~/.personal-bots/releases/fce1691735f5/gate-evidence.json`. Runs before it:
  - `d712a0b056ff`, before the fake fix: all passed. Log `gates-d712a0b056.log`.
  - `8e22216872c4`, first run: one server test outside this release failed (`AcpJsonRpcConnection.test.ts`, see Known), which stopped the arm64 build. Log `gates-8e22216872-run1.log`.
  - `8e22216872c4`, second run: all passed (release-tools 607 of 611 with the fake CLI's tests). Its seal was refused at `--prepare` (item 6, see What changed). Log `gates-8e22216872-run2.log`.
- **Release APK (arm64):** built inside the gates as `hbots-1.67.70-arm64-release.apk`:
  - versionCode 1067070, versionName 1.67.70;
  - signed with the hbots release certificate (CN=hbots, O=haroutB5, SHA-256 `bf2aaabe…3af76f`);
  - 50,162,035 bytes, sha256 `d1b80679436bf279551ee84257c17b4558c83b48e199e86f353c5379ba379651`.
- **Not run by any gate:** `packages/shared/src/systemFailure.test.ts` passes 7/7 on the rebased tree (`vp test` in `packages/shared`).
- **Emulator, 14 flows:** all 14 passed on the staged release `fce1691735f5`, in 318 s (262 s of flows). It used the x86_64 build of `8e22216872c4`, which has the same app code. Evidence `dev-team/qa/hbots-16770/emulator/hbots-16770-release-qa-7-20261129T083608Z`. In its fake CLI log, flow 14 delegated once, although Assistant's continuation started with "Open projects". Runs before it:
  - `d712a0b056ff`, 06:24: 13 of 14. Flow 11's hold hint was off-screen (driver, see Known).
  - 06:43: queued behind the armed 1.67.69 release and stopped without a result.
  - `d712a0b056ff`, 07:01: 13 of 14. In flow 14 the fake CLI delegated a second time (fixed in `8e22216872`, see What changed).
  - `8e22216872c4`, 07:41: 13 of 14. Flow 14 passed. Flow 11's "Restarting" note was off-screen (driver, see Known).
  - `8e22216872c4`, 07:49: 14 of 14. Evidence `hbots-16770-release-qa-5-20261129T074938Z`.
  - `fce1691735f5`, 08:29: 13 of 14. Flow 11's hold hint was drawn at y 2271–2355, on the bottom edge (driver, see Known). Evidence `hbots-16770-release-qa-6-20261129T082929Z`.
- **Emulator proofs** (360x785 dp at 480 dpi, dark mode). Setup:
  - staged `8e22216872c4` with the x86_64 QA build of that commit (the same app and server code as the release `fce1691735f5`);
  - a throwaway server with a fake `systemctl`: a degraded manager and one failed unit, `hbots-backup.service`;
  - the stuck threshold at 0.5 min instead of 20 (`T3CODE_PERSONAL_STUCK_TASK_MINUTES=0.5`).

  Two runs, both PASS: `final` (08:02, 301 s) and `p3` (08:15, 245 s). `p3` re-shot the three screens the first run's taps missed. Shots are under `dev-team/qa/hbots-16770/emulator/`, in `hbots-16770-final-20261129T080225Z/shots/` (F) and `hbots-16770-p3-20261129T081530Z/shots/` (P). Logs `proof-final.log` and `proof-p3.log`.
  - **F2, laptop health.** F `p01-health-banner` shows "Laptop problem" on Chats: "A user service has failed: hbots-backup.service. Check it with systemctl --user status, or restart the laptop.", with Check again and Hide. F `p03-health-checked` is after Check again. F `p02-health-banner-tasks` shows no banner on Tasks, by design: it lives with the update banner, on the bots list, a bot's chats and the open chat.
  - **F3, password guard.** F `p04-password-prompt` shows "This looks like a password. Send it securely instead?" with Use secure form, Remove it and Send anyway. F `p05-password-removed` is after Remove it. The fake CLI's log never saw any of the typed passwords (no lines in either run).
  - **F4, goal waiting on you.**
    - P `p06-goal-waiting`: amber "Waiting on you" on the goal card.
    - P `p07-goal-sheet`: "Test on your phone" needs you · since 8:16, with Done, Snooze 1 day ("No reminder until Mon 8:16 AM") and Drop goal.
    - P `p08-goal-snoozed`: the card reads "Waiting on you · snoozed 24 h" 1.5 s after the tap.
  - **F1, stuck task.**
    - F and P `p10-stuck-badge`: amber "Maybe stuck · 1 min" on Planner's row, 37.6 s and 34.2 s after the delegation (the 30 s threshold plus the 30 s sweep).
    - P `p11a-stuck-row-sheet`, then P `p11-stuck-detail`: the task detail reads "Working · Maybe stuck · 1 min".
    - The server logged `personal task may be stuck`.
    - The alert reached the delegating lead as a task continuation, shown in F `p12-lead-after-alert`: "Task runner: task "QA stuck check" (…) may be stuck. It has shown no new output for 1 minute while its turn is running. … Check it with get_task, nudge it with steer_task, or stop it with stop_task if it is stuck. (Alert 1 of 3. …)". The lead answers "Starting a long step." because the alert restates the lead's own task, and its objective holds the fake's QUIET trigger.
    - The fake log shows one delegation per run. The lead's later turns start with its open projects and did not hand the task out again.
  - **F5:** not built (deferred), so there is no screenshot.
  - **Renamed shots:** the first run's `p07`, `p08` and `p11` show the wrong screen (its taps hit the goal card's inner chat row and the Since-you-looked line), so they are renamed `*-missed.png`. Its `t-umts-*` shots are renamed `*-not-throttled.png` (see 3G).

## 3G (emulator through a slow-3G proxy)

- **The emulator's own throttle did not apply.** With `emu network speed umts` and `emu network delay umts` on (the console confirmed 384 kbit/s and 35–200 ms), a 256 KB download from the laptop was no slower than without them. The first run's umts timings in `proof-final.log` therefore measure nothing and are not used.
- **Slow 3G through a proxy.** `dev-team/qa/hbots-16770/slow3g-proxy.py` (QA only, not in the repo) is the emulator's `http_proxy` for the 3G pass.
  - All connections share one up link and one down link at 384 kbit/s each (the umts rate).
  - Each direction adds 200 ms, so a round trip takes 400 ms (Chrome's Slow 3G latency). Every new connection costs one round trip.
  - CONNECT goes to port 443 only.
- **Proof that it throttled.**
  - On the laptop, 256 KB through the proxy takes 5.94 s, against 2 ms direct.
  - In the run, the proxy log shows the app's traffic went through it (7 TLS connections to the tunnel), and each 256 KB calibration download took 5.9 s.
  - The phone's own clock read 1.66 s for that same download, so the timings below come from the laptop's clock only.
- **User waits, full speed vs slow 3G** (`proof-p3.log`, laptop clock). The driver looks about every 0.5 s and each look costs about 1 s, so it cannot see below about 1 s. "First look" means the screen already showed it when the driver looked.

  | Wait                                           | Full                       | Slow 3G                                                        |
  | ---------------------------------------------- | -------------------------- | -------------------------------------------------------------- |
  | Cold start: Chats on screen after the launch   | 1.47 s                     | 1.58 s                                                         |
  | The bot's row, after Chats                     | first look                 | first look                                                     |
  | Laptop banner after start                      | first look                 | first look                                                     |
  | Check again: "Checking…", then the button back | done before the first look | "Checking…" seen, back by the next look (≤ 2.6 s from the tap) |
  | Tasks tab shows the goal card                  | first look                 | first look                                                     |
  | Send in an empty chat: own message on screen   | 0.72 s                     | first look                                                     |
  | The bot's reply, after its own message         | first look                 | first look                                                     |
  | Password prompt (on the phone, no network)     | first look                 | first look                                                     |

- **What the app sent on slow 3G**, from the proxy log, over 34 s from cold start to the password prompt:
  - One long-lived connection, the app's live socket: 211.6 KB down and 17.5 KB up, mostly the cold-start sync. The screens did not wait on it; they drew from the app's cache.
  - Six short HTTPS requests of about 0.7 KB up and 2.8 to 10 KB down. Each took 1.1 to 1.5 s, because each paid its own TCP and TLS handshake at a 400 ms round trip.

  Those one-request connections are not new in 1.67.70. Reusing one connection for them would save about a second per request on 3G (follow-up).

- **What 1.67.70 adds on the wire:**
  - The health brief: 53 bytes, riding the update poll the phone already makes every 60 s.
  - Check again: one POST on tap, and the server reuses a report under 15 s old.
  - `maybeStuckSince`: one optional field on a running task's row.
  - A goal's wait: a few fields in its steps.
  - The password guard runs on the phone and sends nothing.
  - No new polling. The stuck sweep (every 30 s), the health check (every 5 min) and the goal keeper run on the laptop, and reach the phone only through the existing task and update streams and pushes.

## Migration

None (165 -> 165). The runner skips the backup.

## Rollback

Binary rollback to 1.67.69 (`e2f8e3e7421b`). No schema change. Every new field is optional, so 1.67.69 reads the goal steps (it ignores `waitsOnOwner`, `waitingSince`, `snoozedUntil`, `remindedAt`, `taskId`) and the `personal_meta` health key it does not know.

## Gate evidence

<!-- gate-evidence:begin sha=fce1691735f59a78b10a2446a11233012b6f3ce6 release=fce1691735f5 json-sha256=85fc5e7a98f58197afaf7e2d5ceb1ffbb5840b325d91c3bbfb763a10e0c4c512 result=PASS -->

- server-tests: PASS, exit 0
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, exit 0
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: PASS, selected: hbots-mobile-kotlin inputs changed: apps/hbots-mobile/modules/hbots-notify/android/src/main/java/expo/modules/hbotsnotify/NotificationPlanner.kt, apps/hbots-mobile/modules/hbots-notify/android/src/main/java/expo/modules/hbotsnotify/PushIngest.kt, apps/hbots-mobile/modules/hbots-notify/android/src/main/java/expo/modules/hbotsnotify/PushKind.kt, apps/hbots-mobile/modules/hbots-notify/android/src/test/java/expo/modules/hbotsnotify/NotificationPlannerTest.kt, ...; selected 1 Gradle tasks
- parity: PASS, exit 0
- release-tools: PASS, selected: release-tools inputs changed: scripts/personal/linux/hbots-release/tests/gate-scope.test.mjs, scripts/personal/node/server-isolated-tests.txt; selected 27 test files
- not run by any gate: packages/shared/src/systemFailure.test.ts
- not run by any gate: scripts/personal/testing/fake-claude/cli.test.mjs

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 1207 s wall, 2569 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 11507 MB, swap growth 0 MB, peak load 25
  preflight            guards   start    0 s      9 s   1 job  PASS  |#
  server-tests         whole    start   29 s    883 s   4 jobs PASS  | ############################################
  server-tsc           whole    start    0 s     28 s   1 job  PASS  |#
  web-tests            whole    start  990 s    146 s   1 job  PASS  |                                                 #######
  web-tsc              whole    start  501 s     23 s   1 job  PASS  |                         #
  e2e                  whole    start    9 s    304 s   1 job  PASS  |###############
  personal-client      whole    start  445 s     56 s   1 job  PASS  |                      ###
  hbots-mobile         whole    start  911 s     79 s   1 job  PASS  |                                             ####
  hbots-mobile-kotlin  selected start    9 s    419 s   1 job  PASS  |#####################
  parity               whole    start  428 s     17 s   1 job  PASS  |                     #
  release-tools        selected start  428 s    606 s   1 job  PASS  |                     ##############################
  arm64 build (bg)     android  start  990 s    217 s   1 job  PASS  |                                                 ###########
```

<!-- gate-timing:end -->
