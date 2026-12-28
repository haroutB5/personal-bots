# 1.68.25: a bot waiting for a release can no longer hold it up

Branch `release/hbots-16825` from main `5f676de2dbe` (1.68.24). Fix commits `52a56a2366e` and `315dac0cac3`. Built by Opuser, reviewed and prepared by Opusito on 28 Dec 2026 with `hbots ship`.

- Rollback `04e80c0d0a2f` (live 1.68.24).
- No schema change. Track: server only, the phone app stays on 1.68.23.
- Release tools change: after it is live, run `release-install.mjs --apply` (heavy-job.sh, runner `lib/idle.mjs` and `lib/activity.mjs`).

## What changes for Harout

- A bot that is refused work while a release waits ends its turn, and hbots wakes its chat when the release is live, rolled back or stopped.
- A bot that still tries to wait for the release in a loop is refused (Claude bots). A wait that already runs stops counting as work.
- The "still waiting" notice names the bot, chat and task that hold the release.

## The fault

- 1.68.24 was armed at 10:56 and went live at 12:05 on 28 Dec. A bot waited in a background loop for the release, and the release waited for that bot.
- A refused bot was told to go on after the release notice, but only the chat that asked for the release gets one.

## How it works

- `heavy-job.sh` and the Claude hook note the chat in `run/release-waiters/`. The notice sweep wakes it once no `hbots-release-run-*` unit is active. One message per chat, also after a server restart in between.
- For a delegated task the chat at the top of its chain is woken. A cancelled task wakes nobody.
- `heavy-job.sh` promises a wake-up only while the running server says it can do it, so an older server keeps the old text.
- The idle decision is unchanged. The new names in `server-activity.json` are text only.

## Not proven

- The wake-up for a delegated task with real bots (unit tests only).
- Codex and OpenCode bots: the hook is Claude only.
- A wait hidden in a script file or a Python loop is not seen.

## Gate evidence

<!-- gate-evidence:begin sha=cb27870739fd81c0e78822005c0e3fae2f2f94f6 release=cb27870739fd json-sha256=8eb7e02c435a2c177ab2d3a1454029b3882302e4f332df42d1864b71d255e8c3 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts, apps/server/src/personal/activity/ServerActivityReport.test.ts, apps/server/src/personal/activity/ServerActivityReport.ts, apps/server/src/personal/providerHooks/claudeQueryOptions.test.ts, ...; selected 251 test files
- server-tsc: PASS, exit 0
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- e2e: PASS, selected: e2e inputs changed: apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts, apps/server/src/personal/activity/ServerActivityReport.test.ts, apps/server/src/personal/activity/ServerActivityReport.ts, apps/server/src/personal/providerHooks/claudeQueryOptions.test.ts, ...; selected 12 journeys
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: SKIPPED, skip: no changed path is an input of parity: apps/web, apps/hbots-mobile, packages/personal-client, scripts/personal/parity (not apps/hbots-mobile/package.json, scripts/personal/parity/parity.json)
- release-tools: PASS, selected: release-tools inputs changed: apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts, apps/server/src/personal/activity/ServerActivityReport.test.ts, apps/server/src/personal/activity/ServerActivityReport.ts, apps/server/src/personal/providerHooks/claudeQueryOptions.test.ts, ...; selected 23 test files

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 763 s wall, 1088 s if serial; budget 5 of 12 cores, server lanes 7; min MemAvailable 2413 MB, swap growth 1554 MB, peak load 31.9
  pre-gate             checks   start    0 s     27 s   8 jobs PASS  |##
  server-tests         selected start   57 s    704 s  22 jobs PASS  |    #######################################################
  server-tsc           whole    start  761 s      2 s   1 job  PASS  |                                                            #
  web-tests            skip     start    0 s      0 s   0 jobs SKIP  |
  web-tsc              skip     start    0 s      0 s   0 jobs SKIP  |
  e2e                  selected start  291 s    113 s   1 job  PASS  |                       #########
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start   32 s    148 s   3 jobs PASS  |   ############
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               skip     start    0 s      0 s   0 jobs SKIP  |
  release-tools        selected start  196 s     95 s   1 job  PASS  |               #######
```

<!-- gate-timing:end -->
