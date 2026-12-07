# 1.67.88: the bots' shared Brave passes Cloudflare checks and never runs headless

Branch `fix/hbots-brave-automation` from `personal-bots/main` (`3efc06c62a`, 1.67.87, release `fc4b8309fde0`).

| Commit       | What                                                                                  |
| ------------ | ------------------------------------------------------------------------------------- |
| `bb2df7d3c7` | `fix(browser)`: the shared Brave no longer tells every page it is automated (1.67.88) |
| `758df16d6f` | `fix(browser)`: the bot browser never falls back to headless (1.67.88)                |
| `aa9fc3a99d` | `chore(release)`: hbots 1.67.88 version line in the app package (server-only track)   |

- Built in worktree `_wt/hbots-brave-automation`.
- Release `aa9fc3a99d35`, rollback `fc4b8309fde0` (1.67.87, binary only).
- **No schema migration** (165 → 165), so the runner skips the backup.
- **Server-only track:** only `apps/server/src/personal/browser` changed, plus the version files (`scripts/personal/app-version.txt` and the version line of `apps/hbots-mobile/package.json`). No APK, no emulator QA, `latest.json` stays on 1.67.87.

Built by Opuser for Opusito (task 37610fd7). Harout approved both fixes after the diagnosis.

## Why

Sites kept blocking the bots' shared Brave or asking it to prove it is human. Recent real cases: `sso.garmin.com` stuck on Cloudflare's "Just a moment…" (7 Dec), cinelite's Turnstile failing with 600010 (5 Dec), and eBay listing pages (16 Nov).

The diagnosis (`/home/harout/.personal-bots/dev/personal-workspace/brave-diag/REPORT.md`, 10 launch variants plus controls on bot-detection pages) found two causes:

1. **`--remote-debugging-port` makes Brave 158 report `navigator.webdriver = true`** on every page, even with no client attached. Cloudflare, fingerprint.com, browserscan and sannysoft all flag it. `--disable-blink-features=AutomationControlled` clears it. With the flag, our exact headed launch with Playwright attached went from stuck to passing the Cloudflare challenge.
2. **Headless is blocked on its own terms.** Cloudflare blocked every headless variant, even with webdriver, user agent and window size fixed (software GPU, no pointer). The shared Brave fell back to headless whenever hbots started it with no desktop session (for example at boot, before login).

## What changed

- **`sharedBrowser.ts`:** the shared Brave launch adds `SHARED_BRAVE_EXTRA_ARGS` = `--disable-blink-features=AutomationControlled`. With no desktop session, the launch waits up to 20 s for one (`waitForGraphicalSession`, polling every 500 ms) and starts Brave with a window as soon as it appears. If none appears, it fails with the new shared attach reason `no-desktop-session` and never spawns Brave headless.
- **`headlessMode.ts`:**
  - `resolveBrowserHeadless(env)` is true only for the explicit operator or test override `T3CODE_PERSONAL_BROWSER_HEADLESS=1`. A missing session no longer makes it true. `T3CODE_PERSONAL_BROWSER_HEADED=1` still pins headed.
  - New `waitForGraphicalSession` (bounded, injectable clock), `DESKTOP_SESSION_WAIT_MS` (20 s) and `NO_DESKTOP_SESSION_MESSAGE`.
  - Removed an `oxlint-disable` comment that was already unused on main (the pre-commit lint refused it).
- **`browserBackend.ts`:** new reason `no-desktop-session`. The bot is told: "The laptop's desktop session is not up yet, so the browser cannot open its window. Try again in a minute; if it keeps failing, Harout needs to log in on the laptop."
- **Retry, no hang:** a failed attach leaves the browser not connected. `ensureLaunched` runs again on the bot's next browser call, so the error can be retried. The longest wait is 20 s for the session, plus the existing 15 s port wait.
- **`browserLaunch.ts`** (owned backend): when the mode is not pinned, it does the same bounded wait and gives the same retryable error instead of launching headless.
- **`PersonalBrowser.ts`:** doc comments only.
- **Unchanged:** `htmlRender` / headless Chrome and the preview contexts (`preview/ServerBrowserContexts.ts`).
- **Tests:**
  - `headlessMode.test.ts`: never headless without the override; the switches; the wait returns at once, picks up a late session, and stops at its deadline.
  - `sharedBrowser.test.ts`:
    - the flag is in every launch;
    - a late session gives a headed launch;
    - no session gives `no-desktop-session` with no spawn and a bounded wait;
    - a boot-like environment never gives `--headless=new`;
    - `T3CODE_PERSONAL_BROWSER_HEADLESS=1` still launches headless with no wait.
- **Version:** 1.67.88.

## Verification

- **Proof on the release code (`aa9fc3a99d`):**
  - Script: `dev-team/qa/hbots-16788/proof/proof-16788.mjs`. It loads this commit's own `sharedBrowser.ts`, `driver.ts` and `headlessMode.ts` (Node type stripping).
  - Part A: the product's `makePlaywrightDriver().attach()` does the launch, so the real session lookup, headless decision and launch args are used. Only the final spawn goes through `hyprctl` to a hidden special workspace with a throwaway profile. Then the product's own `newPage`/`goto` visits the test pages.
