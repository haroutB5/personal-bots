# 1.67.74: computer_* tools back, bots told only about tools they can list, device_close safe to repeat

Built on 1.67.72, then merged with 1.67.73 (trunk `6fb6fb67ce`, live release `7195962f53bd`) in `56f9f7f24d`; see "On 1.67.73". Branch `opuser/hbots-16774`, built in worktree `_wt/hbots-slot-2`. **No migration** (schema unchanged, 165/165). The server and `packages/provider-*` changed, and the phone bundle imports `provider-core`, so the gate planner calls this a full release with the signed arm64 APK.

Built by Opuser for Opusito on Harout's request: "make sure everything else is working correctly and there aren't any hidden tools not working".

## What changed

**P0: the 13 `computer_*` tools are back (`3c07c8d962`).**

- **What broke.** Merge `29b9d2fb99` (upstream `6577c6b618`) rebuilt `McpHttpServer.layer` and left out `DesktopToolkitRegistrationLive`. The handlers, `PersonalDesktop` and every guard were still there, and the prompts still told bots to use the tools. Nothing served them.
- **Two more drops in the same rebuild.**
  - The secret guard was missing on upstream's `toolkitRegistration` and `imageToolRegistration`, which 1.66.0 (`d1c297e84b`) had put on every tool. It is back as `withSecretGuard`.
  - The compact advertised schema was missing on the bots' own toolkits (`d593f68325`). `guardMcpServer` lost `advertisedMcpTool`, so bots, personal, connections and desktop-standard tools went back to their full codec schemas. That was about 4.9 KB more per bot session, including the JSON-string fallbacks that invite stringified input. `guardedToolkit` advertises `advertisedJsonSchema` again, and decoding still uses the full schema. The new served-schema assertion fails on the old guard (`qa/hbots-16774/advertised-schema-red.log`).
- **The desktop guards are intact.** The merge touched only imports and `requireMcpThread` in the desktop code. The files from `854194e20b`, `8c2b0be031`, `a7f0332941` and `707367a467` are either unchanged since or changed only by later fixes. The guard tests pass in the gates.
- **What else the merge removed, and where it went.**
  - The personal `PB_SECRET_` shell environment and the `PERSONAL_MCP_TOKEN_ON_ARGV` kill switch moved to `provider-core/server/mcpSession.ts`.
  - The "bots" and "personal" capabilities and the server browser host's ranking are still present.
  - The v1 provider adapters were replaced by the v2 port (`7e012597a9`).

**Registrations say what they register (`3c07c8d962`, `mcpRegistrations.ts`).** Every registration layer in `McpHttpServer` is wrapped in `registers([Toolkits], layer)`. `mergeRegistrations` throws for an unmarked layer, so the served tool set can be read from `McpHttpServer.layerRegistrations` itself rather than from a hand-kept list.

**Permanent test (`PersonalToolRegistrations.test.ts`).** It compares the served set with every prompt a bot gets:

- for lead, member, group, task and routine bots;
- with device tools on and off, and the browser on and off;
- for the Claude, Codex, OpenCode 1 and 2, Cursor, ACP and Antigravity prompts, each built from the builders its adapter calls, in the adapter's order (OpenCode 2 and Antigravity added after review; a test fails if a provider drops out).

It also checks the `tool_search` description, the visible desktop tools and `t3_background_wait`, and the strings in `src/personal/**`. **24 of 24 fail on base** (`qa/hbots-16774/permanent-test-on-base.log`, with the annotation-only diff in `base-proof-annotation.diff`), and 24 of 24 pass here.

**The T3 orchestration prompt (`a0bc1ce54f`).** Personal bots were told about tools they never see:

- `t3_thread_*`, `task_status`/`task_cancel` and `orchestrator_capabilities`;
- `schedule_task`, `create_threads`, `t3_workflow_*`;
- the pull-request tools, PR linking and the worktree tools.

They now get personal sections: subagents through the native tool, background work, visuals and devices. This covers Claude, Codex (developer instructions), OpenCode 1 and 2, Cursor, ACP and Antigravity, all without PR linking. The desktop T3 prompt is unchanged.

**`t3_background_wait`: listed for Claude bots only.** Claude bots' prompts already tell them to mark background commands with it (`CLAUDE_BACKGROUND_WAIT_INSTRUCTIONS`), so a task stays Working until the command ends. Hiding it left that instruction pointing at nothing. Its description says "Claude only" and only the Claude adapter supports it, so after review a session gets the new `background-wait` MCP capability only when its adapter's driver is `claudeAgent` (`ProviderSessionManager`), and `tools/list`, `tool_search` and `tool_call` hide the tool without it (`personalBotListingOptions`). It is the only `t3_*` tool a bot can list.

