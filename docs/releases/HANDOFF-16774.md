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
- **An apostrophe inside a single-quoted value (`32a41959ab`, corrected in `04fc23d677`).** `DATA='{"note": "it's fine"}'` hid only up to `it'`. An apostrophe between two letters no longer ends the value, so the whole value is hidden. As first built it leaked; see "Review of 32a41959ab68".
- **`echo pw | sudo -S` (`32a41959ab`, widened in `04fc23d677`).** What `echo`, `printf` or `yes` prints into `sudo -S` or `--stdin` is hidden, reading at most 200 characters.
- **The 3G probe's live line (`b26a19f60a`).** Applied `qa/hbots-16773/3g/probe-live-line-followup.patch`. It parses, and the `Screen.height` it uses exists, but it has not run on a phone in this release.

## Review of 32a41959ab68

**P1, a new leak against 1.67.73, fixed (`04fc23d677`).** The letter-apostrophe-letter rule read a shell join (`'a'b`) as part of the value. The value then ran on to the next value's opening quote and took it as its closing one, so `API_TOKEN='a'b && GH_TOKEN='s3cr3t value'` showed `s3cr3t value'`. 1.67.73 hid both values. The review's fuzz found 2,074 such cases in 300,000. Two changes:

- **The longer reading is narrower.** It stays on one line. Any double quotes inside it must close. It ends only at a quote that reads as a closing one: not after `=`, `:`, `$`, a space, a bracket or a separator, and followed by a space, a separator, a bracket or the end. Otherwise the value ends at the next quote, as in 1.67.73.
- **Both readings, the one that hides more.** That alone still left 54 cases in 200,000 of a wider fuzz. In those, a later rule's longer reading hid a value whose quote 1.67.73's earlier value had reached past. So where the readings can differ (the text has an apostrophe between letters, or `sudo`), `redact` also masks with 1.67.73's rules and hides every run that either reading hides. Other text costs one pass, as before.

Kept: `PASSWORD='it'sXsecret'` and `DATA='{"note": "it's fine"}'` are hidden whole, and `echo 'a' 'b'` and `git commit -m 'don't stop'` are unchanged.

**Results:**

- The review's fuzz (300,000 cases): 0 regressions.
- A wider differential fuzz of up to three joined values (3 × 200,000): 0. It is in `qa/hbots-16774/p3/fuzz3.mjs`.
- The review's cut fuzz: 0.

**Permanent test** (`apps/server/src/personal/secretRedaction.baseline.test.ts`). It runs against a frozen copy of 1.67.73's masker (`secretRedaction.baseline.ts`, test only): 20,000 cases of the review's sweep, 16,000 joined, and 6,000 cut, about 1.3 s. It fails if any secret 1.67.73 hid shows. On `32a41959ab68`'s masker it fails: 269 in the review's sweep alone (`qa/hbots-16774/p3/moved-red-32a41959ab68.log`). It was first written in `packages/contracts`, but no gate runs that package's tests, so the gates of `fc57bb1274a2` listed it as "not run by any gate". `63d2f1826e` moved it next to `secretRedaction.test.ts`, where server-tests selects it. The tool-name scan of `src/personal` then read the frozen masker's regexes as text a bot is sent; `77e83700f6` skips that one file by name.

**Cost.** Worst-case inputs of 200 KB stay linear, at 30 to 70 ms with no cap (`qa/hbots-16774/p3/perf3.mjs`). A first version checked overlaps in quadratic time and took 595 ms; it was fixed before commit.

**P2:**

1. **The built-ins test could pass on an empty prompt (`fc57bb1274`).** Each provider's prompt must now contain the bot's own instructions and the `create_routine` app rule. A blanked Claude prompt fails it (`qa/hbots-16774/p3/registrations-red-empty-prompt.log`). A new case also scans every served tool's description and input schema, plus `tool_search`'s description, for disallowed built-ins. None names one.
2. **`t3_background_wait` is refused at call time too (`fc57bb1274`).** A bot session without the `background-wait` capability (any bot not on Claude) gets `tool_call`'s error, "Tool 't3_background_wait' is not available to this bot.", whether it calls the tool directly or through `tool_call`. A Claude bot, and a thread that is not a bot, still reach the wait. There is an HTTP test on the real orchestrator handler; without the gate it fails (`qa/hbots-16774/p3/call-gate-red.log`). Other hidden tools stay listing-only (see Known).
3. **More `sudo -S` forms are hidden (`04fc23d677`):** `| /usr/bin/sudo -S`, `| env sudo -S`, `yes pw | sudo -S`, and `sudo -S … <<< pw`. A heredoc and `cat <<< pw | sudo -S` are left in Known.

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
| Review of 32a41959ab68, P1: `'a'b` ran into the next value, which showed (new leak against 1.67.73)                                           | Fixed; both readings; differential test against 1.67.73 (red/green)    | `04fc23d677`               |
| Review of 32a41959ab68, P2: built-ins test could pass on an empty prompt; tool descriptions not scanned                                       | Markers asserted; served tools scanned                                 | `fc57bb1274`               |
| Review of 32a41959ab68, P2: `t3_background_wait` hidden only from the listing                                                                 | Refused at call time too (red/green)                                   | `fc57bb1274`               |
| Review of 32a41959ab68, P2: `<<< pw`, `/usr/bin/sudo`, `env sudo`, `yes pw` into `sudo -S`                                                    | Hidden; heredoc and `cat <<<` in Known                                 | `04fc23d677`               |
| Gates of fc57bb1274a2: the 1.67.73 comparison test was in no gate                                                                             | Moved to server-tests; green, and red on 32a41959ab68                  | `63d2f1826e`, `77e83700f6` |

## Live tool check

| Kind    | Listed | Called | Refused (expected)       | Problems |
| ------- | ------ | ------ | ------------------------ | -------- |
| lead    | 67     | 10     | list_bot_chats, get_task | none     |
| member  | 63     | 10     | get_task                 | none     |
| group   | 65     | 10     | get_task                 | none     |
| task    | 63     | 10     | get_task                 | none     |
| routine | 67     | 10     | list_bot_chats, get_task | none     |

On a throwaway server of `77e83700f6fa` (`qa/hbots-16774/toolcheck-77e83700f6fa/`), without `--desktop`, so no `computer_*` tool was called. Each kind's list is the same as on `32a41959ab68` (`qa/hbots-16774/toolcheck-32a41959ab68/`). Every kind lists the 13 `computer_*` tools and `t3_background_wait` (the fake CLI is a Claude bot), and no other `t3_*` tool. `delegate_task` and `request_secret` are the bots' versions. `update_project` is listed only for the lead and its routine, and `call_vote` only for the group. No call answered "No such tool". The refusals are the expected answers to harmless input: `get_task` on a made-up id, and the lead's own `list_bot_chats`. The fake CLI runs as a Claude bot, so this check cannot show the call-time refusal of `t3_background_wait` to a bot on another provider; the HTTP test above does.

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
- **A single-quoted value with an apostrophe between letters can run to a later closing quote.** A shell would end the quote in `'it's'` after `it`. That longer reading is taken only on one line, with any double quotes in it closed, and up to a quote that reads as a closing one. Where the text could mask differently, every run that 1.67.73's reading hides is hidden too. So no secret that 1.67.73 hid shows (differential test). The masked text can differ in form, for example `[hidden]` in place of `'[hidden]'`.
- **Hiding a tool from a bot is listing-only, except `t3_background_wait`.** A bot's model cannot call a tool it was never listed. `tool_call` checks the listing, and the device and preview tools check their own capability when they run. A direct call to another hidden tool by name (lead-only or group-only) is answered by that tool's own checks. This is the existing design. A thread that is not a bot lists `t3_background_wait` on every provider; on one other than Claude, the wait answers "unsupported".
- **Not hidden: a sudo password given by heredoc (`sudo -S x <<EOF`) or by `cat <<< pw | sudo -S`.**
- **Gate runs that failed for reasons outside this change.**
  - **A timing test under load.** The 60 KB `curl -u` masking test took 46 ms against a 20 ms limit in the gates of `fc57bb1274a2`. The new, `32a41959ab68` and 1.67.73 maskers all take about 2 ms on that input, and the test passed 3 of 3 alone (`qa/hbots-16774/p3/perf-60kb-alone.log`).
  - **A tooling race in the parity gate.** `parity-matrix.mjs` writes `parity.json` unformatted, then runs `vp fmt` on it. The gate's clean-tree check after a server-tests job fell in that window, so the first gate run of `77e83700f6fa` stopped with "tracked files changed: parity.json" (content identical to HEAD; `qa/hbots-16774/gates-77e83700f6fa-parity-race.log`). The rerun is the evidence below. Formatting a temporary copy before renaming it over `parity.json` would close the window.