- **Headed launch, Playwright attached (run 1 `proof/proof-run1.json`, run 2 `proof/proof-run2.json`):**
  - Args: `--remote-debugging-port=0 --no-first-run --no-default-browser-check --disable-blink-features=AutomationControlled`, no `--headless=new`.
  - `navigator.webdriver` false on every page.
  - bot.sannysoft.com: every row passed, including WebDriver (New) "missing (passed)".
  - fingerprint.com: Bot "Not detected" (Developer Tools "Yes" while attached, Suspect Score 11).
  - browserscan: Test Results "Normal", with CDP and WebDriver both "Normal".
  - **Cloudflare challenge (scrapingcourse.com/antibot-challenge): "You bypassed the Antibot challenge! :D" in both runs.**
  - Before (1.67.87 launch, diagnosis V1 `brave-diag/results/V1_current_headed`): the same challenge page stayed on "Performing security verification", and browserscan said "Robot".
  - Google `/search` still shows "unusual traffic" (IP reputation, see below).
  - Screenshots: `proof/probe.png`, `sannysoft.png`, `fingerprint.png`, `cfchallenge.png` (run 1). In run 2 the screenshots timed out on the background tab of a hidden workspace, but the page text was read.
- **No-display case never produces `--headless=new`** (Part B, real `discoverGraphicalSession` on an empty runtime dir, spawn is a spy, `proof/proof.log`):
  - **B1** (boot-like environment, no `DISPLAY` or `WAYLAND_DISPLAY`, empty `XDG_RUNTIME_DIR`): `no-desktop-session` after 20004 ms, with its retry message. Nothing spawned.
  - **B2** (a `wayland-1` socket appears after 3 s): headed launch at 3008 ms with `--disable-blink-features=AutomationControlled --ozone-platform=wayland`, no `--headless=new`.
  - **B3** (`T3CODE_PERSONAL_BROWSER_HEADLESS=1`): the operator override still launches `--headless=new` at once.
  - **B4** (`T3CODE_PERSONAL_BROWSER_HEADED=1`, no display): `no-desktop-session` after 20002 ms. Nothing spawned.
- **Staged artifact:**
  - `proof/staged-bundle-extract.txt` holds the code from `releases/aa9fc3a99d35/dist/server-Cf6G0-72.mjs`: `SHARED_BRAVE_EXTRA_ARGS`, the override-only `resolveBrowserHeadless`, `waitForGraphicalSession`, and the `no-desktop-session` throw in `ensureSharedEndpoint`.
  - `--headless=new` appears only in the override branch there and in `htmlRender` (unchanged).
- **Tests:** `vp test run src/personal/browser src/preview` in the worktree: 43 of 44 files pass. The one failure, `src/preview/ServerBrowserPage.test.ts`, is environmental: Playwright's headless shell is not in `~/.cache/ms-playwright` outside the gate runner, and nothing under `src/preview` changed. Server typecheck PASS. Lint and format are clean on the changed files (pre-commit hook).
- **Gates** (`gates-linux.scoped.json`, full, untiered, server-only track) on `aa9fc3a99d35`:
  - Run 1: preflight, `hbots-mobile`, `server-tests` (90 selected files) and `server-tsc` PASS. `e2e` passed 11 of 12 journeys, then hit the 600 s suite cap at machine load about 30 (other jobs' emulators were running). Logs: `dev-team/qa/hbots-16788/gates-run1.log`, `e2e-run1.log`.
  - Rerun `--gates e2e --merge`: 12 of 12 journeys PASS in 441 s.
  - Evidence PASS (below). `emulator-free.sh`: "emulator free".
- **No live change during the build:** the live shared Brave was not touched, personal-bots was not restarted, and every test Brave was stopped (`braveStopped: true`).

## Not changed / known limits

- A shared Brave that an older version already started headless (before this release) is still attached as it is. This release does not kill or restart Harout's browser. The live shared Brave was headed under Hyprland during the diagnosis.
- Google's "unusual traffic" page still shows for this home IP with every launch flag, including the fixed one. In the diagnosis, the first hit came from a `webdriver=true` variant, and after that the IP stayed flagged for every variant. That is IP reputation, which this release does not clear. It should decay once `webdriver=true` traffic stops.
- fingerprint.com still shows "Developer Tools: Yes" while Playwright is attached, but its Bot verdict is "Not detected" and Cloudflare passes.

## Gate evidence

<!-- gate-evidence:begin sha=aa9fc3a99d3526382ae9d28d91f00413d26b37cb release=aa9fc3a99d35 json-sha256=ebc1e8c9dfc5d622f602275689ae1c156a55e68996651259a1fda03c4c2c3f71 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/personal/browser/PersonalBrowser.ts, apps/server/src/personal/browser/browserBackend.ts, apps/server/src/personal/browser/browserLaunch.ts, apps/server/src/personal/browser/headlessMode.test.ts, ...; selected 90 test files
- server-tsc: PASS, exit 0
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: SKIPPED, skip: no changed path is an input of parity: apps/web, apps/hbots-mobile, packages/personal-client, scripts/personal/parity (not apps/hbots-mobile/package.json, scripts/personal/parity/parity.json)
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner
- e2e: PASS, selected: e2e inputs changed: apps/server/src/personal/browser/PersonalBrowser.ts, apps/server/src/personal/browser/browserBackend.ts, apps/server/src/personal/browser/browserLaunch.ts, apps/server/src/personal/browser/headlessMode.test.ts, ...; selected 12 journeys

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 441 s wall, 441 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 6725 MB, swap growth 0 MB, peak load 24.7
  e2e                  selected start    0 s    441 s   1 job  PASS  |############################################################
```

<!-- gate-timing:end -->