**Deferred exposure (`McpToolExposure.ts`, `personalToolVisibility.ts`).**

- **The `tool_search` description is generated** from the tools the widest personal bot can list: families as globs (`preview_*`, `computer_*`, `device_*`, `*routine*`, …), then every other tool by name. It no longer names threads, projects, worktrees, `schedule_task` or pull requests. A family a narrower bot lacks finds nothing.
- **Direct for deferring bots** (17 tools): the 12 from before, plus `use_login`, `request_login`, `request_secret`, `secret_request` and `request_browser_help`. These are the password, key, sign-in and blocked-page paths, so a bot never needs a search to reach them.
- **Still one search away**, with no secret or pause behind them: `close_browser`, `notify_user`, `stop_task`, `list_bot_chats` and `read_chat_history`. The deferred list must stay under a third of the eager size (17,822 B of 51,215 B).

**`tools/list` (`McpHttpServer.ts`).**

- It passes `hasPreview`, so the browser tools are listed only when the session has the preview capability, as tool_search and tool_call already did.
- Scope resolution fails closed. When the bot lookup fails, it uses the scope the session was registered with. With none, a session with the "bots" capability gets the member scope, never the desktop's full list.

**`device_close` (`22028cb183`).**

- **Why it failed.** Live failed 19 times: agent-device's release or the hub's power-off answered `request_failed`. 16 of 17 were the power-off, mostly for an emulator that was already gone. The session stayed registered, so every retry failed the same way.
- **The fix.** The MCP tool now closes best-effort (`DeviceService.close(input, { bestEffort: true })`). An unconfirmed step is logged and reported in the note ("… so it may still be running. Call device_list to check; closing again here finds nothing open."), and the session ends. A second close says "nothing to close". The panel keeps upstream's strict, retryable close (`a17ab2e984`).
- **Tests.** Best-effort close on a reject, an HTTP error and a malformed answer, then a clean repeat. A power-off the hub does not confirm. The `closeNote` texts.

**Codex: no `t3-code-direct` server for bots.** A bot's tools come through the scoped `t3-code` server only.

**Live tool check (`scripts/personal/e2e/toolCheck.mjs`, fake CLI `MCPPROBE`).** On a throwaway server, it drives each bot kind:

- lead: Assistant's chat;
- member: Researcher's chat;
- task: the Developer, delegated by the Researcher;
- routine: the Assistant's event routine, fired by its hook file;
- group: Developer and Researcher.

Each kind lists its tools over MCP and calls the harmless read-only ones. The desktop step is off by default: only with `--desktop` (which prints a warning first) does the lead call `computer_screenshot`, `computer_cursor_position`, then `computer_release` on the real desktop of the machine running it. Every kind still has to list the 13 `computer_*` tools either way. The reports never contain image data.

## On 1.67.73

**Merged, not rebased (`56f9f7f24d`).** `origin/personal-bots/main` `6fb6fb67ce` (1.67.73, live release `7195962f53bd`) is merged into the branch, so no commit was rewritten and nothing was force-pushed. Four conflicts, as predicted:

- `scripts/personal/app-version.txt` and `apps/hbots-mobile/package.json`: kept 1.67.74.
- `agentContextBudget.json`: took 1.67.73's numbers, then re-measured in commits of its own (below).
- `fake-claude/cli.test.mjs`: kept both 1.67.74's MCPPROBE tests and 1.67.73's LONGPLAIN/LONGREPLY test.

**Agent context budget, re-measured on the merged head** (`qa/hbots-16774/merge/context-dump.json`). It includes 1.67.73's reminder rule, its disallowed built-ins, and the one tool fewer for non-Claude bots.

| Value                       | 1.67.73 | 1.67.74          | Commit                               |
| --------------------------- | ------- | ---------------- | ------------------------------------ |
| appRulesBytes               | 8,489   | 8,489            |                                      |
| claudeSystemAppendBytes     | 10,815  | 10,815           |                                      |
| codexAdditionalContextBytes | 16,896  | 12,863 (−4,033)  | `34e3ca4b2b`                         |
| mcpToolCount                | 79      | 79               |                                      |
| mcpToolListJsonBytes        | 65,688  | 65,762 (**+74**) | `1c6c9042e3`, **needs Opusito's OK** |

