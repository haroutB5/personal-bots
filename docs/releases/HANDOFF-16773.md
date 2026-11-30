# 1.67.73: replies in one go, reminders that fire, secrets masked everywhere a command reaches the phone, the 3G big-chat loop, 1.67.72 tidy-ups

Based on 1.67.72 (trunk `4c7fc40ebf`, live release `cfac6bf9e9ff`). **Release `7195962f53bd`.** Branch `opuser/hbots-16773`, built in worktree `_wt/hbots-slot-1`. **No migration** (schema unchanged, 165/165), so the release runner skips the backup. The server, `packages/contracts`, `packages/client-runtime`, `packages/personal-client` and `apps/hbots-mobile` changed (no Kotlin), so this is a full release with the signed arm64 APK.

Built by Opuser for Opusito on Harout's instruction ("Start 1.67.73 now"; the bar: "implemented perfectly with no bugs at all... fully optimized to run smoothly and efficiently even with very slow internet 3g speeds."). Two items were added on the way: replies in one go (Harout) and the reminder fix (Opusito). The independent review of `6b1e669dc286` said do not ship yet (one P1, five P2s); `bb4af6d48a` and `5d5189a49a` fix them (see "Review of 6b1e669dc286"). The re-review of `5d5189a49a8a` said ship with follow-ups (no P0 or P1, one new leak); `96f7c6884c` fixes its five items (see "Review of 5d5189a49a8a"). The third review of `96f7c6884cd0` said ship with follow-ups (its fuzz found no leak at any cut; the cut trimmed real text and a few header shapes leaked); `59f1d3f2c4` fixes its seven items, `7195962f53` splits the new fuzz test for the gates' timeout, and `7195962f53bd` is the release (see "Review of 96f7c6884cd0").

**Needs Harout's OK before arming: the agent-context budget raise** (+188 B of app rules, +68 B of tool list) for the reminder rule. See "Reminders always go to create_routine" below.

## What changed

**Replies arrive in one go on the phone (`92c86a543b`, `206b9767cc`).** Harout asked to "make bot replies come all at same time instead of being one paragraph after another". He picked "Final answer at once, in-between lines in the status line". This applies to the Android app, in chats and group chats.

- **While a turn runs**, the chat shows no reply text. The chat header's status line and the Tasks row show a live line:
  - "Writing reply…";
  - then the bot's in-between line (redacted and clipped), until a tool after it finishes;
  - then the step being run.
- **At the turn's end the answer shows at once.** The answer is the text after the last tool step that is not bookkeeping (a work record, a memory, a ping: `REPLY_BOOKKEEPING_TOOLS`), or all of the text if there is no such step. Codex's own final-answer mark wins over that rule. The in-between lines move into the turn's steps view ("Worked …"). They don't count as steps.
- **Cards and errors still show at once.** Question, approval and browser-help cards show immediately, with the text said since the last step before them, and so do errors. A failed, interrupted or cancelled turn shows everything it said.
- **The setting "Show replies as they're written"** (Settings, off by default, stored on this phone) brings streaming back. Open chats resubscribe at once.
- **Server-side, per client.** A phone with the setting off subscribes with `settledTextOnly`. The server then leaves out the assistant text updates sent while a message streams, both in replay and in the live tail. The finished message, every other event and the snapshots are unchanged.
  - The web and old APKs never ask for this, so they stream as before.
  - The Tasks row's line comes from a new optional `replyStatus` on the task. Old clients ignore it.
- **Pushes and unread counts are unchanged, and still fire once per turn.**
  - A push fires on the turn's end (`PersonalPushService`, `TurnEnded`).
  - Unread is read from the reply rows' `created_at`.
  - Neither file changed, and the filter acts only on what one phone's socket is sent.
- **3G.** A long reply costs the phone about 38% fewer bytes (see 3G).
- **A bug found by the emulator proof, fixed in `206b9767cc`.** A line said 4 ms before an approval stayed hidden until the turn ended.
  - Its row was placed when its text was flushed, which was after the approval card's row.
  - The phone ordered text by row position only.
  - Now a message counts as before a step or wait if its row is earlier, or if it was written no later than the step started. Only the start time counts, so a long step's late updates never pull the answer before it.
- **Tests.** One per point of the spec, plus the race:

| Point                                                     | Tests                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. No text while live; the live line                      | `batchedReplies.test` "1. keeps a live turn's text out…", "1. reads Writing reply…", "1. shows the in-between line, redacted…", "1. moves to the step…"; `liveStatusLine.test` `liveReplyLine` 5 tests; `PersonalTaskService.test` "a running task's reply line…"; `PersonalEngineV2.reads.test` `liveReplyTexts` |
| 2. The answer at once, in-between lines in the steps view | `batchedReplies.test`: the final answer after the last tool, a turn with no tools, a tool after the answer, Codex's mark, ordering by time, the steps view (4 tests), and the tool-race and long-step tests from `206b9767cc`                                                                                     |
| 3. Cards show at once, with the text before them          | `batchedReplies.test` "3. shows the text before a question or approval…", "3. shows a line said just before an approval whose row landed after the card's" (red on the old rule)                                                                                                                                  |
| 4. Failed, interrupted or cancelled: everything           | `batchedReplies.test` "4. shows everything…"                                                                                                                                                                                                                                                                      |
| 5. The setting                                            | mobile `replySetting.test` 4/4 (off by default, stored on this phone, a damaged store keeps the default, open chats told once); `threads-sync.test` "a phone showing replies once written subscribes for settled text, and resubscribes when the setting changes"                                                 |
| 6. Old APKs and the web unchanged; server-side opt-in     | `SettledTextOnly.test` 3/3 (only streaming text is left out; every other event keeps its order and sequence; a long reply costs one copy of its text); `threads-sync.test` "a client without the reply setting (the web) never asks for settled text"                                                             |
| 7. Push and unread once                                   | Unchanged code. Guarded by `PersonalPushService.test` "a bot ending its turn in a chat notifies once…" (a replayed turn is still one buzz), "a group buzzes once when its round ends…" and "a turn a task drove notifies once…". No new test.                                                                     |

**Reminders always go to create_routine (`2842891e19`, `55e1aaad4b`).** Harout asked Assistant to "Remind me on Thursday…". It used Claude Code's built-in CronCreate (`durable:false`). That only lives as long as the session, so the reminder would never have fired.

