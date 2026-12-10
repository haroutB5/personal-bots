# 1.67.92: a second Google Gemini (Antigravity) account, added from the phone and picked per bot

Branch `release/hbots-16792` from `0f585f3b11` (1.67.91's MAIN_SHA, release `d2879b128b06`). Built in worktree `_wt/hbots-16792` by Opuser for Opusito (task d643ebd8). Harout asked for a picker only: **there is no automatic fallback between the accounts.**

- Release `2e6f622a6d33`, rollback `d2879b128b06` (1.67.91, live).
- **No schema migration (171 → 171).** Added accounts are entries in `settings.json` `providerInstances`, like any other provider instance.
- **Rollback is safe:** 1.67.91 already runs Antigravity per instance (the driver is unchanged in this release), so an added account stays a working extra instance after a rollback. Only the phone's Accounts screen goes away.
- **Full track:** the phone app changes, so it ships an arm64 APK and moves `latest.json`.
- **Wire:** three new RPCs (add, rename, remove a provider account), all under `providers:manage`. Parity rule A9 owns them on Android.

## What it does

- **Settings → Providers → Antigravity → Accounts:**
  - Lists every Antigravity account with its own sign-in state, email and usage.
  - "Add account" asks for a name (up to 40 characters).
  - Each account has its own page with Sign in, Sign out, Rename and Remove.
- **Id:** the new instance id is `antigravity-<slug of the name>-<4 random [a-z0-9]>` (at most 64 characters). It is checked against existing ids and retried on a clash. The server only accepts ids of exactly that shape (`isAddedProviderAccountId`).
- **Bot picker:** each bot's Provider picker lists the accounts by name. No picker change was needed, because it already labels instances by display name.
- **Usage and rate limits:** each account has its own usage card. When there are several, each card uses the account's own name. A rate limit counts only against the account it was hit on.

## Sign-in isolation

- **Separate folders:** each instance gets its own folders, keyed by its instanceId:
  - the profile, at `stateDir/providers/antigravity/<sha256(instanceId)>`
  - `GEMINI_HOME`
  - the runtime temp folder
- **Separate callbacks:** the sign-in callback is routed by instance, so finishing sign-in on one account never writes into another account's profile. AntigravityAuth has a test with two concurrent sign-ins.
- **Phone accounts are personal sign-ins:** accounts added from the phone always use `oauth-personal`.
- **The first account is never touched:**
  - Its id is `antigravity` (or whatever was set up on the computer), and it never gets a Remove row.
  - The server refuses to remove any id that was not added from the phone: "This account was set up on the computer, not here. Remove it there."
- **No `mise agy`:** nothing new runs through it.

## Remove safety

- **Blocked while in use:** remove is refused while anything uses the account. It checks live bots, restorable removed bots, scheduled tasks, project default models and project overrides. The phone shows, for example: "Planner uses Gemini work. Move it to another account first, then remove it."
- **Folders are deleted only after the instance has stopped.** The server removes the settings entry, then waits for the instance to close.
  - If the instance doesn't close in time, its folders are kept and a warning is logged.
  - The server then re-reads the settings. If the read fails or the id is back, the folders are kept.
- **Path guards on deletion:**
  - The first account's folders are never deleted. Only ids that pass `isAddedProviderAccountId` have folders deleted at all ("Account files kept: only accounts added from the phone have their folders deleted.").
  - Both paths are derived from the id, never stored:
    - The profile must be a direct child of `stateDir/providers/antigravity/`, with a 64-hex name.
    - The temp folder must be a direct child of `stateDir/antigravity-tmp/`, with a 12-hex name.
    - Neither may equal the first account's folder.
    - Otherwise nothing is deleted ("unexpected folder layout").
  - A symlink in either place is unlinked, never followed (`ProviderAccounts.ts:226-268`).

## Review

Two independent Claude review subagents (Opus, not Fable) reviewed the work. Their reports are in `dev-team/qa/hbots-16792/review/`.

- **Review 1, on `0a884a6347` (`REVIEW-1.md`):** no must-fix. Its should-fixes are done in `96115cc056`:
  - wider in-use checks
  - `providers:manage` scope
  - folders kept if the instance doesn't stop
  - rate-limit staleness checked against the instance the bot runs on now
  - per-account card names
- **Review 2, on the full diff `0f585f3b11..10cf2042d3` (`REVIEW-2.md`):** focused on profile isolation, remove-safety and the profile-folder path guards. No must-fix.
  - **Done in `0ef1736c98`:**
    - should-fix 2: re-read the settings before deleting folders
    - should-fix 4: only accounts added from the phone can be removed
    - should-fix 6: a guard so the emulator driver only edits a throwaway database
  - **Not taken (known limits):**
    - **1:** the in-use check and the remove are two steps, not one atomic step. A bot switched to the account in that window keeps pointing at a removed instance and shows it as unavailable. Nothing is deleted under a running process, because folders go only after the instance closes.
    - **3:** when folders are kept (instance didn't stop, or settings changed), the phone still reports the account as removed. The kept folders are logged on the server.
    - **5:** `oauth-business` instances share one OS keyring entry. This is older than this release, and phone-added accounts are always `oauth-personal`.
- **Found by the emulator flow and fixed in `9653c310ff`:** `Random.nextIntBetween` includes its upper bound, so 1 id in 37 could get a 5-character suffix and then could not be removed. The suffix now draws from 0..35, and add skips any generated id the remove check would refuse (tested).

## How Harout sets up the second account (after release)

1. Update the phone app to 1.67.92.
2. Open Settings → Providers → Antigravity → Accounts → **Add account**, and type a name (for example "Gemini work").
3. On the new account's page, tap **Google sign-in** → **Open sign-in page**, and choose the second Google account.
4. The browser ends on a `127.0.0.1` address that doesn't load. Copy that address from the address bar, paste it into **Address after sign-in**, and tap **Finish**.
5. In each bot that should use it, open **Edit** → **Provider** and pick the account by name. There is no automatic switch between the two accounts.

## Commits

| Commit       | What                                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------------- |
| `0a884a6347` | Feature: add, rename and remove Antigravity accounts; Accounts screen, per-account sign-in and usage    |
| `43dc76e204` | Version 1.67.92                                                                                         |
| `c766e8982d` | Parity rule A9: the provider-account RPCs are owned on Android                                          |
| `0ba866b2d7` | Parity matrix regenerated                                                                               |
| `96115cc056` | Review 1 fixes                                                                                          |
| `10cf2042d3` | Emulator flow 18 `provider-accounts`                                                                    |
| `0ef1736c98` | Review 2 fixes                                                                                          |
| `c92cf10641` | Flow 18 finds the Providers section in Settings                                                         |
| `ead59e5621` | Flow 18 submits names with the Done key (Ctrl+A opened Gboard's clipboard panel)                        |
| `9653c310ff` | Fix: the id suffix is always 4 characters; add skips an id remove would refuse                          |
| `2e6f622a6d` | Tests: per-account usage keys in the parked web app and phone tests; flow 18 clears the name key by key |

## Verification

- **Gates** (`gates-linux.scoped.json`, full and untiered, full track with the background arm64 build) on `2e6f622a6d33`:
  - **PASS:** preflight, server-tests (407 selected), server-tsc, web-tests, web-tsc, e2e, personal-client, hbots-mobile, parity and the arm64 release APK.
  - **Skipped:** hbots-mobile-kotlin and release-tools, because none of their inputs changed.
  - **Time:** 1000 s (`dev-team/qa/hbots-16792/gates-2e6f622a6d33.log`).
  - **APK:** `dev-team/qa/hbots-16792/hbots-1.67.92-arm64-release.apk`, sha256 `4e8f8d87…` (`apk.sha256`).
- **Parked web app:** the usage strip cell now has a per-instance `key`, and rate limits match by instance. The web tests were updated to match (compile and expectation fixes only, as in 1.67.88). No web code changed.
- **Changed tests no gate runs**, by hand at `2e6f622a6d33` (`dev-team/qa/hbots-16792/ungated.log`), all pass:
  - Server: `ProviderAccounts`, `AntigravityAuth`, `antigravityCallback` and `AntigravityProvider` tests, 64/64.
  - personal-client `src/settings`, `src/usage` and `src/bots`: 312/312.
  - The emulator harness's `select-flows.test.mjs` and `test_drive.py`.
- **Emulator:** Harout asked for the add-account flow only, so flow 18 `provider-accounts` alone ran. It used the staged `2e6f622a6d33`, the x86 QA APK of the same commit, a throwaway server, and no real Google sign-in. **PASS in 73 s** (`dev-team/qa/hbots-16792/emulator/hbots-16792-flow18-2e6f622a6d33-20261210T203449Z/`). Then `emulator-free.sh` reported "emulator free". Its legs:
  1. Opened the first account: no Remove row.
  2. Add account "Gemini test" → `antigravity-gemini-test-ae8a`, and its own page opened.
  3. Rename to "Gemini work" (phone notice and server settings).
  4. Planner's Provider picker lists "Gemini work".
  5. Remove is blocked while Planner uses it ("Planner uses Gemini work. Move it to another account first, then remove it."), and the account stays.
  6. Remove asks, then deletes the account, and the first account's settings are unchanged.
- **Earlier flow 18 runs** (harness fixes, rounds 1-4): the third run found the 5-character id bug fixed in `9653c310ff`. The fourth failed only in the harness's text entry: Backspaces were dropped when sent as one burst.

## Gate evidence

<!-- gate-evidence:begin sha=2e6f622a6d331ed6e99536ccf6a572a6594a64b3 release=2e6f622a6d33 json-sha256=b743e94da320051e2dc6f3947cdc8465592bbe49ab985099ee2fc6c7a450ac4f result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/personal/auth/personalRpcScopes.ts, apps/server/src/personal/providerAccounts/ProviderAccounts.test.ts, apps/server/src/personal/providerAccounts/ProviderAccounts.ts, apps/server/src/personal/ws/handlers.ts, ...; selected 407 test files
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, exit 0
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner
- not run by any gate: apps/hbots-mobile/.claude/skills/verify-hbots-android/scripts/select-flows.test.mjs

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 995 s wall, 1273 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 13282 MB, swap growth 0 MB, peak load 22.9
  preflight            guards   start    0 s      9 s   1 job  PASS  |#
  server-tests         selected start    9 s    606 s  12 jobs PASS  | #####################################
  server-tsc           whole    start    0 s     35 s   1 job  PASS  |##
  web-tests            whole    start  520 s    153 s   1 job  PASS  |                               #########
  web-tsc              whole    start  303 s     25 s   1 job  PASS  |                  #
  e2e                  whole    start    9 s    294 s   1 job  PASS  | ##################
  personal-client      whole    start  328 s     54 s   1 job  PASS  |                    ###
  hbots-mobile         whole    start  673 s     86 s   1 job  PASS  |                                         #####
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start  382 s     13 s   1 job  PASS  |                       #
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  759 s    236 s   1 job  PASS  |                                              ##############
```

<!-- gate-timing:end -->
