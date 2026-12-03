# 1.67.82: full markdown in chat replies with one shared parser, less battery while a bot works, Gemini 4 Live voice calls

Branch `opuser/hbots-16782` from main `e91b2c5c4f` (1.67.81, release `9d90f930f6e5`). Commits:

| Commit       | What                                      |
| ------------ | ----------------------------------------- |
| `83c2ccb430` | merge Neon's Gemini 4 Live (`2955978029`) |
| `cadc26f19f` | version bump                              |
| `1d0d773639` | mobile package version                    |
| `6b1e10d5da` | `model_fallback` pass renewal             |
| `4369a249ef` | battery probe                             |
| `1bb7cecf22` | full GFM markdown with a shared parser    |
| `1585ac53f9` | markdown probe                            |
| `ecf0d2b750` | `android-motion-rest`                     |
| `ae9a86f52f` | review round 1 fixes                      |
| `df88723530` | review round 2 fixes                      |

- Built in worktree `_wt/hbots-16782`.
- Release `df88723530ae`, rollback `9d90f930f6e5`.
- **No schema migration** (165 → 165).
- Server and phone release: the file-read grant and voice renewal are server code; the markdown, the motion rest and the Live client are in the APK.

Built and reviewed by Opuser for Opusito (task 87a1e13d).

## What changed

### Battery (Android)

**Probe.** A new verify probe, `VERIFY_PROBE=battery` (`batteryprobe.py`), measures three windows: idle chat, a streaming PERFLIVE turn, and the full-screen browser live view. Each window is 3 reps of 40 s. It reads app CPU per thread from `/proc`, context switches, and gfxinfo frames per second.

Baseline at `4369a249ef`, median ms of app CPU per second:

| Window | CPU   | Frames | Notes            |
| ------ | ----- | ------ | ---------------- |
| idle   | 27.0  | 0 fps  |                  |
| stream | 654.9 | 60 fps | RenderThread 431 |
| live   | 326.2 | 29 fps |                  |

**Offender.** Streaming draws 60 fps even though text deltas arrive at 25/s and a live turn's text is held back. Two pulse-dot experiments (a quantized native loop and a 10 Hz JS-stepped dot) measured no win, and both were reverted. A diagnostic build with every looping motion frozen measured 105.9 ms/s at 0.5 fps. So the chat header's avatar loop and the work row's dot together were the whole 60 fps.

**Kept: `ecf0d2b750` `android-motion-rest`.**

- **Behaviour:** a looping motion plays for 15 s after it starts or changes, then holds still. The avatar shows its still drawing; the dot eases back to full.
- **Finish hop:** it still plays when the work really ends.
- **Replay:** a new avatar motion, or leaving and reopening the screen, plays the loop again.
- **Kill switch:** `PB_PERF_OFF=android-motion-rest`. It is documented in `scripts/personal/perf/README.md`.

Measured back to back on the same laptop:

| Window              | Before     | After      | Notes              |
| ------------------- | ---------- | ---------- | ------------------ |
| stream CPU          | 651.5 ms/s | 253.4 ms/s | −61%               |
| stream frames       | 60 fps     | 14.9 fps   |                    |
| stream RenderThread | ~430 ms/s  | 114 ms/s   |                    |
| stream JS           | ~144 ms/s  | 102 ms/s   |                    |
| idle                | 26.0 ms/s  | 27.3 ms/s  | noise, 0 fps both  |
| live                | 313.1 ms/s | 314.9 ms/s | noise, 29 fps both |

**Not changed:**

- **Live view:** each frame is the full-window redraw the live pictures need (software GPU on the emulator). There was no safe win.
- **Idle:** 27 ms/s comes from periodic JS timers and draws 0 frames. It is small, so it was left alone.

### Markdown (`packages/shared/src/markdown.ts`, `apps/hbots-mobile`)

**One parser.** The phone draws with `parseMarkdown`, and the server's per-message file-read grant (`messageFileLinkPaths`) walks the same parse. Grant parity holds by construction: a path is granted only if the phone draws it as a file link.

Added:

- CommonMark emphasis (delimiter runs, flanking, the `_` intraword rule, the rule of three), so nested bold and italic, `***x***` and `___x___` work;
- `~~strike~~`, while a single `~` stays literal;
- horizontal rules, ATX headings 1-6 with their own sizes, and setext headings;
- task checkboxes;
- formatted link labels, parentheses and `<dest>` in URLs, and titles;
- double-backtick code;
- `~~~` and 4-backtick fences, with `c++`-style language tags;
- backslash escapes;
- multi-line (lazy) quotes, with blocks nested inside quotes;
- list continuation lines.

`snake_case` and `2 * 3 * 4` stay literal. The streaming cache reuses settled blocks.

**Hostile input.** Hostile messages are linear: deep emphasis is flattened without recursion; link destinations are capped at 4096 characters and 32 parentheses; code-span closers come from an index of backtick runs. Links in a paragraph that also holds a file link now go through the same `linkTarget` check, so only http(s) leaves the app.

### Gemini 4 Live (`83c2ccb430`, `6b1e10d5da`)

- Neon's verified upgrade to Gemini 4 Live is merged.
- A model-unavailable 1008 on an opened socket has spent the single-use pass. The call controller then mints one fresh pass with the new renew reason `model_fallback` and reconnects on `gemini-3.8-live`.
- The server allows one renewal per reason per call and leaves the Search-quota memory alone.

## Reviews

**Opus review of `e91b2c5c4f..1585ac53f9`.** It found 3 P1s, all fixed in `ae9a86f52f` with tests that fail on the old code:

1. emphasis nested thousands deep overflowed the stack while drawing;
2. quadratic parse paths existed in link destinations, address trimming, heading blanks and list regexes with `\r`, and in the emphasis bottoms;
3. the flow path opened `tel:` and custom-scheme links.