The +74 B is `device_close`'s description: "Safe to repeat: closing a device that is already closed or gone succeeds." It is the same +74 B as on 1.67.72 (`0d5ba858b0`). If it is refused, revert `1c6c9042e3` and drop that sentence.

**No bot prompt names a disallowed built-in (`3bd4f7a642`).** The permanent test now also fails if any provider's prompt, for any bot kind, names one of `PERSONAL_BOT_DISALLOWED_TOOLS` (`CronCreate`, `ScheduleWakeup`, `Workflow`, …), even as a "don't". None does: the only copy, "…Monitor or ScheduleWakeup" in the PR-linking rules, is not in a bot's Claude prompt. Proof that it can fail: forcing `pullRequestLinking` on for bots in `ClaudeAdapterV2` made 20 of 20 cases fail with `claudeAgent: ScheduleWakeup`; the change was then reverted. 1.67.73's new `create_routine` app-rule line passes the prompt-vs-tools test (45 of 45).

**1.67.73 review follow-ups folded in.**

- **A quoted value too long to read showed only "…" (`32a41959ab`).** For `MSG="<25k of prose>" ./run`, the open and the closed reading of the quote share no text. Where one reading hides a run that the others show, the cut now shows the shared start, then that run's marker: `[hidden]…`, or `echo hi && [hidden]…` on an approval card. The run counts as cut. This hides more, never less.
- **An apostrophe inside a single-quoted value (`32a41959ab`).** `DATA='{"note": "it's fine"}'` hid only up to `it'`. An apostrophe between two letters no longer ends the value, so the whole value is hidden. When no quote closes after it, the value ends where it did before.
- **`echo pw | sudo -S` (`32a41959ab`).** What `echo` or `printf` prints into `sudo -S` or `--stdin` is hidden, reading at most 200 characters.
- **The 3G probe's live line (`b26a19f60a`).** Applied `qa/hbots-16773/3g/probe-live-line-followup.patch`. It parses, and the `Screen.height` it uses exists, but it has not run on a phone in this release.

## Findings

| Finding                                                                                                                                       | Result                                                                 | Commit                     |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------- |
| P0: 13 `computer_*` tools not served                                                                                                          | Fixed; served for every kind, live screenshot, cursor and release work | `3c07c8d962`               |
| Secret guard missing on upstream registrations and image tools                                                                                | Fixed (`withSecretGuard`)                                              | `3c07c8d962`               |
| Bots' own toolkits on full schemas                                                                                                            | Fixed (compact again, red/green test)                                  | `d593f68325`               |
| Prompts name tools bots cannot list (`t3_thread_*`, `task_*`, `orchestrator_capabilities`, `schedule_task`, `create_threads`, PRs, worktrees) | Fixed in 7 providers; permanent test                                   | `a0bc1ce54f`, `3c07c8d962` |
| `t3_background_wait` named but hidden                                                                                                         | Listed for bots (the Claude prompt relies on it)                       | `3c07c8d962`               |
| `tool_search` description names hidden families                                                                                               | Generated from the personal-visible set                                | `3c07c8d962`               |
| Safety and end-your-turn tools deferred                                                                                                       | 5 made direct; 5 left deferred, justified above                        | `3c07c8d962`               |
| `tools/list` ignores `hasPreview`                                                                                                             | Passed                                                                 | `3c07c8d962`               |
| Scope resolution fails open                                                                                                                   | Fails closed (registered scope, then member)                           | `3c07c8d962`               |
| `device_close` failed 19×                                                                                                                     | Best-effort for agents, idempotent, tested                             | `22028cb183`               |
| Codex `t3-code-direct` for bots                                                                                                               | Skipped for bots                                                       | `a0bc1ce54f`               |
| No live check of what bots list                                                                                                               | `toolCheck.mjs` + `MCPPROBE`                                           | `234e21fd08`, `33954eb393` |
| Review P2: tool check screenshots the machine it runs on                                                                                      | Desktop step only with `--desktop`, with a warning                     | `329843bacf`               |
| Review P2: `device_close` note says the emulator is "most likely already gone"                                                                | Says it may still be running; check `device_list`                      | `329843bacf`               |
| Review P2: Antigravity and OpenCode v2 prompts not in the permanent test                                                                      | Both reuse covered builders; exact cases added                         | `329843bacf`               |
| Review P2: `t3_background_wait` ("Claude only") listed for every bot                                                                          | Claude bots only (`background-wait` capability)                        | `329843bacf`               |
| 1.67.73: prompts must not name its disallowed built-ins (`CronCreate`, `ScheduleWakeup`, …)                                                   | None does; permanent test added (red/green)                            | `3bd4f7a642`               |
| 1.67.73 follow-up: a quoted value over 20,000 characters showed only "…"                                                                      | Shows the shared start and `[hidden]…`                                 | `32a41959ab`               |
| 1.67.73 follow-up: an apostrophe ended a single-quoted value (`'it's'`)                                                                       | An apostrophe between letters does not                                 | `32a41959ab`               |
| 1.67.73 follow-up: `echo pw \| sudo -S` showed the password                                                                                   | Hidden                                                                 | `32a41959ab`               |
| 1.67.73 follow-up: the in-tree 3G probe timed an older turn's line                                                                            | Saved patch applied (not run on a phone)                               | `b26a19f60a`               |
| 1.67.73 follow-up: approval-card reveal; cold-start double subscribe                                                                          | Justified: Known, left for later                                       | -                          |

