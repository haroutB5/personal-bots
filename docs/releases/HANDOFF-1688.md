# 1.68.8: consistent laptop/server RAM stats and large video HLS streaming (no new upstream)

Branch `feat/hbots-stats-large-video` from `00c1a45d9d1` (`personal-bots/main`, live 1.68.7). Built and shipped by Neon with Harout's explicit OK in thread `76666aea-7e2a-4439-b69c-54a945226018`.

- Release `791e2422a57f` (full `791e2422a57fae01be5960094ca1028e5a5faea6`), rollback `3b6a25faecae` (live 1.68.7).
- Schema migration 225 -> 225: no migration and no schema change (backup skipped).
- Track: full. The phone app changes, so a new arm64 APK is published and phones update themselves.

## What changes for Harout

1. **Consistent laptop and server stats lines:** The laptop stats line under the Bots header now uses the exact same format as the server line (`Laptop · CPU 2% · RAM 6/31 GB · Disk 223 GB free` alongside `Server · CPU 1% · RAM 10/15 GB · Disk 238 GB free`), showing RAM as `used/total GB` instead of a percentage.
2. **Play large videos (> 500 MB) on the phone:** Multi-gigabyte videos (such as 9.6 GB 1080p120 clips) are no longer blocked by the 500 MB cap. Instead of pulling the raw file over the relay, the server transcodes 6-second 720p30 H.264/AAC HLS segments on demand in 60-second bursts (`/api/personal/video-hls/<token>/<name>/index.m3u8`), and the phone streams them natively via `expo-video` (Media3 ExoPlayer HLS) with a `Streaming 720p · <size>` badge.

## Implementation details

- **Mobile stats (`apps/hbots-mobile/src/computer/serverStats.ts`, `apps/hbots-mobile/src/shell/SystemStatsLine.tsx`):** Added `laptopStatParts` and `laptopAriaLabel` matching `serverStatParts` (with graceful fallback to `RAM N%` if an older server omits GB figures), rendered with the shared `PartsText` component.
- **Server HLS streaming (`apps/server/src/personal/videoHls/videoHlsStreamer.ts`, `videoHlsRoute.ts`, `apps/server/src/personal/http/routes.ts`):** Reuses `AssetAccess.resolveAsset` (identical signed token, expiry, secret denylist, and message-link enforcement as `/api/assets`), rejects downloads and non-video files, probes duration with `ffprobe`, transcodes 60-second bursts with `ffmpeg` (`libx264 -preset veryfast -crf 23 -maxrate 4M -bufsize 8M -threads 4`, `nice 10`, optional audio `-map 0:a:0?`), caps concurrent workers to 2, and enforces a 5-minute idle timeout and 256 MB LRU temp cache with full cleanup on shutdown.
- **Mobile HLS playback (`apps/hbots-mobile/src/sheets/filePreviewModel.ts`, `FilePreviewSheet.tsx`, `VideoPreview.tsx`, `apps/hbots-mobile/src/chat/VideoCard.tsx`):** Rewrites signed asset URLs for videos over 500 MB to `/api/personal/video-hls/<token>/<name>/index.m3u8` and plays with `contentType: "hls"`.

## Compatibility

- **Wire format:** Additive personal HTTP route `/api/personal/video-hls/*`; no RPC contract or database schema changes.
- **Old phone on new server:** Older phones continue working unchanged (falling back to the 500 MB cap until self-updated).
- **New phone on old server:** Videos under 500 MB stream directly as before; videos over 500 MB only use HLS once the server is on 1.68.8+.

## Verification

