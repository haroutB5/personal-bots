# 1.68.1: Inline images and videos in bot replies, and Antigravity brain artifacts

Branch `fix/inline-chat-media` from `a0412360d22` (1.68.0's `MAIN_SHA`, release `a9a2a9380ff6`). Built in worktree `_wt/hbots-inline-chat-media`.

- Release `71804fdaaa38`, rollback `a9a2a9380ff6` (1.68.0, live).
- **No schema migration (215 → 215).** Binary rollback is safe.
- **Full track:** `apps/hbots-mobile` and `packages/shared` changed, so this ships both the server release and the signed arm64 Android APK (`latest.json`).

## Root causes

1. **Markdown image embeds left a stray `!` (`packages/shared/src/markdown.ts`):** `parseMarkdown` scanned `[label](dest)` links without handling a leading `!`, so `![alt](path)` rendered as literal `!` followed by a file chip.
2. **Antigravity artifacts were rejected as credentials (`apps/server/src/workspace/HostFilePaths.ts`):** `isProtectedBotsData` denied every path under `userdata/` except `attachments/` and `browser-artifacts/`, blocking Antigravity's artifact directory (`userdata/providers/antigravity/<sha256>/antigravity-acp/brain/<conversation-id>/...`).
3. **Linked/embedded images rendered only as filename chips (`apps/hbots-mobile`):** Unlike videos (`VideoPosterCard`) and sent attachments (`AttachmentImage`), images linked or embedded in assistant messages did not display inline automatically.

## What it does

- **Shared Markdown parser (`packages/shared/src/markdown.ts`):** Parses `![alt](dest)` and `![](dest)` cleanly into file spans (with alt text as label, falling back to basename) without leaving a stray `!`, and grants those paths through `messageFileLinkPaths`.
- **Server host file access (`apps/server/src/workspace/HostFilePaths.ts`):** Allows `userdata/providers/antigravity/<64-hex>/antigravity-acp/brain/<conversation-id>/...` for linked artifacts, screenshots, and videos, while keeping `.system_generated` transcripts/logs, `antigravity-oauth-token`, `acp_token.json`, `usage-home`, `settings.json`, `conversations/*.db`, `.env`, and symlinks to protected paths strictly denied.
- **Android chat UI (`apps/hbots-mobile/src/chat/MessageImageCard.tsx`, `inlineImageLayout.ts`, `MessageList.tsx`, `filePreviewModel.ts`):**
  - Renders images linked or embedded in assistant messages inline automatically, aspect-ratio sized from server `imageDimensions`, `HEAD` size-checked ≤ 20 MB before decode, tapping opens the full pinch-to-zoom preview sheet, and falls back to a tappable file chip on missing/denied/oversized/unreadable files.
  - Embedded videos (`![alt](clip.mp4)`) render their 16:9 play card cleanly without a stray `!` and open in the player even from Antigravity `brain/` paths.

## Commits

| Commit       | What                                                                                  |
| ------------ | ------------------------------------------------------------------------------------- |
| `137a6cf76d` | Render embedded/linked images and videos inline and allow Antigravity brain artifacts |
| `71804fdaaa` | Version bump to 1.68.1                                                                |

## Verification

- **Gates** (`gates-linux.scoped.json`, full untiered, full track with background arm64 APK build) on `71804fdaaa38`:
  - **PASS:** preflight (11 s), personal-client (37 s), server-tests (40 selected files, 142 s), parity (17 s), web-tsc (79 s), server-tsc (147 s), e2e (12 journeys, 300 s), web-tests (95 s), hbots-mobile (74 s), and arm64 release APK (202 s).
  - **Skipped:** hbots-mobile-kotlin and release-tools (no inputs changed).
  - **Wall time:** 623 s (`dev-team/qa/hbots-1681/gates-71804fdaaa38.log`).
  - **APK:** `dev-team/qa/hbots-1681/hbots-1.68.1-arm64-release.apk`, sha256 `dc413ab619cb80356856bf3472607659409b800b5fc0dea2d70f47902fb85719`.
- **Direct package tests** run on `137a6cf76d`:
  - `packages/shared`: `markdown.test.ts` + `messageFileLinks.test.ts` (27/27 PASS).
  - `apps/server`: `HostFilePaths.test.ts` (115/115) + `AssetAccess.test.ts` (55/55, including Antigravity `brain/` allow and `.system_generated`/token deny).
  - `apps/hbots-mobile`: full suite 224/224 files, 2,389/2,389 tests PASS (`MessageImageCard.test.ts`, `inlineImageLayout.test.ts`, `messageList.reconciler.test.ts` R21), `tsc --noEmit` exit 0, `lint` 0 errors.

## Gate evidence

<!-- gate-evidence:begin sha=71804fdaaa38009096563fa8e342cb64426230a8 release=71804fdaaa38 json-sha256=52657e580b4c05ce566f92a6eb7771861b9f6c3c874162de120153d4a98ba010 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/assets/AssetAccess.test.ts, apps/server/src/workspace/HostFilePaths.test.ts, apps/server/src/workspace/HostFilePaths.ts, packages/shared/src/markdown.test.ts, ...; selected 40 test files
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, selected: e2e inputs changed: apps/server/src/assets/AssetAccess.test.ts, apps/server/src/workspace/HostFilePaths.test.ts, apps/server/src/workspace/HostFilePaths.ts, packages/shared/src/markdown.test.ts, ...; selected 12 journeys
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner
- not run by any gate: packages/shared/src/markdown.test.ts

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 619 s wall, 904 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 16521 MB, swap growth 0 MB, peak load 6.4
  preflight            guards   start    0 s     11 s   1 job  PASS  |#
  server-tests         selected start   11 s    142 s   5 jobs PASS  | ##############
  server-tsc           whole    start  100 s    147 s   1 job  PASS  |          ##############
  web-tests            whole    start  247 s     95 s   1 job  PASS  |                        #########
  web-tsc              whole    start  153 s     79 s   1 job  PASS  |               ########
  e2e                  selected start   11 s    300 s   1 job  PASS  | #############################
  personal-client      whole    start    0 s     37 s   1 job  PASS  |####
  hbots-mobile         whole    start  342 s     74 s   1 job  PASS  |                                 #######
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start  142 s     17 s   1 job  PASS  |              ##
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  417 s    202 s   1 job  PASS  |                                        ####################
```

<!-- gate-timing:end -->