## Live tool check

| Kind    | Listed | Called | Refused (expected)       | Problems |
| ------- | ------ | ------ | ------------------------ | -------- |
| lead    | 67     | 10     | list_bot_chats, get_task | none     |
| member  | 63     | 10     | get_task                 | none     |
| group   | 65     | 10     | get_task                 | none     |
| task    | 63     | 10     | get_task                 | none     |
| routine | 67     | 10     | list_bot_chats, get_task | none     |

On a throwaway server of `32a41959ab68` (`qa/hbots-16774/toolcheck-32a41959ab68/`), without `--desktop`, so no `computer_*` tool was called. Every kind lists the 13 `computer_*` tools and `t3_background_wait` (the fake CLI is a Claude bot), and no other `t3_*` tool. `delegate_task` and `request_secret` are the bots' versions. `update_project` is listed only for the lead and its routine, and `call_vote` only for the group. No call answered "No such tool". The refusals are the expected answers to harmless input: `get_task` on a made-up id, and the lead's own `list_bot_chats`.

Before the merge, on `d593f6832536`, the lead's desktop step ran once (`computer_screenshot`, `computer_cursor_position`, `computer_release`, all ok: `qa/hbots-16774/toolcheck-d593f6832536/`). The same check against **live 1.67.72** (`cfac6bf9e9ff`) fails for every kind: no `computer_*` and no `t3_background_wait` (`qa/hbots-16774/toolcheck-base-1.67.72/tool-check.md`).

## Known and left for later

- **The `tool_search` description is one string for every bot.** It is generated from the widest bot (a lead in a group, with browser and device tools on). A narrower bot can search a family it lacks; the search then finds nothing, and `tools/list` and `tool_call` stay scope-filtered.
- **ACP always adds the browser section**, even with preview off (`t3AcpPromptWithInstructions`). Antigravity runs on the ACP adapter, so this applies to it too. No bot runs on ACP today.
- **The guarded personal toolkits still lack upstream's tool analytics and spans.** They have the secret guard and the compact schema, but not `withToolAnalytics` or `withToolSpans`. That would also mean moving them to `decodeAsAdvertised`, which changes decoding, so it is left out of this release.
- **The agent context budget measures `ADVERTISED_TOOLKITS`**, not the served list, so it could not see the schema drop above. The permanent test now checks the served toolkits, and the HTTP test checks the served schemas.
- **Pre-existing failures, not from this release.**
  - **`personalV1Wire.test`.** `OrchestrationThreadShell` gained `usageLimit` in `7851cb7672`, after `7e012597a9` vendored the v1 wire. This is live since 1.67.72, and no gate runs it.
  - **10 `provider-opencode` tests** in `usage.test` and `driver.test`: SQLite worker, a 5 s timeout and an HTTP-probe `die`. They fail the same way with this release's opencode edits stashed, and no gate runs them.
  - **The `OpenCode2Server.ts:183` typecheck warning.**
