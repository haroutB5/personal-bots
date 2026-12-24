# 1.68.15: safer file packing for No project moves, on top of 1.68.14

Branch `fix/tar-8` from `95ab468637a` (personal-bots/main). Built by Opuser for Opusito. Harout approved the ship on 24 Dec 2026 ("Ship it now as 1.68.15").

- Release `7c259db5cb98`, rollback `179f66cdf9bd` (live 1.68.14).
- Schema migration 257 -> 257: no database change, so the runner takes no backup.
- Track: full (new APK), because the lockfile changed.

## What changes for Harout

- When a No project chat moves to another computer, the server packs its folder into one file and unpacks it on the other side. The tool that does this, tar, moves from 7.5.24 to 8.1.12, which closes the known security issues in it on the server.
- Moves work in both directions with a computer still on 1.68.14.
- Nothing looks or works differently. The phone app only gets the new version number.

## What differs from live 1.68.14

- `0786ce04cbb`: the tar update in `apps/server` (`package.json`, `HandoffScratch.ts`, new `HandoffScratch.test.ts`) and `pnpm-lock.yaml`.
- `7c259db5cb9`: version files only.
- `95ab468637a`: the daily sync job's old-phone check finds the live app's build and never reports a skipped check as OK. It is a script for building releases, not part of the server.
- `ad106a9e3f8`, `fd41e51121b`: the 1.68.14 release notes.

## How the new code stays safe

Unpacking is a promise in tar 8, so `HandoffScratch.ts` changed to match. Every earlier check is kept: plain files and folders only, no links, no path outside the folder, no setuid files, no compressed archives, at most 50 MiB and 10,000 entries, and no file already there is overwritten.

## Security audit

The total for the whole repo stays at 35 (24 high, 9 moderate, 2 low). The tar advisories are still counted there, because the desktop app and the docs site use tar 7.5.24 in their build tools, which need the older interface. None of them reaches tar through the server any more.

## Checks

- **Gates:** all 10 pass on `7c259db5cb98` in 1045 s, run whole. Server tests 9124 passed (24 skipped), web 3066, phone app 2422, personal client 1198, release tools 630 (4 marked todo), plus e2e, parity, Kotlin and both typechecks.
- **Hand-over tests:** no gate runs `HandoffScratch.test.ts`, so the four files in `src/peer/handoff` were run on their own: 75 of 75 pass.
- **Staged server bundle:** a copy of the staged `dist`, with one export line added, packed and unpacked a No project folder. Archives swapped both ways with the live 1.68.14 bundle. It refused a parent path, a symlink, a hard link, gzip and a cut-off archive.
- **Emulator:** all 19 flows pass on the x86_64 test build of 1.68.15, paired with the staged server.
- **Signed phone APK (arm64):** versionName 1.68.15, versionCode 1068015, 55,349,101 bytes, sha256 `403fdc5215b01a13a6ce23e8acd7279c98924fd51b5deda93b3a4f77ccc88ba0`, same signing certificate as 1.68.14.

## Not proven

- The signed arm64 APK was not seen running. It cannot start on this laptop's x86 emulator (`libreactnative.so` not found); the released 1.68.14 APK stops there with the same error. The x86_64 build of the same commit stands in for it.
- No chat was moved between two running servers. The bundle check and the tests cover the packing and unpacking only.
- A phone still on 1.68.14 was not tested against this server. No phone, web or contract code changed.

## Gate evidence

<!-- gate-evidence:begin sha=7c259db5cb984304f83ec32ae4494991d43217db release=7c259db5cb98 json-sha256=0b82601cb30c961749658cf1cfd76bd4bb3ecc32a5526cd6a7cd34d04063526a result=PASS -->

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
- not run by any gate: apps/server/src/peer/handoff/HandoffScratch.test.ts
- not run by any gate: scripts/personal/linux/hbots-upstream-sync/tests/phoneApk.test.mjs

<!-- gate-evidence:end -->

<!-- gate-timing:begin -->

```
gate timing: 1044 s wall, 2879 s if serial; budget 7 of 12 cores, server lanes 4; min MemAvailable 6675 MB, swap growth 1681 MB, peak load 35
  preflight            guards   start    0 s     24 s   1 job  PASS  |#
  server-tests         whole    start   24 s   1020 s   4 jobs PASS  | ###########################################################
  server-tsc           whole    start    0 s     21 s   1 job  PASS  |#
  web-tests            whole    start  744 s    202 s   1 job  PASS  |                                           ############
  web-tsc              whole    start   22 s     92 s   1 job  PASS  | #####
  e2e                  whole    start   24 s    321 s   1 job  PASS  | ##################
  personal-client      whole    start  507 s     55 s   1 job  PASS  |                             ###
  hbots-mobile         whole    start  642 s    102 s   1 job  PASS  |                                     ######
  hbots-mobile-kotlin  whole    start  345 s    157 s   1 job  PASS  |                    #########
  parity               whole    start  507 s     32 s   1 job  PASS  |                             ##
  release-tools        whole    start    0 s    852 s   1 job  PASS  |#################################################
  arm64 build (bg)     android  start  744 s    285 s   1 job  PASS  |                                           ################
```

<!-- gate-timing:end -->