## Release notes for the phone

Bots can use your PC again: the computer tools (screenshot, click, type and the rest) were missing since an earlier update. Bots are no longer told about tools they cannot use, and their tool search lists only tools they have. Closing an emulator that is already gone no longer fails over and over. Secret and sign-in tools are now ready at once instead of one search away. A very long command now shows where it is hidden instead of only "…", and a password echoed into sudo is hidden.

## Verification

All on `77e83700f6fa` (release `77e83700f6fa`), unless marked. The handoff commit on top changes only this file.

- **Gates** (full phone track, run from `apps/server` with every `PB_SECRET_*` unset, nothing else running; 936 s, peak load 9.7), all pass:
  - server-tests: 396 files selected, 6587 passed, 3 skipped. The selection includes `secretRedaction.baseline.test.ts`;
  - server-tsc and web-tsc;
  - web-tests: 3066;
  - personal-client: 1134;
  - hbots-mobile: 2178;
  - parity;
  - e2e: 12/12 journeys.
- **Skipped by scope**: hbots-mobile-kotlin and release-tools. No changed path is one of their inputs.
- **Earlier gate runs this round** failed on `fc57bb1274a2` (the timing test, and the comparison test in no gate), on `63d2f1826e2c` (the tool-name scan), and once on `77e83700f6fa` (the parity race). See Findings and Known. Their logs are `qa/hbots-16774/gates-<release>.log`.
- **Signed arm64 APK**, built last on its own: sha256 `f5b2469eaedfe911b334d8d504abe99a4871a90b8b0f2a2072ad2d2960d1f4aa`, signer `bf2aaabe597d0d35538d995c784d31c029cb1adfcf38d3f958593429273af76f` (`qa/hbots-16774/hbots-1.67.74-arm64-release.apk`). The `32a41959ab68` APK is kept as `hbots-1.67.74-arm64-release-32a41959ab68.apk`.
- **Emulator flows**: 14 of 14 pass on the x86_64 QA APK of `77e83700f6fa` (all flows, no `--tier`, 262 s; `qa/hbots-16774/emulator/hbots-16774-release-qa-77e83700f6fa-20261130T135308Z`).
- **Live tool check**: passed for all 5 kinds without `--desktop` on `77e83700f6fa` (above). The same check fails on live 1.67.72.
- **Targeted, before the gates**:
  - `src/mcp` and `src/personal` of the server: 4952 passed, 16 skipped (`qa/hbots-16774/p3/targeted2-server.log`);
  - the masker tests with the comparison test: 398 of 398 (`qa/hbots-16774/p3/moved-green.log`); the comparison test fails on `32a41959ab68`'s masker (`qa/hbots-16774/p3/moved-red-32a41959ab68.log`);
  - the call-time refusal: green, and red without it (`qa/hbots-16774/p3/call-gate.log`, `call-gate-red.log`);
  - the built-ins test: green, and red on a blanked Claude prompt (`qa/hbots-16774/p3/registrations.log`, `registrations-red-empty-prompt.log`);
  - server typecheck (`qa/hbots-16774/p3/moved-server-tsc.log`).