- **Pi and Muse are unchanged.** No bot uses them.
- **From 1.67.73's review, left for later:** a way to reveal a masked approval card's details, and the cold-start double subscribe when streaming is on.
- **The 3G probe fix (`b26a19f60a`) has not run on a phone** in this release; it changes only the QA probe.
- **The context budget's Claude figure includes the PR-linking rules**, which a bot's real Claude prompt leaves out (`ClaudeAdapterV2`, `pullRequestLinking: input.personal === undefined`). It overstates by that block; the figure is unchanged from 1.67.73.
- **A single-quoted value with an apostrophe between letters now runs to the next closing quote.** A shell would end the quote in `'it's'` after `it`. Bot commands rarely rely on that, and the change only hides more.

## Release notes for the phone

Bots can use your PC again: the computer tools (screenshot, click, type and the rest) were missing since an earlier update. Bots are no longer told about tools they cannot use, and their tool search lists only tools they have. Closing an emulator that is already gone no longer fails over and over. Secret and sign-in tools are now ready at once instead of one search away. A very long command now shows where it is hidden instead of only "…", and a password echoed into sudo is hidden.

## Verification

All on the merged head `32a41959ab68` (release `32a41959ab68`), unless marked.

- **Gates** (full phone track, run from `apps/server` with every `PB_SECRET_*` unset, nothing else running; 852 s, peak load 10.2), all pass:
  - server-tests: 395 files selected, 6581 passed, 3 skipped;
  - server-tsc and web-tsc;
  - web-tests: 3066;
  - personal-client: 1134;
  - hbots-mobile: 2178;
  - parity;
  - e2e: 12/12 journeys.
- **Skipped by scope**: hbots-mobile-kotlin and release-tools. No changed path is one of their inputs.
- **Signed arm64 APK**, built last on its own: sha256 `821acd1d2011569fbc63bdb71d311bb30be59f6c91c3016cd7c51da2a1e9029f` (`qa/hbots-16774/hbots-1.67.74-arm64-release.apk`).
- **Emulator flows**: 14 of 14 pass on the x86_64 QA APK of `32a41959ab68` (all flows, no `--tier`, 262 s; `qa/hbots-16774/emulator/hbots-16774-release-qa-32a41959ab68-20261130T114335Z`).
- **Live tool check**: passed for all 5 kinds without `--desktop` (above). The same check fails on live 1.67.72.
- **Permanent test**: 45 of 45 pass, including the new disallowed-built-ins cases. Before the merge, 24 of 24 failed on base. The served-schema assertion fails on the old guard.
- **Agent context budget**: measured as above (`qa/hbots-16774/merge/context-dump.json`).
- **Not run by any gate**: `DeviceService.test.ts` (with `McpDeviceToolkit.test.ts`, 84 of 84 pass: `qa/hbots-16774/merge/device-tests.log`) and the fake CLI's `cli.test.mjs` (14 of 14 pass, both sides of the merge: `qa/hbots-16774/merge/fake-cli-tests.log`).

<!-- gate-evidence:begin sha=32a41959ab68ef37d27914314379818542797548 release=32a41959ab68 json-sha256=0bce1fb27de37d67331b0660f090cb643f341bd411f158561a07a4292c391f88 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/device/DeviceService.test.ts, apps/server/src/device/DeviceService.ts, apps/server/src/mcp/McpDeviceToolkit.test.ts, apps/server/src/mcp/McpHttpServer.test.ts, ...; selected 395 test files
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, selected: e2e inputs changed: apps/server/src/device/DeviceService.test.ts, apps/server/src/device/DeviceService.ts, apps/server/src/mcp/McpDeviceToolkit.test.ts, apps/server/src/mcp/McpHttpServer.test.ts, ...; selected 12 journeys
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner
- not run by any gate: apps/server/src/device/DeviceService.test.ts
- not run by any gate: scripts/personal/testing/fake-claude/cli.test.mjs

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 852 s wall, 1755 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 13364 MB, swap growth 6 MB, peak load 10.2
  preflight            guards   start    0 s     11 s   1 job  PASS  |#
  server-tests         selected start   11 s    714 s  12 jobs PASS  | ##################################################
  server-tsc           whole    start  323 s    361 s   1 job  PASS  |                       #########################
  web-tests            whole    start  674 s    102 s   1 job  PASS  |                                               #######
  web-tsc              whole    start  565 s    109 s   1 job  PASS  |                                        ########
  e2e                  selected start   11 s    312 s   1 job  PASS  | ######################
  personal-client      whole    start    0 s     51 s   1 job  PASS  |####
  hbots-mobile         whole    start  776 s     76 s   1 job  PASS  |                                                       #####
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start  587 s     19 s   1 job  PASS  |                                         #
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
```

<!-- gate-timing:end -->
