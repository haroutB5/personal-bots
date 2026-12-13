# 1.67.95: videos in chat play on the phone; preview images zoom

Branch `release/hbots-16795` from `c0d32cbc08` (1.67.94's `MAIN_SHA`, release `f6c680ae2132`). Built in worktree `_wt/hbots-16795`.

- Release `2c1974a8e0b7`, rollback `f6c680ae2132` (1.67.94, live).
- **No schema migration (171 → 171).** Binary rollback is safe.
- **Full track, new APK required:** `expo-video` is a new native module (and is patched and built from source), so this ships the server release and the arm64 Android APK (`latest.json`). A phone on 1.67.94's APK cannot play video until it installs this one.
- Notify thread: `759552c5-0b8c-4680-8cc6-5c7487c8081e` (Harout: "Have it render and show the videos in chat").

## What it does

- **Video preview (`apps/hbots-mobile/src/sheets/VideoPreview.tsx`, `FilePreviewSheet.tsx`, `filePreviewModel.ts`):**
  - mp4, m4v, mov and webm open in the file preview sheet in an `expo-video` player with its native controls: play/pause, seek bar, fullscreen. A Mute switch sits underneath.
  - Nothing autoplays. The player streams from the same signed per-file asset URL the image preview uses (`issueAssetUrl` over the authenticated RPC, 1-hour capability, no session token in the URL, asset paths untraced). It asks the server for byte ranges as it plays and seeks, never the whole file; `useCaching: false`.
  - A clip over 500 MB (`VIDEO_PREVIEW_MAX_BYTES`, from a HEAD before the player starts) gets its own refusal. A HEAD that fails or has no size does not block playback.
  - Player errors split into "Can't play this video" (decoder/container: the phone cannot decode it) and "Couldn't load the video" (fetch failed: a fresh link can fix it), each with Try again. The native error text is never shown, because it can quote the signed URL.
- **Chat cards (`apps/hbots-mobile/src/chat/VideoCard.tsx`, `MessageList.tsx`):** a video a bot links draws a play card (`Play video <name>`) in place of the file chip. A video attachment draws a video card in user bubbles and both assistant paths. A card mounts its sheet only after the first tap, so a long chat pays nothing for it.
- **Image zoom (`ZoomableImage.tsx`, `zoomMath.ts`):** pinch, pan and double-tap zoom in the preview sheet, with a cap, clamped pans, a tall strip opening at full width, and zoom in/out/reset accessibility actions. A pan at 1x still scrolls and dismisses the sheet.
- **Server:** no code change. `http.ts`'s asset route already answers Range (206, suffix, clamped, 416), HEAD and If-Range. New tests pin that for video, and pin the link checks.
- **expo-video touch patch (`patches/expo-video@57.0.5.patch`):** with native controls on, expo-video's `VideoView` forwards touches to JS from `onInterceptTouchEvent`. The Media3 seek bar asks its parents not to intercept while it scrubs, so JS never saw the drag end, and the next tap anywhere in the sheet (Mute, Close) was lost. `VideoView` now keeps intercepting and passes the request up, as React Native's root views do. expo-video ships a prebuilt AAR, so `expo.autolinking.buildFromSource` lists it, and it is pinned to `57.0.5`.
- **Release tooling:** `gate-scope.test.mjs`'s 1.67.20 replay expected 31 server tests; the current tree selects 33 (already on main, unseen while release-tools was skipped). Updated with the two tests named.

## Commits

| Commit       | What                                                                                    |
| ------------ | --------------------------------------------------------------------------------------- |
| `26d668a96d` | Play chat videos in the file preview, zoom images; server video Range/auth tests        |
| `a64c8af4f1` | Tests for the video preview states and attachment detection                             |
| `5c06a92d47` | Independent review fixes (sheet per tap, load vs decode errors, lenient HEAD, gestures) |
| `1d8cc57bcb` | Emulator video probe (`VERIFY_PROBE=video`, fake CLI `VIDEOLINK`)                       |
| `8b733ef6d7` | expo-video touch patch, build from source; probe fixes                                  |
| `23cb9d821a` | Version bump to 1.67.95                                                                 |
| `2c1974a8e0` | Gate-scope replay expectation 31 → 33                                                   |

## Verification

- **Emulator (x86_64 QA APK with the patch, 360x785 dp, dark):** `VERIFY_PROBE=video` PASS in `dev-team/qa/hbots-16795/emulator/hbots-16795-video12-20261213T172632Z`. The closecall mp4 linked by the fake bot draws a play card (no file chip), opens paused at 0:00/0:07, plays, seeks 0:04 → 0:02 by a drag on the seek bar, and one tap right after the scrub reads Muted. Before the patch that tap was lost in 3 of 3 runs (`video5diag`, `video6diag`, `video10`); a tap before any scrub always worked (`video6diag`).
- **Server tests (`apps/server/src/assets/AssetAccess.test.ts`, describe `message-file video`):**
  - streams a linked mp4 inline in byte ranges so the player can seek
  - labels mov, m4v and webm clips with playable video types
  - refuses a tampered, renamed or expired video link
  - refuses a video the message does not link, outside paths and protected files
  - answers real Range and HEAD requests on the asset route without a session
  - serves a video attachment inline with byte ranges
- **Mobile tests:** `filePreviewModel.test.ts` (video route, size cap, refusal, `isPlayableVideoAttachment`, `videoErrorKind`), `videoLayout.test.ts`, `zoomMath.test.ts`, `messageList.reconciler.test.ts` R19 (linked video play card) and R20 (video attachments).
- **Fake CLI:** `cli.test.mjs` "VIDEOLINK links the video it is given as a markdown file link" (16/16; no gate runs this file).
- **Release APK:** `qa/hbots-16795/hbots-1.67.95-arm64-release.apk`, sha256 `58ad6d7c78ceb6fd553f40d4892a428ccab4116972bc8d14c272179b8ced9f76`. Its `classes4.dex` has `expo.modules.video.VideoView.requestDisallowInterceptTouchEvent`, so the touch patch is in the shipped build, not only the QA APK.
- **Gate runs on `2c1974a8e0b7`:** run 1 failed server-tests on the timing test `src/personal/desktop/routes.test.ts` "says whether focus is in a text field…" (2 expected, 1 after a 40 ms wait; release-tools passed). Run 2 failed release-tools on the lane test `dev-team-tools/tools.test.mjs:350` (`emulator-b` took Android slot 1 before `gradle-a`, a spawn race; nothing under `dev-team-tools` changed; server-tests passed). Run 3, unchanged, passed everything with the arm64 build (below). Both flakes are on main too and are not touched by this release.
- **Not proved:** webm and mov playback on a real phone (only mp4 played on the emulator; the server serves their types and the route accepts them); the 500 MB refusal and the two error texts on a device (unit-tested only); pinch zoom on a device (math unit-tested; no emulator pinch). The expo-video touch patch (`8b733ef6d7`) landed after the independent review, so it was not reviewed independently.

## Gate evidence

<!-- gate-evidence:begin sha=2c1974a8e0b7dc25ef5b45c4935c54b08ab969b4 release=2c1974a8e0b7 json-sha256=f928cc1dbed1b5150c42e6a93547d3c84e306dc8d1bc9b6a19a21803a172765a result=PASS -->

- server-tests: PASS, exit 0
- server-tsc: PASS, exit 0
- web-tests: PASS, exit 0
- web-tsc: PASS, exit 0
- e2e: PASS, exit 0
- personal-client: PASS, exit 0
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: PASS, exit 0
- parity: PASS, exit 0
- release-tools: PASS, exit 0
- not run by any gate: scripts/personal/testing/fake-claude/cli.test.mjs

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 1215 s wall, 2743 s if serial; budget 5 of 12 cores, server lanes 4; min MemAvailable 11190 MB, swap growth 0 MB, peak load 17.1
  preflight            guards   start    0 s      6 s   1 job  PASS  |#
  server-tests         whole    start    6 s   1083 s   4 jobs PASS  |#####################################################
  server-tsc           whole    start  300 s     56 s   1 job  PASS  |               ###
  web-tests            whole    start  726 s    142 s   1 job  PASS  |                                    #######
  web-tsc              whole    start    0 s     12 s   1 job  PASS  |#
  e2e                  whole    start    6 s    294 s   1 job  PASS  |###############
  personal-client      whole    start  356 s     61 s   1 job  PASS  |                  ###
  hbots-mobile         whole    start  868 s    105 s   1 job  PASS  |                                           #####
  hbots-mobile-kotlin  whole    start  554 s    172 s   1 job  PASS  |                           ########
  parity               whole    start  417 s     22 s   1 job  PASS  |                     #
  release-tools        whole    start  424 s    790 s   1 job  PASS  |                     #######################################
  arm64 build (bg)     android  start  974 s    220 s   1 job  PASS  |                                                ###########
```

<!-- gate-timing:end -->