It confirmed parity holds, with no extra grant. It fuzzed about 40,000 messages and found streaming equal to a fresh parse. The Gemini renewal was correct.

**Re-review.** The P1s are fixed. Old and new output were identical over 180,000 random messages. It found 2 P2s, both fixed in `df88723530`:

1. resting spent the avatar's "done" hop mid-turn;
2. code-span lookups inside link labels rescanned the message.

**Final re-review of `df88723530`:** P1 0, P2 0, P3 0. The differences it found against `ae9a86f52f` are bug fixes: the old shared `misses` set went stale, and now code spans match micromark.

## Known risks and left for later

- **Visible change, the owner's call.** The header avatar and the work-row dot stop moving after 15 s of an unchanged state. The status line and the dot's colour still show that the bot is working. Turn it off with `PB_PERF_OFF=android-motion-rest`; the phone follows on its next compat check, and a mounted avatar or dot picks it up on its next render.
- **The dot does not replay on each new step**, only on a new turn or a reopened screen.
- **Lab numbers only.** They come from the x86_64 emulator with a software GPU. A phone's GPU makes each frame cheaper, so the absolute saving on a phone will be smaller, though the 60 → 15 fps drop holds. No field numbers yet.
- **Long-link and parser deviations (P3).** A link destination over 4096 characters, or a title over 1000, draws as text. Known CommonMark deviations remain:
  - nested links;
  - setext underlines shorter than 3 characters;
  - any number interrupting a paragraph;
  - lazy setext and fence lines in quotes;
  - a link label's own formatting is dropped in a paragraph that also holds a file link.
- **Existed before, not changed:**
  - `pathLike` turns any code span with a slash into a file chip;
  - the grant parses the full `message.text`, while the phone hides a choices block;
  - a narrow renewal race exists on the server.
- **Damaged pack.** The repository has one damaged pack file (`pack-af8e5325...`). Staging, the gates and both APK builds read every object they needed without error, so no loose objects had to be restored. Do not run gc or prune on that repository.

## Verification

- **Unit tests:**
  - shared markdown and links: 26/26;
  - mobile chat, avatar and motion: 549/549 (52 files);
  - server `agentContextBudget` and the grant tests (`AssetAccess`, `http`, `TurnStartReads`): 76/76;
  - mobile tsc: exit 0; lint and fmt: clean.
- **Emulator markdown probe:** `VERIFY_PROBE=markdown` at `ae9a86f52f` PASSED in 54 s. Every GFM shape is drawn and no raw marker is on screen. Screenshot: `qa/hbots-16782/markdown-gfm-ae9a86f52f.png`. Evidence: `qa/hbots-16782/markdown/markdown-md-ae9a86f52f-20261203T010052Z`. The renderer did not change after `ae9a86f52f`; `df88723530` touches only the parser's code-span lookup (same output) and the avatar.
- **Battery runs:** `qa/hbots-16782/battery/`:
  - `battery-base1.out` and `battery-md1.out`;
  - `battery-pulse1.out` and `battery-pulse2.out` (rejected);
  - `battery-diagstatic.out` (attribution);
  - `battery-motionrest.out` (kept).
- **The chain on `df88723530ae`** ran with no edits during the run. Log: `qa/hbots-16782/chain-df88723530.log`.
  - **Stage:** ok in 21 s.
  - **Full gates:** PASS in 1047 s wall, with the background arm64 build (table below), with `NODE_ENV` and `PB_SECRET_*` unset. The gates list `packages/shared/src/markdown.test.ts` and `messageFileLinks.test.ts` as "not run by any gate"; they were run by hand at `df88723530` (26/26).
  - **x86 QA APK:** built in 121 s. The only dirty path was this untracked handoff, which the gates write.
- **arm64:** `qa/hbots-16782/hbots-1.67.82-arm64-release.apk`, sha256 `186e655d142128d2609f925ad7daae882555e2d06216195e18aeda2b1dfaf783`.
- **16 emulator flows:** 16 PASS, 0 FAIL, in 287 s against the staged release `df88723530ae`, using the x86 QA APK of the same commit on FindX9Pro-QA. Evidence: `qa/hbots-16782/emulator/hbots-16782-release-qa-df88723530ae-20261203T013702Z`.

## Gate evidence

<!-- gate-evidence:begin sha=df88723530ae9541421d17c8cd5fb27ebfb0907e release=df88723530ae json-sha256=dd3492e642c3df375072d0b54ab47a3db6d079919ed2ce15258d77decef3152f result=PASS -->

- server-tests: PASS, exit 0
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, exit 0
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner
- not run by any gate: packages/shared/src/markdown.test.ts
- not run by any gate: packages/shared/src/messageFileLinks.test.ts

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 1047 s wall, 1715 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 14698 MB, swap growth 72 MB, peak load 8.3
  preflight            guards   start    0 s     10 s   1 job  PASS  |#
  server-tests         whole    start   10 s    879 s   4 jobs PASS  | ##################################################
  server-tsc           whole    start  305 s    164 s   1 job  PASS  |                 #########
  web-tests            whole    start  624 s    123 s   1 job  PASS  |                                    #######
  web-tsc              whole    start  347 s     93 s   1 job  PASS  |                    #####
  e2e                  whole    start   10 s    295 s   1 job  PASS  | #################
  personal-client      whole    start    0 s     43 s   1 job  PASS  |##
  hbots-mobile         whole    start  747 s     94 s   1 job  PASS  |                                           #####
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start  440 s     15 s   1 job  PASS  |                         #
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  841 s    206 s   1 job  PASS  |                                                ############
```

<!-- gate-timing:end -->