- **Fuzz against 1.67.73's masker**, outside the gates: the review's 300,000 cases, 3 × 200,000 wider cases and 3,000 cut cases show no secret 1.67.73 hid (`qa/hbots-16774/p3/fuzz3.mjs`, `fuzz-all.mjs`).
- **Agent context budget**: measured as above (`qa/hbots-16774/merge/context-dump.json`).
- **Not run by any gate**: `DeviceService.test.ts` (with `McpDeviceToolkit.test.ts`, 84 of 84 pass: `qa/hbots-16774/merge/device-tests.log`) and the fake CLI's `cli.test.mjs` (14 of 14 pass, both sides of the merge: `qa/hbots-16774/merge/fake-cli-tests.log`).

<!-- gate-evidence:begin sha=77e83700f6fae1b1a8a75dcf9018431e47fef7a0 release=77e83700f6fa json-sha256=594f3dd895795f786761b9b483bdea6addb46d5a5e6f008742965c71bd6a70d2 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/device/DeviceService.test.ts, apps/server/src/device/DeviceService.ts, apps/server/src/mcp/McpDeviceToolkit.test.ts, apps/server/src/mcp/McpHttpServer.test.ts, ...; selected 396 test files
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
gate timing: 936 s wall, 1651 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 14621 MB, swap growth 67 MB, peak load 9.7
  preflight            guards   start    0 s     16 s   1 job  PASS  |#
  server-tests         selected start   16 s    826 s  12 jobs PASS  | #####################################################
  server-tsc           whole    start  398 s    102 s   1 job  PASS  |                          #######
  web-tests            whole    start  781 s     92 s   1 job  PASS  |                                                  ######
  web-tsc              whole    start  500 s     54 s   1 job  PASS  |                                ###
  e2e                  selected start   16 s    382 s   1 job  PASS  | ########################
  personal-client      whole    start    0 s     94 s   1 job  PASS  |######
  hbots-mobile         whole    start  873 s     63 s   1 job  PASS  |                                                        ####
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start  554 s     24 s   1 job  PASS  |                                    ##
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
```

<!-- gate-timing:end -->
