# 1.68.24: a question that starts a long turn gets its answer at once

Branch `release/hbots-16824` from main `189ed08c9c7` (1.68.23). Fix commit `020ff5d18ea`. Prepared by Opusito on 28 Dec 2026 with `hbots ship`. Harout's OK, 28 Dec 2026: "Leave it, just ship 1.68.24".

- Rollback `80f6f7449571` (live 1.68.23).
- No schema change. Track: server only, the phone app stays on 1.68.23.

## What changes for Harout

- A message sent while a bot waits on background work gets its answer within seconds, also when the bot then works on for a long time. In 1.68.23 only a message written into a running turn did.

## The fault

- Fable's LineCall chat, 28 Dec 10:09: the turn had ended while helpers still ran, so "Done?" started a turn of its own. Fable answered with `send_to_user` 15 s later. The server refused it, because `owesMidTurnReply` left out the message that starts a turn.
- A steering restart makes the mid-turn message the starter of the run, so its answer was lost the same way.
- Now every owner message in the turn counts for one answer, the first one included. App-written messages still count for none. Answers sent before the turn began (while its message was queued) no longer count against it.
- The app rule for bots names the case too. App rules 8,647 -> 8,679 bytes.

## Not proven

- The answer live with Codex, OpenCode and Antigravity bots.
- A voice call in which a bot answers this way.

## Gate evidence

<!-- gate-evidence:begin sha=04e80c0d0a2f5c706adcff6ea126c2414d8dccab release=04e80c0d0a2f json-sha256=eb570f9d34b756b2ebd98068b38d67f0c94974621db6c96916b1ad36ea3353ad result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/mcp/toolkits/message/handlers.ts, apps/server/src/personal/agentContextBudget.json, apps/server/src/personal/engine/PersonalEngine.ts, apps/server/src/personal/engine/PersonalEngineV2.reads.test.ts, ...; selected 258 test files
- server-tsc: PASS, exit 0
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- e2e: PASS, selected: e2e inputs changed: apps/server/src/mcp/toolkits/message/handlers.ts, apps/server/src/personal/agentContextBudget.json, apps/server/src/personal/engine/PersonalEngine.ts, apps/server/src/personal/engine/PersonalEngineV2.reads.test.ts, ...; selected 12 journeys
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: SKIPPED, skip: no changed path is an input of parity: apps/web, apps/hbots-mobile, packages/personal-client, scripts/personal/parity (not apps/hbots-mobile/package.json, scripts/personal/parity/parity.json)
- release-tools: PASS, selected: release-tools inputs changed: apps/server/src/mcp/toolkits/message/handlers.ts, apps/server/src/personal/agentContextBudget.json, apps/server/src/personal/engine/PersonalEngine.ts, apps/server/src/personal/engine/PersonalEngineV2.reads.test.ts, ...; selected 9 test files

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 512 s wall, 792 s if serial; budget 5 of 12 cores, server lanes 7; min MemAvailable 9251 MB, swap growth 220 MB, peak load 21.6
  pre-gate             checks   start    0 s     19 s   8 jobs PASS  |##
  server-tests         selected start   19 s    221 s  22 jobs PASS  |  ##########################
  server-tsc           whole    start  240 s      3 s   1 job  PASS  |                            #
  web-tests            skip     start    0 s      0 s   0 jobs SKIP  |
  web-tsc              skip     start    0 s      0 s   0 jobs SKIP  |
  e2e                  selected start  397 s    115 s   1 job  PASS  |                                               #############
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start   19 s    378 s   3 jobs PASS  |  ############################################
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               skip     start    0 s      0 s   0 jobs SKIP  |
  release-tools        selected start  207 s     56 s   1 job  PASS  |                        #######
```

<!-- gate-timing:end -->