- **Built-in tools removed from personal-bot Claude sessions:**
  - CronCreate, CronList, CronDelete (ScheduleWakeup was already off);
  - RemoteTrigger;
  - PushNotification (`notify_user` is the app's);
  - EnterWorktree, ExitWorktree;
  - SendToProject, SendToProjectContext;
  - DesignSync.
- Monitor, TaskStop, SendMessage and ListAgents stay. EnterPlanMode and ExitPlanMode stay too (review P2 7, see below). Non-personal threads keep every tool. The kill switch is the existing `PERSONAL_BOT_TOOL_TRIM`.
- **A new app rule:** "Reminders and one-off or repeating schedules use create_routine: a reminder is frequency "once" with a date and time, delivery "relay" for plain text. Never use a session-only scheduler."
- **create_routine's description** now begins "Create a reminder, a one-off or recurring job at a time, …".
- **Codex and the ACP adapters** have no session-only scheduler. The app rule reaches every provider.
- **Tests:**
  - `claudeQueryOptions.test`: each removed tool is in `disallowedTools` for a personal bot, the six kept tools are not, and a non-personal thread has no `disallowedTools`.
  - `personalContextBudget.test`: the exact list.
  - `personalBotInstructions.test`: the rule's phrases.
  - `routineHandlers.test` "create_routine is the reminder tool": the description holds "reminder", "one-off", "recurring" and "at a time".
- **Not done: the optional "hidden tool" error.** Claude Code rejects a tool that isn't on its list before our server sees the call, and the MCP `tools/call` path is ungated on purpose. It would also touch `McpHttpServer.ts`, which 1.67.74 changes.
- **Budget raise: needs Harout's OK (REVIEW R04).** The raise is in its own commit (`55e1aaad4b`), with the measurement. `agentContextBudget.json` changes:

  | Measure              | Before (B) | After (B) |
  | -------------------- | ---------- | --------- |
  | App rules            | 8301       | 8489      |
  | Claude system append | 10627      | 10815     |
  | Codex context        | 16708      | 16896     |
  | Tool list JSON       | 65620      | 65688     |

  The tool count stays at 79. Removing 10 built-in tool schemas from each Claude session should save more than this raise adds, but that saving falls outside this budget and I didn't measure it.

**The 3G harness (`f00ba90ac2`, `caa5fe3ab2`, `6b1e669dc2`; test and QA only).**

- The fake Claude gained `LONGREPLY<n>` (one line, a Bash step, then a 5.4 KB answer streamed over n seconds) and `LONGPLAIN<n>` (the answer alone). An optional tag marks this turn's answer.
- The android3g probe gained a `long_reply` journey. It runs in Researcher's chat, so the long chat keeps its last message.
- "Send: bot's first words" now counts the bubble or the live line. `check.mjs`, `budget.json` (`about` and a `means` field) and the README say so.
- No ceiling changed.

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

**Paths stay readable on every command surface (`d4e6a42a89`, `864475fb88`, `packages/contracts`; review P1).** The old backstop rule hid any run of 40 or more key characters, and `maskCommandText` now runs it on the work row, approval cards, the chat feed and task detail. So an approval card showed `cd [hidden] && ls` and a diff `-- [hidden].ts`. Now a run made of 2 or more `/`-separated parts stays readable when every part reads as names:

- Each word between `-` and `_` is one of these: up to 3 characters; digits; a hex id of up to 12 (a commit, a release, a uuid's groups); a compact time (`20261129T190814Z`); or letters with at most one digit run of up to 4 (`t3code`, `S3Control`, `arm64`) and humps about 3 letters long (`personalProgressNote`, `XMLHttpRequest`, `README`).
- An `=`, a `+` (except a route file's leading `+page`), a part of 40 or more, or any other word keeps the whole run hidden. So base64 with a `/` in it, base64url, hex and JWTs are still hidden.
- **Measured.** Of this checkout's 9,174 long paths, 0.66% are still hidden (3.6% with a stricter first draft). No case of 200,000 random base64, base64url or hex strings was shown. Random base64 that has a `/` and no `+` was shown in 7 of 200,000 cases (see Known).
- **Cost.** `864475fb88` reads a run in one pass with no allocation: 0.86 µs a path against 4.6 µs, with the same answer on 639,723 texts. A 110-character command masks in 0.016 ms (0.010 ms before); 20 KB of paths in 0.80 ms (0.52 ms).

**Short password flags (`d4e6a42a89`).** Now hidden: `mysql -pX` (glued; `mysql -p db` prompts and stays), `sshpass -p X`, `redis-cli -a X`, `docker login -p X` (and podman, nerdctl, buildah, skopeo, helm registry), and `aws configure set <name with secret|token|password> X`. `ssh -p 2222` and `docker run -p8080:80` stay as they are. Each rule looks at most 200 characters into the same command.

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

**Review of 6b1e669dc286 (`bb4af6d48a`, `5d5189a49a`).** The independent review said do not ship yet. Each item has a test that fails on the old code.

- **P1: a note after the answer hid the answer.** "Long answer → `update_work_record` → Saved." showed only "Saved.", and once the next turn started the answer could not be seen at all.
  - Bookkeeping tools no longer end the answer: `update_work_record`, `save_memory`, `forget_memory`, `update_project`, `notify_user`, `cast_vote`, `TodoWrite` and `update_plan`, in one constant (`REPLY_BOOKKEEPING_TOOLS`, contracts), under any provider's spelling (`mcp__t3-code__…`, `t3-code.…`, any case).
  - The answer starts after the last step that is not bookkeeping. Codex's final-answer mark still wins. A turn with only bookkeeping steps shows everything it said.
  - Tests (`batchedReplies.test`): answer → work record → "Saved." shows both; answer → `save_memory` with nothing after it shows the whole answer; real tool → answer → `notify_user` → short line shows the answer and the line; only bookkeeping steps shows all; a real tool after a bookkeeping one still ends the text before it; Codex's mark across a bookkeeping step; the name spellings. 8 of the new tests fail on `6b1e`'s file.
  - On the emulator: the new bookkeeping scenario (see "Replies in one go on the emulator").
- **P2 2: a turn that never settles.** A turn still `running`, with no step running, no text being written and nothing new for 90 s (`QUIET_RUN_REVEAL_MS`), shows its answer so far. `batchReplies` takes the time and says when a quiet turn is due (`revealAt`); the chat screens set one timer for that moment (`useBatchedReplies`), and no clock ticks otherwise. Tests: hidden at 89.999 s, shown at 90 s; still hidden while a step runs, while text is being written, or while the turn waits on the owner.
- **P2 3: slow patterns on huge text.** The `curl -u` rule read an unclosed quote again from each `:`: 60 KB of `curl -u "a:a:…` took 1018 ms, now about 5 ms (its user part takes no `:`). Every mask now reads at most 20,000 characters (`MASK_INPUT_MAX_CHARS`; the cut drops the word it lands in, so a secret cut short is not shown), a note or live line reads 2,000 of a line, and the work row caps a command before it is labelled. The limit is an options object, so `list.map(maskCommandText)` can't pass an index as the limit: a positional one turned every work-record decision into "…", which `taskPresentation.test` caught. Tests: 60 KB in under 20 ms, capped and uncapped; 13 more 64 KB one-pass rows; the cut.
- **P2 5: JSON stays JSON, and more password shapes.** `{"password":"pw"}` now reads `{"password":"[hidden]"}` (it read `{"[hidden]}`). Newly hidden, each a 4-way table row: `mongo`/`mongosh -p`, `az login -p` (and `--service-principal`), `smbclient -U user%pw`, `lftp -u user,pw`, `htpasswd -b` / `-cb` / `-nb`, `npm config set //…/:_authToken pw` and `_authToken=pw`, `-H "x-auth: …"` (with a scheme too), `-H 'x-api-key: …'` (now `x-api-key: [hidden]`, not the whole header), `ssh-keygen -N` and `-P` (both on one line), `openssl -k`, `-pass pass:`, `-passin pass:`, `-passout pass:`. New readable rows: `ssh-keygen -N ''`, `htpasswd -c` (prompts), `mongosh` with no password, `openssl x509 …`, `lftp` without a user. Red on `6b1e`: 82 of 287 (`qa/hbots-16773/redaction3/red-on-6b1e.log`); green 287 of 287. The paths table did not regress: 165,978 path commands (this checkout's and the repo's path lists, each as `ls`, `cd … && git status` and a link) mask byte for byte as before (`redaction3/paths-eq.log`).
- **P2 6: text before a wait.** Only the text said since the last step that finished before a question or approval shows with its card; earlier chatter stays in the steps view. Text shown with an earlier card stays shown when a later card comes. The step an approval is for (Claude's Bash step) is placed before the card and is still open when it comes, so it does not count: on `bb4af6d48a` the emulator proof's approval case lost the line said before the card, and `5d5189a49a` fixed it (a step counts only if it settled before the card came). Tests: four (the newest wait, an earlier card's text, a bookkeeping step before the wait, the line before an approval's own command, before and after Approve; the last fails on `bb4af6d48a`).
- **P2 7: plan mode can happen on a bot's thread, so EnterPlanMode and ExitPlanMode stay allowed.** The orchestrator takes `thread.interaction-mode.set` for any thread, a bot's included (no personal guard), and the upstream web chat can send it. A thread in plan mode runs with Claude's `plan` permission mode, where `ExitPlanMode` is the only way out. So both tools came off `PERSONAL_BOT_DISALLOWED_TOOLS`. Built-in tools are outside `agentContextBudget`, so `55e1aaad4b` is unchanged. Tests: `claudeQueryOptions.test` and `personalContextBudget.test` check that both stay.

**Review of 5d5189a49a8a (`96f7c6884c`).** The re-review said ship with follow-ups: no P0 or P1, every earlier fix holds, one new leak. Each item has a test that fails on `5d5189a49a8a` (logs in `qa/hbots-16773/round4`).

- **1: a cut could show a secret.** A text was cut before it was masked, so a cut inside a quoted secret left an open quote that no pattern takes: `PASSWORD="correct horse…`, `{"password": "correct horse…`, `curl -u "admin:my pass…` showed. Every cut now goes through `maskWithin` (contracts), which masks first and cuts after. It masks the text up to 512 characters past the cut, so a secret the cut lands in is seen whole and hidden. A quoted secret longer than that is still open where reading stops, so the cut keeps only what masks the same way however that quote would end: it masks the read part as it is, with a `"` closed onto it and with a `'`, and keeps their common start. That cuts back to before the secret's quote. The word the cut lands in goes, as before. `capMaskInput` is gone; the 20,000 cap (masks), the 2,000 cap (a note's or the live line's line) and the work row's 4,000 all use it. The new table (`secretRedactionCut.test`) puts 8 quoted forms across each cap with the cut on every character of the value, through 5 surfaces, plus a value far longer than the margin: 48 of its 49 tests fail on `5d51`. Without the closed-quote step, the margin alone fails the 8 long-value rows. The work row has its own 3 (`liveWork.test`), red on `5d51`. Cost: a text over its cap is masked three times (about 3 ms each for 20 KB).
- **2: bookkeeping names.** OpenCode names our tool `t3-code_update_work_record`, which did not match, so "only 'Saved.'" still happened for OpenCode bots; `mcp__linear__update_project` counted as bookkeeping. The match now resolves our own server's name the way the tool presentation does (new `resolveT3McpServerToolName` in `packages/shared`, beside `resolveT3McpToolId`, which only knows the orchestration tools). Claude's `mcp__t3-code__x`, Codex's `t3-code.x` and `t3-code-direct.x`, ACP's `t3-code · x` and `mcp_t3-code_x`, OpenCode's `t3-code_x` and OpenCode 2's `t3-code-<thread>_x` all count; another server's tool of the same name does not. Bare `TodoWrite` and `update_plan` stay. The list and the match moved to `batchedReplies.ts` (personal-client), their only user. 6 red cases on `5d51`.
- **3: the quiet-turn rule runs on the phone's clock.** It compared the server's times with the phone's clock, so a phone running fast showed a live turn's text early. The 90 s now count from when the chat last received an event (a new projection), both on the phone's clock (`QuietClock`). A phone 10 minutes fast waits the full 90 s (red on `5d51`).
- **4: the approval card says when it cuts.** The card cut a command at 20,000 characters without saying so. It now masks and keeps the whole command up to 200,000 characters (masking is linear, about 36 ms a megabyte here; each command is masked once, not on every event). Past that it shows "Command cut: N more characters not shown". The long-command test is red on `5d51`.
- **5: less over-masking.** The `-H` header rule reads a header's name part by part, and one part must be a credential word (authorization, auth, token, secret, password, key, apikey, session, signature, credentials, cookie…), so `-H "x-keyboard-layout: us"` and `X-Monkey-Business` stay readable while `X-Goog-Api-Key`, `X-Amz-Security-Token`, `X-Hub-Signature-256` and `Cookie` are hidden. It now runs before the one-word Authorization rule: `-H "Authorization: Bearer a b c"` hid only `a` (found by the new table). `_auth=` no longer hides `config._auth = value` or `this._auth = …`, and still hides `//host/:_auth=…`, `npm_config__auth=…` and a line-start `_auth=…`. 8 red rows on `5d51`.

**Review of 96f7c6884cd0 (`59f1d3f2c4`).** The third review said ship with follow-ups. Its fuzz of about 300,000 cases found no leak at any cut, but the new cut trimmed real text and a few header shapes still leaked. Each item has a test that fails on `96f7c6884cd0` (logs in `qa/hbots-16773/round5`): the redaction table 47 of 391, the work row and card tests 4 of 4.

- **P1 1: a cut dropped the last word.** When masking made the text much shorter, the cut looked at the raw text past the 512-character read and took the last word as cut: `I will check the logs. ` and 25,000 more characters showed `I will check the…`, and `**Checking the logs**` showed `Checking the…`. The cut now decides on the masked text. A mask that comes out the same however reading ends (and fits) is shown as it is, with no "…"; otherwise the last-word test reads the masked text, or the next character of the quote-closed probe.
- **P1 2: a long shell command showed only "…".** A work row for `/bin/bash -lc '…'` over 20,000 characters dropped the wrapper's quote along with the rest. A row over the mask's read now keeps the wrapper (`commandRowLabel`), so it shows the command again, as 1.67.72 did.
- **P2 3: the card's count.** "Command cut: N more characters not shown" now counts what the card actually leaves off. `maskCommandTextCut` keeps where each hidden run came from and maps the shown text back to the command. The review's 200,415-character command shows `echo hi &&…` and counts 200,404 (the card trims the trailing space).
- **P2 4: header forms.** Header values hide after `-H`, `--header X` and `--header=X`, with either quote inside the other and with backslash escapes: `--header="Authorization: Bearer a b"`, `-H "Authorization: Bearer a'b c d"` and `-H 'Cookie: session="abc"'` hide whole. A header name matches whole and its last part must be a credential word, so `X-Pass-Through: yes`, `X-Key-Id: 42` and `X-Forwarded-Pass` stay readable.
- **P2 5: `_auth` again.** Any `_auth` or `_authToken` assignment is hidden: `npmrc._authToken = "abc…"`, `settings._auth="…"` and `config._auth = value` (the goal of keeping that one readable is dropped).
- **P2 6: the quiet time and the clock.** No snapshot, subscription or pong carries the server's clock; the only one is the Work tab's digest (`asOf`), which a chat never loads. So the rule keeps counting from the chat's last event, now on `performance.now()` (a wall-clock jump on the phone cannot move it), and the Known line stays. Tests: `useBatchedReplies.test` (the wall clock jumping back changes nothing; each projection is dated once).
- **P2 7: harder values.** `PASSWORD="ab\"cd efgh"` (an escaped quote), `PASSWORD=$'s3cret pass'` (ANSI-C quotes) and quoted values over several lines now hide on every command surface. Notes and the live line read one line at a time; each line is now read as if cut at its end, so the first line of a multi-line secret hides. A later line read alone can still show (Known).
- **The sweep is a test now.** `redactionFuzz.test.ts` (personal-client) runs the review's sweep in small, seeded: 27 shapes, a 12- and a 700-character secret, the cut on every character of a short secret and every 31st of a long one plus the read's edge, through 6 surfaces (command, approval card, work row, thought row, note, live line). 12,798 cases (2,133 a surface), in 36 parts. 0 leaks. A second property checks that text with no secret comes out exactly as a plain word-boundary cut of the raw text, around every cut and at 3,000 to 31,000 characters. The file takes about 6.5 s alone; the personal-client gate took 60 s with it, against 55 s on `96f7c6884cd0` without it. The review's own `fuzz.mjs` also finds 0 leaks on the new code (545,000 cases, 4 modes, caps 1,000 and 2,000).
- **The live line was slow on long runs.** The sweep found that the live line's link, address and path patterns reread a long run from each character: 12 to 30 ms for a 2,600-character line. They are now bounded or anchored, under 1 ms, with the same output on 300,000 random lines.

## Known and left for later

- **A reply that never settles.** A turn left `running` with nothing happening for 90 s shows the text it finished (review P2 2). A message whose text is never finished still does not show: a phone in "one go" mode hides a live turn's text, reopened or not, so it shows only when the server settles the turn (interrupt, failure), or with "Show replies as they're written" on. Interrupts and failures that the server settles show everything at once (the emulator proof's interrupt case).
- **Bookkeeping is a fixed list.** A tool not on `REPLY_BOOKKEEPING_TOOLS` (now in `batchedReplies.ts`) that shows the owner nothing still ends the answer (the old rule). New bookkeeping tools need adding there. A provider that drops our server's name and gives a bare `update_project` is taken as ours, as the tool presentation does.
- **A quiet-turn flicker.** Claude can spend more than 90 s streaming a big tool input (a long file write), and no row exists until the input finishes. If no event reaches the chat in that time, the text said so far shows as if the turn had gone quiet, then the turn carries on.
- **The quiet time starts when the chat is opened.** It counts on the phone's monotonic clock (`performance.now()`) from the chat's last event, and opening the chat is one. A chat opened on a turn already quiet for minutes waits 90 s more before its text shows. No snapshot, subscription or pong carries the server's clock (only the Work tab's digest does), so counting from the server's last event needs a protocol change (third review, item 6).
- **Masks show 20,000 characters.** A longer text (a task objective, a huge command) ends in "…" where it was cut, cut back to before a quoted secret's quote when the quote runs on past the read part. A work row shows 4,000. An approval card shows 200,000 and says how much it cut.
- **A multi-line quoted secret on a note or the live line.** These read one line at a time. The opening line of `PASSWORD="abc` + newline + `def"` hides (each line is read as if cut at its end), but a later line read alone (`def"`) can still show. Command surfaces (card, work row, task record) read the whole text and hide it all. Hiding it on line surfaces would mean masking the whole thinking text on every update.
- **The fuzz test costs time in the gates.** `redactionFuzz.test.ts` takes about 6.5 s alone, and the personal-client gate went from 55 s to 60 s. Its parts are split so each stays well inside vitest's 5 s timeout at gate load (whole surfaces timed out once, see Verification).
- **For 1.67.74 (from the review):** a way to reveal a masked approval card's details; the cold-start double subscribe when streaming is on; `echo pw | sudo -S` (the password is in the `echo`, not a flag).
- **The setting is stored on each phone**, not on the account. A second phone keeps its own choice.
- **Group chats.** A member's reply mirrored into the group has no turn on the group thread. So it shows once it is written, whole, and is not split into an answer and in-between lines. A member's in-between line is the group's live row.
- **Old APKs get a few more task updates.** The task's new `replyStatus` changes as the bot writes, so every client that holds the Tasks list gets an upsert when the line changes. These are small, and an old APK ignores the field.
- **The long reply has no 3G budget yet.** Its first numbers are in the 3G section. A ceiling seeded from them can follow in the next release.
- **Point 7 (one push, one unread) has no new test**, because its code did not change. The existing push tests guard it (see the table above).
- **The in-tree 3G probe can time `send.first_words_s` too early.** From the second run on, its live-line match can find an older turn's text still on screen (in `ab5`, 0.11 s on 1.67.73 and 0.62 s on 1.67.72). The QA copy (`qa/hbots-16773/3g/a3g-qa/probe.py`) matches only the chat header's live line, and the 3G numbers below come from it. The tree fix is saved as `qa/hbots-16773/3g/probe-live-line-followup.patch` for 1.67.74, because changing the probe now would need another gate run.
- **The scheduler fix covers Claude's built-in tools only.** A bot can still promise a reminder in words and not call `create_routine`; the app rule is what steers that.
- **HTTP downloads that share the link are not covered by the busy pong.** It paces only the socket's own frames. A big `/bounded` snapshot download or an attachment on the same 3G link still delays the socket's pongs. The snapshot's byte cap keeps that short.
- **An intermediary that ends the WebSocket itself** (a proxy that answers pings on its own) would absorb the server's pongs. The QA quick tunnel passed them through (see 3G); the live path was not measured.
- **The watchdog's 120 s cap still holds.** A single probe answer later than 120 s, behind data that keeps arriving, still replaces the socket.
- **Below about 100 kbit/s** a busy socket can still be called dead by the watchdog's 4 s rule (unchanged from 1.67.72).
- **The link is never idle while the app is open** (5 s probe and ping, as in 1.67.72). See the cadence item above.
- **`stall.noticed_s` is a flaky budget. Shipped without widening it (Opusito's call).** On the release's quiet A/B it was over on both versions (8.76 s, and 8.3 s on 1.67.72). Earlier it passed in the 3-run checks, and was over by 0.16 s in a 6-run check while 1.67.72 was within (p about 0.10). Its spread (4 to 9.4 s) straddles the 7.53 s budget in both versions. **Follow-up:** make the metric steadier, for example by measuring from the first probe sent after the stall, or by taking the median of more runs. Nothing in this release changed the stall path.
- **Path reading is a heuristic.** 0.66% of long repo paths are still hidden: acronym words such as `XRay`, `MySQL` and `QApps`, words with two digit runs (`OpenCode2TextGeneration`), and parts of 40 or more characters. A secret shaped like names in a path stays shown: random base64 with a `/` and no `+` in 7 of 200,000 cases, and a uuid or a short hex id inside a path.
- **Prose is still over-redacted.** `NODE_ENV=test` and other `NAME=value` text in a thinking line or a work record reads `[hidden]`. Left as it is, on purpose.
- **`sshpass` and `redis-cli` look ahead in their command.** `sshpass -f pw ssh -p 2222 host` also hides the `2222`, which is harmless.
- **The result summary in task detail is not masked**, by design (see above).
- **Native static check.** As before, this laptop has no ktlint or detekt. No Kotlin changed.
- **The bundle rerun costs time.** A warm arm64 build now takes 136 s, against 87 s when the bundle was skipped. The x86 QA build takes 125 s. A narrower stamp (rebundle only when files outside the app change) would also have to cover the root lockfile and `node_modules`, so it is left for later.
- **`AcpAdapterV2.test.ts`'s idle-error test is timing-sensitive under load.** It failed once at load 14 beside the x86 build and passed alone and on the gates rerun (see Verification). It is untouched by this release.
- **A contracts golden test fails, unrelated to this release.** `personalV1Wire` (OrchestrationThreadShell) fails in this checkout. The release diff touches none of its files or that schema, and no gate runs it.
- **The device hub's emulator** (`FindX9Pro-QA17`, not started by me) and its Gradle 9.9.2 daemon ran during parts of the QA and added load. I left both alone.

## Release notes for the phone

Commands, keys and passwords are now hidden in a chat's live work row, in progress notes and in a task's work record, not only in the status line. File paths and links stay readable, so an approval card shows exactly which folder or file it is about. On a slow connection, a chat with very big replies no longer drops and reconnects in a loop while they download, and leaving a chat stops its download at once. A bot's live line no longer goes blank after one failed read. Bot replies now appear all at once when the bot has finished, and the chat's status line shows what it is doing meanwhile; turn on "Show replies as they're written" in Settings to watch them stream. A reminder you ask a bot for is always saved as a routine, so it fires.

## Verification

**Gates on `7195962f53bd` (the release): all PASS** in 895 s wall (block below), on a clean tree, with every `PB_SECRET_*` unset, at quiet load (1.75 at the start, nothing else running). The arm64 build ran beside them and passed in 132 s (sha256 `855a79fe06c58375…`). hbots-mobile-kotlin and release-tools were skipped by scope, because no input of theirs changed.

| Gate            | Result                                      |
| --------------- | ------------------------------------------- |
| server-tests    | 491 files selected, 7751 passed, 3 skipped  |
| web-tests       | 3066 passed                                 |
| personal-client | 1134 passed                                 |
| hbots-mobile    | lint, typecheck and 2178 tests in 201 files |
| e2e             | 12 of 12 journeys                           |
| others          | parity, server-tsc and web-tsc              |

**The first gates run of round 5, on `59f1d3f2c4c6`, failed only personal-client.** Two of the new fuzz test's six surface tests (the work row and the thought row, each about 1.5 s alone) took 5.5 s at gate load and hit vitest's 5 s default timeout. Every other gate passed (784 s wall). `7195962f53` splits the sweep into 36 parts (surface, secret length, third of the shapes) with the same 12,798 cases; the slowest part takes under 0.9 s beside an x86 build.

**`7195962f53bd` against `59f1d3f2c4c6`.** Only `redactionFuzz.test.ts` differs, so the server binary is the same (`binSha256` `78f7ac5dd89053ac…`) and the phone JS is the same. The emulator runs below were made on `59f1d3f2c4c6`'s staged release and x86 QA APK.

**`59f1d3f2c4c6` against `96f7c6884cd0`.** `59f1d3f2c4` changes the masking and its cuts and the live line's patterns (`packages/contracts`), `liveWork.ts`, `toolApprovalCards.ts` and `batchedReplies.ts` (`packages/personal-client`), the replies hook (`apps/hbots-mobile`), and their tests. `96f7c6884cd0` passed every gate (895 s, clean tree, after one AcpAdapterV2 timing failure beside the x86 build).

**The first gates run on `96f7c6884cd0` (round 4) failed one timing test.** `AcpAdapterV2.test.ts` ("fails the turn on an ACP v2 idle error with details, settles its open tool, and accepts the next prompt") hit its 2 s wait at load 14, with the x86 QA build running beside it. Every other gate passed. The file and the code under it are unchanged since 1.67.43. It passed 5 of 5 on its own (`qa/hbots-16773/round4/acp-flake-rerun.log`), and the rerun above, on a quiet machine, passed every gate. The failed run's evidence is kept in `qa/hbots-16773/round4/gate-evidence-96f7c6884c-run1-fail.json`.

**Run by hand, because no gate runs them** (the evidence block lists them): `threads-sync.test` 64/64, the fake Claude's `cli.test.mjs` 12/12 and `transferBudgetV2.integration.test` 1/1 (`qa/hbots-16773/transferBudgetV2-6b1e.log`), on `6b1e669dc286`. The review fixes change none of their files or the code under them.

**`96f7c6884cd0` against `5d5189a49a8a`.** `96f7c6884c` changes the masking and its cuts (`packages/contracts`), the tool-name match (`packages/shared`), `batchedReplies.ts`, `toolApprovalCards.ts` and `liveWork.ts` (`packages/personal-client`), the approval card and the replies hook (`apps/hbots-mobile`), and their tests. The server binary changes with contracts (`binSha256` `6c96cc20a0d98a67…`). `5d5189a49a8a` passed every gate too (998 s, clean tree).

**`5d5189a49a8a` against `bb4af6d48aa6`.** `5d5189a49a` changes only `batchedReplies.ts` and its test (the approval window, see the review section). `bb4af6d48aa6` also passed every gate (979 s, clean tree). Both have the same server binary (`binSha256` `05c85d128ac5e8ed…`). Its emulator proof failed the approval case, which led to `5d5189a49a`.

**`6b1e669dc286` against `caa5fe3ab296`.** The only differences are the 3G probe, its README and `budget.json` (no ceiling changed), and this handoff. `caa5fe3ab296` also passed every gate (1155 s). Both releases have the same server binary (`binSha256` `739c1583afc12bca…`) and the same signed arm64 APK, byte for byte (sha256 `34b33535e3dd7faf…`).

**Earlier gate runs on this branch.**

- **`6b1e669dc286` passed in full** (950 s). The independent review held it (see "Review of 6b1e669dc286").
- **`caa5fe3ab296` passed in full** (1155 s). It was replaced only because the 3G probe needed its fix (see 3G).
- **`f00ba90ac254` was stopped** before it finished. `206b9767cc` (the approval race) and `caa5fe3ab2` replaced it.
- **`e38e353c7a0e`** (the release before the two new items) passed in full, in 962 s.
- **`7c91fcec2f4c` failed one test.** It was my new busy-pong integration test. It assumed the getConfig reply was over 96 KB (167 KB when run alone), but on the loaded gate machine it was 97 KB. `3a36ef36f7` counts the parts that actually came instead, and the test still fails with `sendPong()` removed.
- **`3a36ef36f78f` and `d5866c3850c1` passed in full** (2343 s and 1027 s). Both of `d5866c3850c1`'s APKs turned out to hold `3a36`'s JS, which led to `e38e353c7a`.
- **Load.** The machine was heavily loaded during these runs (peak load 50.9 on `3a36`, 19.4 on `e38e`): the emulator proofs, the 14 flows and an emulator started by the device hub ran at the same time.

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

**The review's P1 table (`d4e6a42a89`).** `secretRedaction.test.ts` gained 12 readable rows (each must come back word for word from `maskCommandText` and `hideSecretLikeRuns`) and 15 leak rows (each checked the same 4 ways). The 4 surfaces also have their own tests: `toolApprovalCards.test`, `liveWork.test`, `taskPresentation.test` and `chatFeed.test`.

- **Red before the fix** (`qa/hbots-16773/redaction2/red-server.log`): 42 of 174 failed. All 9 path rows were hidden, all 8 password-flag rows leaked in all 4 ways, and the readable-command check failed. The 7 token rows already passed and stay as guards. The 4 client tests failed on the old masker (`red-client.log`).
- **Green after**: 185 of 185 with `liveStatusLine.test.ts` (`green-server.log`), and personal-client 1046 of 1046 (`green-client.log`).

| Row                                                                                       | Before   | After    |
| ----------------------------------------------------------------------------------------- | -------- | -------- |
| `cd /home/harout/Claude/AI/_wt/hbots-slot-1/apps/hbots-mobile && ls`                      | hidden   | readable |
| `ls packages/personal-client/src/conversation/toolApprovalCards`                          | hidden   | readable |
| `git diff 221fd6f619..HEAD -- packages/contracts/src/personalProgressNote.ts apps/…`      | hidden   | readable |
| `curl https://api.example.com/api/v1/users/12345/profile/settings/notifications`          | hidden   | readable |
| `~/.personal-bots/releases/e38e353c7a0e/gate-evidence.json`, a task-id path               | hidden   | readable |
| camelCase, `README_FIRST`, `node_modules/@scope/…/__tests__`, `apk/arm64-v8a`             | hidden   | readable |
| `mysql -u root -p app_db`, `ssh -p 2222`, `docker run -p8080:80`                          | readable | readable |
| base64 with `/` in it, base64 60, base64url, hex 40 and 64, a JWT, a webhook's last part  | hidden   | hidden   |
| `mysql -phunter2`, `mysqldump -pX`, `sshpass -p X`, `sshpass -pX`, `redis-cli -a X`       | leaked   | hidden   |
| `docker login -p X`, `aws configure set aws_secret_access_key X`, `… aws_session_token X` | leaked   | hidden   |

**One test per follow-up.**

| Follow-up                      | Test                                                                                                                                                                                                                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Redaction (P1)                 | `secretRedaction.test.ts` (red 72, green 102/102 with `liveStatusLine.test.ts`; 109/109 with the one-pass rows, whose old patterns ran past 900 s); contracts `personalProgressNote.test` 15/15                                                                                                                                 |
| Masking on the phone           | `personal-client`: `liveWork.test`, `taskPresentation.test`, `toolApprovalCards.test`, `chatFeed.test` (1046/1046, with the path rows); mobile `WorkRecordCard.test`                                                                                                                                                            |
| Busy pong                      | `socketBusyPong.test.ts` 6/6 (pongs between parts only, byte counting, none after close, only on `frameParts`, kill switch); `socketFrames.integration.test.ts` on a real server and `ws` client (a pong between each two parts; none without parts or with the switch). With `sendPong()` removed, the integration test fails. |
| `watchdog.stop()` in a finally | `socketWatchdog.test` 13/13; both mutants fail it (no `finally`, and the 1.67.72 survivor, no `clearTimeout` loop) (`qa/hbots-16773/p2/watchdog-mutants.log`)                                                                                                                                                                   |
| Snapshot abort                 | `threadSnapshotLoader.test` 27/27: leaving aborts the request with no timers left, leaving aborts the press's request, an open already left sends nothing, the progress-events line. Dropping the signal fails 2 tests and not cancelling the press's request fails 1 (`p2/snapshot-abort-mutants.log`).                        |
| Stale live line                | `PersonalTaskService.test` "a live line survives one or two failed engine reads, then clears…"; the 1.67.72 shape (always keep) fails it (`p2/stale-line-mutant.log`)                                                                                                                                                           |

## Replies in one go on the emulator

**7 of 7 PASS on `59f1d3f2c4c6`** (the release's code; 5 cases, the first review's bookkeeping case and the re-review's OpenCode-name case, 133 s). The emulator ran at 1080x2355, density 480 (360x785), in Night mode, at full speed, with the x86_64 QA APK of `59f1d3f2c4c6` (sha256 `f8f1f5a9517d191f…`). `96f7c6884cd0` passed 7 of 7 too (`batched-20261130T024029Z`, 138 s); `5d5189a49a8a` passed the first 6 (`batched-20261130T012805Z`).

The harness is `qa/hbots-16773/batched/` (`batched.sh`, `batched.py`, QA only). `batched-patch.mjs` patches only the throwaway server's copy of the fake Claude. It adds `TEXTASK` (a line, then a Bash approval) and `NOTEASK` (a line, a Bash step, the answer, an `update_work_record` step, then "Saved.", 700 ms apart) and `NOTEOC` (the same shape, with the step named `t3-code_update_work_record`, as OpenCode names it; the server's database holds it as a dynamic tool of that name), and stops a paced reply when its turn is interrupted. Each turn carries its own tag, so an earlier answer still on screen can't pass a check.

Evidence: `batched/ev/batched-20261130T043730Z` (`batched.json`, with screenshots in `shots/`). The table's times are `96f7c6884cd0`'s; on `59f1d3f2c4c6` they were 12.6 s, 8.5 s, 0.3 s, 3.2 s, 3.2 s, 0.7 s and 8 paragraphs.

| Scenario                                         | What the phone showed                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tool turn (`LONGREPLY10 t1`)                     | The header showed "Checking the build first.", then "Writing reply…". The work row showed "Working: sleep 2; echo build ok". 0 answer paragraphs were drawn before the end, and the whole answer showed at 12.4 s. The steps view ("Worked 12s · 1 step") holds "Checking the build first." and the step. |
| No-tool turn (`LONGPLAIN8 t2`)                   | "Writing reply…" until the end. 0 paragraphs before the end, and the answer showed whole at 8.6 s.                                                                                                                                                                                                        |
| Approval mid-turn (`TEXTASK`)                    | The card showed at 0.3 s with the line said before it ("Before I run it, the plan: …"). After Approve, "Approved: the command ran." showed at the end.                                                                                                                                                    |
| Bookkeeping (`NOTEASK`, the review's P1)         | The answer and "Saved." showed together at 3.1 s, and the answer was never a bubble before that. The first line ("Looking at the retry loop.") was not a bubble at the end. While the work-record step ran, the header and the live work row read the answer's first words (the in-between line rule).    |
| OpenCode bookkeeping (`NOTEOC`, re-review 2)     | The answer and "Saved." showed together at 3.5 s, and the answer was never a bubble before that; "Looking at the cache." was not a bubble at the end. On `5d51` this name did not count (its unit case is red there: only "Saved." shows).                                                                |
| Interrupted turn (`LONGPLAIN30 t5`, Stop at 6 s) | Nothing before Stop. The partial text showed 0.7 s after Stop, and the end line was never drawn.                                                                                                                                                                                                          |
| Setting on (`LONGPLAIN8 t4`)                     | After turning on "Show replies as they're written", 8 paragraphs were drawn before the end (streaming). The proof then turned it off again.                                                                                                                                                               |

- **The proof found a real bug, fixed in `206b9767cc`** (see What changed). On `f00ba90ac254`, a line said before an approval showed only after Approve (`batched-20261129T215514Z`, FAIL, `line_with_card: false`). `caa5fe3ab296` and `6b1e669dc286` pass.
- **It found a second one, on `bb4af6d48aa6`** (`batched-20261130T010514Z`, FAIL): the line before an approval was missing from the card again (`line_with_card: false`), because the review's P2 6 window started after the approval's own Bash step. `5d5189a49a` fixed it. The same run's bookkeeping case failed on the harness: it counted the header line as a bubble. `batched.py` now counts bubbles only (not the header, not the live work row) and lists every early sighting of the answer in `batched.json`; on `5d5189a49a8a` all of them were the header or the work row.
- The first 5 scenarios also passed on `6b1e669dc286` (`batched-20261129T225545Z`) and `caa5fe3ab296` (`batched-20261129T220510Z`).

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
| **1.67.73, the release** (`proof/ev-6b1e-big/ping30-bigchat-20261129T231444Z`, PASS, release `6b1e669dc286`, replies in one go)          | 0.0 s (279.7 KB `/bounded`, 37 progress events), **0 drops** | 3869 KB, about 62 s                | **77.8 s, 0 drops**                                       | 92 for 11 pings   | 2.97 MB, once                                         |
| 1.67.73 before replies in one go (`proof/ev-final/ping30-bigchat-20261129T194826Z`, PASS, release `e38e353c7a0e`)                        | 0.0 s (279.8 KB `/bounded`, 32 progress events), **0 drops** | 3860 KB, about 62 s                | **69.3 s, 0 drops**                                       | 92 for 11 pings   | 2.96 MB, once                                         |
| 1.67.73, first fix run (`proof/ev-fix/ping30-bigchat-20261129T173001Z`, PASS, release `7c91fcec2f4c`)                                    | 0.0 s (279.8 KB `/bounded`), **0 drops**                     | 3799 KB, about 62 s                | **79.2 s, 0 drops**                                       | 91 for 11 pings   | 2.92 MB, once                                         |
| **Same APK, kill switch `PB_PERF_OFF=socket-busy-pong`** (`proof/ev-killswitch/ping30-bigchat-20261129T175356Z`, release `3a36ef36f78f`) | 0.1 s (279.8 KB), 1 drop at 103 s (see below)                | 3865 KB, about 62 s                | **never in 300 s, 3 drops** (82, 201 and 320 s)           | 4 for 4 pings     | 18.8 MB, again and again (9.5 MB on the phone's wire) |
| 1.67.72, baseline (`proof/ev-baseline/ping30-bigchat-20261129T170322Z`, release `cfac6bf9e9ff`)                                          | 0.0 s, 1 drop at 19 s (airplane-mode linger)                 | 2812 KB, about 45 s                | 58.9 s, 0 drops: its ping fell 19.6 s in, the lucky phase | 11 for 11 pings   | 2.17 MB                                               |

- **Replies in one go on the big chat.** The release run's phone asked for settled text. Its 3.87 MB live reply showed at 77.8 s (69.3 s on `e38e`), carried about 2.97 MB on the socket in both runs, and had 0 drops.
- **What the fix does on the wire.** With the busy pong, the phone got a pong about every 32 KB of reply (91 in the 62 s reply), and OkHttp's 30 s ping never found itself without one. Without it, each socket died 30 to 60 s into the reply. The new socket fetched the tail again behind the reply still queued on the link, and the reply never showed. This is the 1.67.72 handoff's "backlog of more than about 1.4 MB" limit, now closed for the socket's own frames.
- **The 2 MB chat reopened.** All three runs showed the newest reply at once. The bounded snapshot sends only the newest turn (280 KB of a 3 MB chat, with "Load earlier messages"), so a reopen never queues a big backlog.
- **The kill-switch run's reopen drop at 103 s** is not the loop. That socket and the HTTP connection beside it closed in the same 0.1 s (`phone-conns.json`, 312.1 s), with nothing big in flight. The loop's drops close only the socket. It looks like the emulator's network change after the airplane-mode toggle, like the 1.67.72 baseline's drop at 19 s. The fix run had no such close.
- **Onprogress for blob bodies (P2).** RN on Android fires it. The kill-switch run's logcat has `[perf] snapshot-http status 200 ms 6903 progress-events 32` for the 280 KB snapshot, so the stall timeout's progress signal works on the phone. The release run logged `progress-events 32` too, and the fix run predates the logcat capture.
- **1.67.72's second baseline** (62 s reply, `ev-baseline/ping30-bigchat-20261129T171921Z`) stopped before the big chat: its calibration message never reached the bot while a Gradle build and a second emulator held the machine (2.6 GB free). Its F5 part is the 1.67.72 column below. The kill-switch run on the 1.67.73 APK replaces it as the "before".

**F5 and the masking on the emulator (item 2).** The fake Claude's Developer step runs a Bash command `GH_TOKEN=<key> ./gradlew assembleRelease # /home/qa/secret/path`, with a description that holds the key and `https://qa:pw@ci.example.com/job/42`. The key is built at run time. It also writes a work record with `GH_TOKEN=<key>`, `https://qa:<pw>@…`, `curl -u admin:<pw>` and `mysql --password <pw>`, where the password is random per run.

| Where                    | 1.67.72 (`ev-baseline/ping30-bigchat-20261129T171921Z`)            | 1.67.73 (`ev-6b1e/ping30-20261129T225750Z` and `ev-6b1e-paths/…234938Z`, release `6b1e669dc286`; `ev-final/…194826Z` on `e38e` and `ev-fix/…173001Z` on `7c91` read the same) |
| ------------------------ | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tasks, Developer row     | "Running: build APK with [hidden] on ci.example.com"               | same                                                                                                                                                                          |
| Task detail, work record | `mysql --password <pw> -u root`, `curl -u admin:<pw> …` (**leak**) | `mysql --password [hidden] -u root`, `curl -u [hidden] https://x.example`, "Deploy ran with [hidden] on staging"                                                              |
| Chat header              | "Working · Running: build APK with [hidden] on ci.example.com"     | same                                                                                                                                                                          |
| Transcript live work row | `GH_TOKEN=<key> ./gradlew …` (**leak**)                            | `[hidden] ./gradlew assembleRelease # /home/qa/secret/path`                                                                                                                   |
| Verdict                  | FAIL (key in the transcript, password in task detail)              | **PASS**: no key, password or `qa:pw` anywhere                                                                                                                                |

The 1.67.73 work row still shows `./gradlew` and the path (`chat_transcript_leaks_preexisting`): a command's words and paths are not secrets, and the owner's own chat shows them on purpose. The fake key and passwords are made up per run, not real ones. After each run, `proof/scrub-ev.py` overwrites every copy of them in the evidence (provider logs, server log and the throwaway server's database) with x's of the same length. A dry run over all the evidence folders finds 0 copies. A `d5866c3850c1` run, made on that build's stale JS, also passed (`ev-d5866c-stalejs/`) and is kept only for the record.

**Readable paths on the emulator (the review's P1).** The fake Claude asks to approve a Bash command: `git -C /home/harout/Claude/AI/_wt/hbots-slot-1/apps/hbots-mobile diff -- packages/contracts/src/personalProgressNote.ts && echo <hex> | sshpass -p <pw> ssh ci`, with a token in its reason. The hex, password and token are random per run. On `59f1d3f2c4c6` (the release's code), F5 and this leg both **PASS** in the same run (`ev-59f1-paths/ping30-20261130T044436Z`), with no leaks and Approve tapped clear. On `96f7c6884cd0` they passed together too (`ev-96f7-paths/ping30-20261130T024726Z`), with no leaks and Approve tapped clear; Developer's row read "Running: build APK with [hidden] on ci.example.com". On `5d5189a49a8a` they passed together too (`ev-5d51-paths/ping30-20261130T012506Z`, with the gates running beside it), with no leaks and Approve tapped clear. On `6b1e669dc286` they passed together too (`ev-6b1e-paths/ping30-20261129T234938Z`, at load 15). The paths leg also passed on its own in `…232954Z`, where F5 was not sent (the soft keyboard stayed up, a harness flake). The run showed:

- The approval card showed, with the path in its reason readable.
- The card and the live work row both read `git -C /home/harout/Claude/AI/_wt/hbots-slot-1/apps/hbots-mobile diff -- packages/contracts/src/personalProgressNote.ts && echo [hidden] | sshpass -p [hidden] ssh ci`.
- None of the 3 secrets showed anywhere on screen. Approve ran the command.
- **Two earlier runs failed on the harness, not the app.** On `caa5` and on the first `6b1e` run (`ev-6b1e/…225750Z`), the card and the masking were right, but the tap on Approve landed on the jump-to-bottom button and the Computer bar, which cover the card's lower edge after scrolling. So the command was never approved (`approved: false`). The proof now waits until the Approve button is clear of both before it taps (`approve_tap_clear: true`).

**3G was measured on `6b1e669dc286`.** The review fixes do not touch the socket, the subscribe path or what the server sends, so the A/B was not run again on `5d5189a49a8a`, `96f7c6884cd0` or `7195962f53bd` (the later fixes change only masking and its cuts, the live line's patterns, the bookkeeping match, the quiet-turn clock and the approval card).

**The 19 android3g budgets on `6b1e669dc286`: 18 within, and `stall.noticed_s` over on both versions.** `run-android3g.sh` (the QA copy of the probe, see Known), 3 runs, seed 40, phone-side link, on a quiet machine (load 2.7 at the start, the emulator free). The 1.67.72 APK ran straight after it as the A/B control, at load 3.1. 1.67.73 is level with 1.67.72 or quicker on every metric. `stall.noticed_s` was over on both, at 8.76 s against 8.3 s (see below).

| Metric                       | 1.67.72 (control) | 1.67.73 median (min to max) | Budget |
| ---------------------------- | ----------------- | --------------------------- | ------ |
| `cold.usable_s`              | 2.25              | 2.1 (2.08-2.26)             | 2.66   |
| `cold.live_s`                | 3.08              | 2.91 (2.82-3.08)            | 4.16   |
| `cold.synced_s`              | 3.54              | 3.46 (3.29-4.54)            | 6.36   |
| `cold.down_kb`               | 14.4              | 14.4 (14.4-19.0)            | 24.9   |
| `cold.update_check_s`        | 2.23              | 2.2 (2.12-2.32)             | 2.79   |
| `warm.usable_s`              | 0.61              | 0.51 (0.48-0.53)            | 0.75   |
| `warm.live_s`                | 1.12              | 0.73 (0.71-1.02)            | 1.13   |
| `warm.down_kb`               | 13.3              | 13.3 (12.9-13.3)            | 18.19  |
| `chat_open.shown_s`          | 0.57              | 0.5 (0.49-0.66)             | 0.81   |
| `chat_open.synced_s`         | 0.44              | 0.42 (0.41-0.43)            | 0.6    |
| `chat_open.down_kb`          | 7.6               | 7.6 (7.6-7.7)               | 12.36  |
| `send.echo_s`                | 0.05              | 0.04 (0.03-0.05)            | 0.16   |
| `send.first_words_s`         | 1.03              | 1.0 (1.0-1.03)              | 1.34   |
| `computer.tabs_s`            | 1.12              | 0.98 (0.97-0.98)            | 1.26   |
| `computer.stats_live_s`      | 1.14              | 0.92 (0.87-2.84)            | 2.34   |
| `computer.stream_kb_at_live` | 1.5               | 1.4 (0.8-1.9)               | 5.76   |
| `tasks.shown_s`              | 0.97              | 0.96 (0.96-0.97)            | 1.26   |
| `stall.noticed_s`            | 8.3 (over)        | 8.76 (4.74-9.32) **over**   | 7.53   |
| `stall.back_s`               | 2.39              | 2.53 (2.13-2.6)             | 3.11   |

The budget is checked on each metric's median. Evidence: `qa/hbots-16773/3g/ab7-16773/3g-20261129T235808Z`; control `3g/ab7-16772/3g-20261130T000418Z`.

**`send.first_words_s` with replies in one go.** It is 1.0 to 1.03 s in every run, against 1.03 to 1.06 s on 1.67.72. The send journey's reply is one short line, so the whole answer is drawn when the turn ends, about as soon as 1.67.72's first streamed words. For a reply with tool steps, the first thing drawn is the header's live line (the emulator proof above).

**The long reply (new journey, no budget yet).** In a second chat, the bot says one line, runs a Bash step, then writes a 5.4 KB answer in 452 pieces over 8 s (`LONGREPLY8`).

| Long reply                    | 1.67.72 (control)     | 1.67.73 median (min to max)   |
| ----------------------------- | --------------------- | ----------------------------- |
| Its end line shown (`done_s`) | 10.89 s (10.83-11.05) | 10.85 s (10.83-10.95)         |
| Synced                        | 10.92 s               | 10.79 s                       |
| Downloaded (app)              | 41.7 KB               | **25.4 KB** (25.4-26.5), −39% |
| Uploaded (app)                | 8.3 KB                | 7.1 KB                        |
| Requests                      | 2                     | 1                             |
| On the phone's wire           | 57.2 KB               | 41.8 KB                       |

The phone asks for settled text, so the server leaves out the 452 partial updates and sends the answer once. The answer shows at the same moment as 1.67.72's last streamed line.

**Earlier 3G runs of this release.**

- **`ab5` on `6b1e669dc286` (in-tree probe)** passed all but `stall.noticed_s` (8.38 s, control 6.53 s). Its `send.first_words_s` of 0.11 s in runs 2 and 3 was the probe matching an older turn's text (see Known). Long reply: 25.5 KB against 42.7 KB. `3g/ab5-16773/3g-20261129T230048Z`, `3g/ab5-16772/3g-20261129T230709Z`.
- **`ab6` ran under another worktree's gates (load 16 to 20) and does not count.** Both versions were far over, by the same amount: 11 over on 1.67.73 and 10 on 1.67.72. For example, `computer.tabs_s` was 2.03 s against 2.06 s. `3g/ab6-16773`, `3g/ab6-16772`.
- **`e38e353c7a0e`, before replies in one go:** 19 of 19 within, and the control also passed 19 of 19 (`3g/ab2-16773/3g-20261129T200345Z`, control `3g/ab2-16772/3g-20261129T200852Z`).

- **`stall.noticed_s` sits on its budget in both versions** (the release: 8.76 s, 1.67.72 control: 8.3 s; on `e38e`, 7.31 s, within). It depends on where the 5 s probe falls against the moment the link stalls, so each run lands between 4 and 9 s, in both versions:
  - 1.67.73: 6.94, 4.94, 8.75; 7.31, 4.44, 9.27; and on the release (`ab7`), 4.74, 8.76, 9.32
  - 1.67.72: 7.22, 4.01, 8.72; 7.67, 4.41, 4.86; 6.57, 4.51, 4.35; and in `ab7`, 7.16, 8.3, 8.47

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

- **Release QA on `59f1d3f2c4c6` (the release's code): 14/14 PASS in 286 s** (flows 250 s). `verify.sh` ran all 14 flows (no `--tier`, no `--emulator-apk`) with `VERIFY_RELEASE=59f1d3f2c4c6`, using the x86_64 QA APK of `59f1d3f2c4c6` (sha256 `f8f1f5a9517d191f…`). Evidence: `qa/hbots-16773/emulator/hbots-16773-release-qa-59f1-20261130T043946Z`. Flow 10: Approve ran the command, Deny declined it, and an unanswered card auto-declined after 129 s. FATAL 0, JS errors 0.
- **`96f7c6884cd0`: 14/14 PASS in 275 s** (flows 241 s). `verify.sh` ran all 14 flows (no `--tier`, no `--emulator-apk`) with `VERIFY_RELEASE=96f7c6884cd0`, using the x86_64 QA APK of `96f7c6884cd0` (sha256 `0d4f2fcbd6a5940b…`). Evidence: `qa/hbots-16773/emulator/hbots-16773-release-qa-96f7-20261130T024247Z`. Flow 10: Approve ran the command, Deny declined it, and an unanswered card auto-declined after 122 s.
- **`5d5189a49a8a`: 14/14 PASS in 310 s** (flows 264 s, with the gates running beside it). `verify.sh` ran all 14 flows (no `--tier`, no `--emulator-apk`) with `VERIFY_RELEASE=5d5189a49a8a`, using the x86_64 QA APK of `5d5189a49a8a`. Evidence: `qa/hbots-16773/emulator/hbots-16773-release-qa-5d51-20261130T011953Z`. Flow 10: Approve ran the command, Deny declined it, and an unanswered card auto-declined after 124 s. `bb4af6d48aa6` also passed 14/14 (`…-release-qa-bb4a-…`).
- **`6b1e669dc286` passed 14/14 in 294 s** (flows 255 s). `verify.sh` ran all 14 flows (no `--tier`, no `--emulator-apk`) with `VERIFY_RELEASE=6b1e669dc286`, using the x86_64 QA APK of `6b1e669dc286`. Evidence: `qa/hbots-16773/emulator/hbots-16773-release-qa-6b1e-20261129T225047Z`. Flow 10 (approval card): Approve ran the command, Deny declined it, and an unanswered card auto-declined after 129 s. Flow 5 showed Developer "Working · …" on the Tasks tab.
- **`caa5fe3ab296` also passed 14/14**, in 285 s (`…-release-qa-caa5-…`).
- **`e38e353c7a0e`** (before the two new items) passed 14/14 in 310 s (flows 263 s). `verify.sh` ran all 14 flows (no `--tier`, no `--emulator-apk`) with `VERIFY_RELEASE=e38e353c7a0e`. It used the x86_64 QA APK of `e38e353c7a0e` (sha256 `9db33177895fa537…`, signed with a throwaway key), whose bundle has the one-pass patterns. Evidence: `qa/hbots-16773/emulator/hbots-16773-release-qa-e38e-20261129T194312Z`. Earlier runs: `3a36ef36f78f` passed 14/14 in 497 s (`hbots-16773-release-qa-20261129T180835Z`), and `d5866c3850c1` passed 14/14 in 327 s, but on `3a36`'s JS (`…-release-qa-final-20261129T191932Z`).
- Flow 8 found FATAL 0 and JS errors 0. Flow 5 showed Developer "Working · …" on the Tasks tab, and flow 10 showed the approval card's command.

## Migration

None (165 before and after). The runner skips the backup.

## Rollback

Binary rollback to 1.67.72 (`cfac6bf9e9ff`). No schema change.

- A 1.67.72 server sends no busy pongs. A 1.67.73 phone on it behaves as 1.67.72 did: a live reply over about 30 s of link time can drop the socket.
- A 1.67.72 phone on a 1.67.73 server asks for `frameParts`, so it gets the busy pongs. OkHttp ignores unasked-for pongs except as a sign of life, which is the fix.
- **Replies in one go after a rollback.** A 1.67.73 phone still sends `settledTextOnly`. A 1.67.72 server's subscribe schema drops the unknown key (checked by decoding with the 1.67.72 shape), so the server streams every update as before. The phone's own filter still holds the reply until the turn ends, so it looks the same, at 1.67.72's byte cost. Without `replyStatus`, the Tasks row shows its old line.
- **The reminder fix is server-only.** On 1.67.72, Claude sessions get CronCreate and the rest back.
- The masking runs on the phone and in `packages/contracts`, so a 1.67.72 phone keeps the old rows on either server. The server's own `liveStatusLine` uses the wider redaction from 1.67.73 on.

## Gate evidence

<!-- gate-evidence:begin sha=7195962f53bd4868d9a3f5e82b597eac478d03f9 release=7195962f53bd json-sha256=aafbc36109a1d873a49ca92dcaf3e8158aedde5bcfc5a1e4014e3161dfe96a8c result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/integration/transferBudgetV2.integration.test.ts, apps/server/src/mcp/toolkits/personal/routineHandlers.test.ts, apps/server/src/mcp/toolkits/personal/tools.ts, apps/server/src/orchestration-v2/SettledTextOnly.test.ts, ...; selected 490 test files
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
gate timing: 889 s wall, 1352 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 15327 MB, swap growth 1 MB, peak load 11.4
  preflight            guards   start    0 s     10 s   1 job  PASS  |#
  server-tests         selected start   10 s    689 s  12 jobs PASS  | ##############################################
  server-tsc           whole    start    0 s     36 s   1 job  PASS  |##
  web-tests            whole    start  548 s    132 s   1 job  PASS  |                                     #########
  web-tsc              whole    start  379 s     24 s   1 job  PASS  |                          ##
  e2e                  whole    start   10 s    309 s   1 job  PASS  | #####################
  personal-client      whole    start  319 s     60 s   1 job  PASS  |                      ####
  hbots-mobile         whole    start  680 s     77 s   1 job  PASS  |                                              #####
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start  403 s     14 s   1 job  PASS  |                           #
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  757 s    132 s   1 job  PASS  |                                                   #########
```

<!-- gate-timing:end -->
