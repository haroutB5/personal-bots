# 1.67.93: Google Gemini (Antigravity) sign-in works from the app; provider updates wait for sign-in

Branch `release/hbots-16793` from `a7e469cbe6` (1.67.92's MAIN_SHA, release `2e6f622a6d33`). Built in worktree `_wt/hbots-16793` by Opuser for Opusito (task dc8baba4).

- Release `2bb3b2a38361`, rollback `2e6f622a6d33` (1.67.92, live).
- **No schema migration (171 → 171).** The only stored change is an optional `alerted` key in the provider test record; 1.67.92's schema reads a record with it and ignores the key (decode probe), so a rollback is safe.
- **Full track:** the phone's paste check changes, so it ships an arm64 APK and moves `latest.json`.

## Root causes

1. **In-app Antigravity sign-in could never succeed on agy CLI 1.5.x.** For `oauth-personal` the server sets a fake `SSH_CONNECTION` (`antigravityAuthSupport.ts`) so that each profile keeps its own token file instead of one OS keyring entry. With that set, ACP `authenticate` refuses Google sign-in: "No browser is available here … Run `agy acp --login` in a terminal" (Gemini2's ACP log, 10 Dec 22:02). Nothing in the server ever ran `--login`. The first account had been signed in by hand in a terminal on 21 Nov.
2. **The auto-update ran during Gemini2's open sign-in and then raised false alarms.** Gemini2's auth read `unknown`, and the old block only caught `unauthenticated`, so the update ran. All Antigravity accounts share one managed runtime, so the install moved the first account (`antigravity`) too. The snapshot test then ran on `antigravity` while its quota was spent; the quota reply came back as "invalid structured output" and was pushed as "Update broke". Gemini2's own test had no bots or models, returned "could not run", and triggered a rollback with a second false alert. So "gemini2 updated, antigravity alerted" was the shared runtime, not mis-targeting.

## What it does

- **Sign-in through the CLI's own login** (`antigravityLogin.ts`, `AntigravityAuth.ts` `runLogin`, `AntigravityDriver.ts` `startLogin`):
  - Spawns `<agy> acp --login --gemini-dir <profile> --app-data-dir antigravity-acp` with the ACP server's own environment (fake `SSH_CONNECTION`, `GEMINI_HOME`, `AGY_ACP_FORCE_FILE_STORAGE=1`, `TMPDIR` of its own).
  - Reads the Google link after "Open this link in a browser to log in with Google:" and publishes it as the flow's `authorizationUrl`.
  - "Finish" writes the pasted code, or the landing address (`https://antigravity.google/oauth-callback?…`, state checked when present), to the child's stdin.
  - On exit 0 it starts a fresh ACP session that reads the saved token, marks the account signed in and publishes its models (the same steps as Refresh models).
  - On a non-zero exit the phone gets a plain reason and the log gets one fixed word (`cancelled`, `denied`, `invalid_state`, `no_code`, `callback_error`, `superseded`, `no_link`, `unknown`). A CLI that exits before printing a link says so ("Update Antigravity"), and a paste after the child has exited is refused rather than written. The CLI's output is never logged, because it holds the link, the code and the account's email ("Logged in as …").
  - Timeout (5 minutes), cancel, sign-out and instance close stop the child through the flow's scope. Runtimes with a harness keep the ACP sign-in.
  - The command goes through the same `.cmd`/`.bat` lookup as the ACP launch (Windows). A pasted answer with a tab or line break is refused on the phone and the server, so the CLI gets exactly the text that was checked.
- **Phone and web paste check** (`packages/personal-client/src/settings/signInAddress.ts`, `ProviderAccounts.tsx`; the web `SignInRedirect.tsx` now re-exports the same check instead of keeping a copy): when the sign-in link lands on a web page, the field takes the bare code (`4/0A…`) or that page's address; the card says "Copy the code the next page shows". Loopback sign-ins keep their rules. This is why the release needs an APK: the old check refused every non-loopback address and every bare code.
- **Google 403s in plain words** (`AntigravityTurnOutcome.ts`, `AntigravityTextGeneration.ts`, `AntigravityAuth.ts`):
  - `SUBSCRIPTION_REQUIRED` / "valid license of this product": "This Google account has no Antigravity plan yet. New subscriptions can take a few minutes."
  - `VALIDATION_REQUIRED` / "Verify your account to continue": "Google wants this account verified. Open the verify link, then test again." (sign-in says "…then start sign-in again").
- **Model list after a plan change:** a test message's session now hands what it advertised to the provider, as a bot turn does, so a list that grew after Google activated the plan shows up without a bot turn.
- **Auto-update and sign-in** (`PersonalProviderUpdates.ts`, `providerAutoUpdate.ts`):
  - No update, test, rollback or restart while a sign-in (or sign-out) is open on any account of the same provider; a test cut short by a sign-in is not saved or alerted and runs again after it.
  - "Sign-in not confirmed yet" blocks an update until the account has been used; a signed-in account the server has not checked since its start still updates.
  - The after-update test runs as the updated account with its bots' models. An account no bot uses is tested through a signed-in account of the same shared runtime that bots use, or keeps the update untested when there is none. A rollback of a shared runtime is recorded for every account on it.
  - A signed-out account holds an installed update as it is (no "did not finish", no test, no rollback) and shows "Updated to X. Its test waits until the account is signed in."; a shared-runtime test never runs through a signed-out account and waits for it. A turned-off account is skipped, so it never holds an update.
  - A test Google refuses for the account (no plan, verify) is not an update failure: no alert, no rollback; the update shows "Its test waits for the account" until a test passes.
  - A used-up limit is a wait, not a break, only on evidence: the limit text Antigravity sends, or a usage reading that shows the model spent with a reset time ahead, and only for a reply-shaped failure. A failure that stays a failure alerts once per version.

## Review

Four independent Claude review subagents (Opus). Reports in `dev-team/qa/hbots-16793/review/`.

- **Review 1** (`REVIEW-1.md`, auto-update fix): 0 blockers, 5 should-fix, all fixed in `3afb3522ce`. S4 (install window) and N2 (refusal read as quota) are listed under Known limits.
- **Review 2** (`REVIEW-2.md`): no blockers. R2-1 (signed-out account held an installed update as "did not finish") and R2-2 (shared-runtime test through a signed-out sibling) were fixed in `9f0f78e324`. Not taken: R2-3 (sibling verdicts after a rollback), R2-4 (same version as the shared-runtime proxy), R2-5 (the finish path can undo a manual update), R2-6 (a manual test cut short by a sign-in gives no feedback).
- **Review 3** (`REVIEW-3.md`, on `9f0f78e324`): changes requested. Fixed in `08d8991a5d`:
  - R3-1, blocker: the web sign-in kept its own loopback-only paste check.
  - R3-2: a pasted tab or line break.
  - R3-3: Windows `.cmd`/`.bat` lookup.
  - R3-4: a turned-off sibling held an update.
  - R3-5: a signed-out hold showed "Updating" forever.
  - R3-6: a no-plan/verify 403 alerted and rolled back.
  - Nits R3-8 to R3-10: `no_link`, hook order and guard, paste after exit.
  - R3-7 is only narrowed: the matcher needs `PERMISSION_DENIED` or `403` in the text.
- **Review 4** (`REVIEW-4.md`, on `08d8991a5d`): changes requested, no blockers. Fixed in `2bb3b2a383`:
  - R4-1: an account-issue wait was never retested. It now retests every 30 minutes, and the card says so.
  - R4-2: the waiting text.
  - R4-5: a driver-level `acp --login` test and a web paste test.
  - R4-7: U+2028/U+2029.
  - R4-8: the exited-login check now runs first.
  - Not taken:
    - R4-3: the harness path prepares the profile once more before it falls back to the ACP sign-in. This is harmless, and the 1.5 CLI has no harness.
    - R4-4: the 403 matcher shape.
    - R4-6: not a regression. The three deleted `no-unreasoned-state-sync` directives were unused, because that rule is off for `apps/web/src/features/personal/**` (`vite.config.ts`), and the pre-commit lint failed on them.

## Known limits

- **Verify link is not a button.** The reply and error text Antigravity gives its ACP client carry no `validation_url`; only agy's own HTTP log has it. The phone shows the plain message; a tappable link needs agy to pass the URL through (follow-up).
- **Install window (review 1, S4):** a sign-in can still be started while an Antigravity install is running. The test after the install then waits for the sign-in, so there is no false alert or rollback.
- **`refusal` is read as the quota** (review 1, N2), the same reading `AntigravityTurnOutcome` uses for bot turns.
- **Test budget:** +789 net test lines against the 400 limit. Report mode at this base, so it does not block; no allowance row was added (lead's call).

## Commits

| Commit       | What                                                                                                                                                                                                                                                                  |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `9c06ee2d50` | Auto-update waits for sign-in; a spent account waits, not broken                                                                                                                                                                                                      |
| `6e2abd1a5e` | Version 1.67.93                                                                                                                                                                                                                                                       |
| `3afb3522ce` | Review 1 fixes                                                                                                                                                                                                                                                        |
| `9f0f78e324` | Sign-in through `acp --login`; phone paste check; plain 403s; models from test sessions; review 2 fixes                                                                                                                                                               |
| `08d8991a5d` | Review 3 fixes: web shares the paste check; one-line answers; Windows command lookup; `no_link`; account 403s wait; a turned-off account no longer holds an update. Also drops 3 unused lint directives in `SignInRedirect.tsx` (rule is off for `features/personal`) |
| `2bb3b2a383` | Review 4 fixes: account waits retest every 30 minutes; driver and web tests                                                                                                                                                                                           |

## Verification

- **Gates** (`gates-linux.scoped.json`, full and untiered, full track with the background arm64 build) on `2bb3b2a38361`:
  - **PASS:** preflight, server-tests (267 selected), server-tsc, web-tests, web-tsc, e2e (12 journeys), personal-client, hbots-mobile, parity and the arm64 release APK.
  - **Skipped:** hbots-mobile-kotlin and release-tools, because none of their inputs changed.
  - **Time:** 822 s (`dev-team/qa/hbots-16793/gates-2bb3b2a38361.log`).
  - **APK:** `dev-team/qa/hbots-16793/hbots-1.67.93-arm64-release.apk`, sha256 `c02543b4…` (`apk.sha256`).
- **Changed tests no gate runs**, by hand at `2bb3b2a38361` (`dev-team/qa/hbots-16793/ungated-2bb3b2a383.log`), all pass:
  - Server: `AntigravityTextGeneration`, `AntigravityAuth`, `antigravityLogin`, `AntigravityDriver`, `provider/acp`, `personal/providerUpdates` and `PersonalProvidersV2`: 20 files, 404/404.
  - personal-client `src/settings`: 40/40.
- **Tests prove the fixes:** each fix commit was checked with its source reverted and its tests kept, and the new tests failed (18 at `3afb3522ce`, 14 at `9f0f78e324`, 7 at `08d8991a5d`, the retest at `2bb3b2a383`).
- **The real CLI's output:** `agy acp --login` was run once against a throwaway profile, with no sign-in, and then cancelled. Its stdout parses to the Google link with redirect `https://antigravity.google/oauth-callback`, and its cancel classifies as `cancelled` (`dev-team/qa/hbots-16793/login-probe/`).
- **Not proven:**
  - No real Google sign-in was run end to end. The brief rules that out, and Harout's accounts were not touched. The driver test runs a fake 1.5-style CLI (link → stdin answer → exit 0 → models) through the real driver, spawner and ACP mock agent.
  - Windows is not run; the `.cmd`/`.bat` lookup is the same helper the ACP launch uses.
  - No emulator run, as the brief asked; the phone change is the paste check and three strings.

## Gate evidence

<!-- gate-evidence:begin sha=2bb3b2a38361055515e187f2aa94c9da7802d869 release=2bb3b2a38361 json-sha256=5823a9810babb4f8acc8acbc1b3423d66b8ded575d708a301cfbcf5e196c1f82 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/personal/engine/PersonalProviders.ts, apps/server/src/personal/engine/PersonalProvidersV2.test.ts, apps/server/src/personal/engine/PersonalProvidersV2Live.ts, apps/server/src/personal/providerUpdates/PersonalLayerLive.providerUpdates.test.ts, ...; selected 267 test files
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, selected: e2e inputs changed: apps/server/src/personal/engine/PersonalProviders.ts, apps/server/src/personal/engine/PersonalProvidersV2.test.ts, apps/server/src/personal/engine/PersonalProvidersV2Live.ts, apps/server/src/personal/providerUpdates/PersonalLayerLive.providerUpdates.test.ts, ...; selected 12 journeys
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner
- not run by any gate: apps/server/src/textGeneration/AntigravityTextGeneration.test.ts

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 817 s wall, 1080 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 13864 MB, swap growth 0 MB, peak load 7.5
  preflight            guards   start    0 s      8 s   1 job  PASS  |#
  server-tests         selected start    8 s    502 s  12 jobs PASS  | #####################################
  server-tsc           whole    start  304 s     42 s   1 job  PASS  |                      ###
  web-tests            whole    start  454 s     88 s   1 job  PASS  |                                 ######
  web-tsc              whole    start  347 s     22 s   1 job  PASS  |                         ##
  e2e                  selected start    8 s    296 s   1 job  PASS  | ######################
  personal-client      whole    start    0 s     48 s   1 job  PASS  |####
  hbots-mobile         whole    start  542 s     63 s   1 job  PASS  |                                        #####
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start  368 s     13 s   1 job  PASS  |                           #
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  605 s    212 s   1 job  PASS  |                                            ################
```

<!-- gate-timing:end -->