- Sealed gates on `791e2422a57f`: 5 of 5 required gates PASS (`server-tests` 51 files, `server-tsc`, `e2e` 12 journeys, `hbots-mobile` 226 files / 2422 tests, `parity`) plus `arm64 build (bg)` PASS in 381 s wall time (`web-tests`, `web-tsc`, `personal-client`, `hbots-mobile-kotlin`, and `release-tools` skipped by scope).
- Targeted unit tests added in `serverStats.test.ts`, `filePreviewModel.test.ts`, `videoHlsStreamer.test.ts` (including a real `ffprobe`/`ffmpeg` synthetic MP4 -> HLS playlist + MPEG-TS sync byte test), and `videoHlsRoute.test.ts` (HTTP playlist/segment streaming + auth/bounds rejection).
- Signed arm64 release APK built and verified on this laptop (`dev-team/qa/hbots-1688-stats-video/hbots-1.68.8-arm64-release.apk`, 55,043,529 bytes, sha256 `e6ba698540b4e584afaf931417d7b966bffb7f8fa89d5813006dad038897639a`, versionCode `1068008`, `arm64-v8a` only, `verify-apk.mjs` + `apksigner` vs `release-cert.sha256` PASS).

## Gate evidence

<!-- gate-evidence:begin sha=791e2422a57fae01be5960094ca1028e5a5faea6 release=791e2422a57f json-sha256=8c8a63660ee165edd8e474abad1916b8177247fa09399e62c95174b43e1d2fd6 result=PASS -->

- server-tests: PASS, selected: server-tests inputs changed: apps/server/src/personal/http/routes.ts, apps/server/src/personal/videoHls/videoHlsRoute.test.ts, apps/server/src/personal/videoHls/videoHlsRoute.ts, apps/server/src/personal/videoHls/videoHlsStreamer.test.ts, ...; selected 51 test files
- server-tsc: PASS, exit 0
- web-tests: SKIPPED, skip: no changed path is an input of web-tests: apps/web, packages
- web-tsc: SKIPPED, skip: no changed path is an input of web-tsc: apps/web, packages
- e2e: PASS, selected: e2e inputs changed: apps/server/src/personal/http/routes.ts, apps/server/src/personal/videoHls/videoHlsRoute.test.ts, apps/server/src/personal/videoHls/videoHlsRoute.ts, apps/server/src/personal/videoHls/videoHlsStreamer.test.ts, ...; selected 12 journeys
- personal-client: SKIPPED, skip: no changed path is an input of personal-client: packages/personal-client, packages/client-runtime, packages/contracts, packages/shared
- hbots-mobile: PASS, exit 0
- hbots-mobile-kotlin: SKIPPED, skip: no changed path is an input of hbots-mobile-kotlin: apps/hbots-mobile/modules/_/android, apps/hbots-mobile/modules/_/expo-module.config.json, apps/hbots-mobile/plugins, apps/hbots-mobile/app.config.ts
- parity: PASS, exit 0
- release-tools: SKIPPED, skip: no changed path is an input of release-tools: scripts/personal/linux, scripts/personal/node, scripts/personal/migration-check.cjs, scripts/personal/sqlite-, scripts/personal/copy-externals.mjs, scripts/personal/idle-classification-, scripts/personal/dsh-runtime, scripts/personal/release-runner

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 381 s wall, 1092 s if serial; budget 7 of 12 cores, server lanes 4; min MemAvailable 11303 MB, swap growth 81 MB, peak load 20.6
  preflight            guards   start    0 s     16 s   1 job  PASS  |##
  server-tests         selected start   16 s    316 s   6 jobs PASS  |  ##################################################
  server-tsc           whole    start    0 s    279 s   1 job  PASS  |############################################
  web-tests            skip     start    0 s      0 s   0 jobs SKIP  |
  web-tsc              skip     start    0 s      0 s   0 jobs SKIP  |
  e2e                  selected start   16 s    366 s   1 job  PASS  |  ##########################################################
  personal-client      skip     start    0 s      0 s   0 jobs SKIP  |
  hbots-mobile         whole    start   16 s    101 s   1 job  PASS  |  ################
  hbots-mobile-kotlin  skip     start    0 s      0 s   0 jobs SKIP  |
  parity               whole    start    0 s     16 s   1 job  PASS  |##
  release-tools        skip     start    0 s      0 s   0 jobs SKIP  |
  arm64 build (bg)     android  start  116 s    234 s   1 job  PASS  |                  #####################################
```

<!-- gate-timing:end -->
