# 1.67.84: tighten LaptopWatch cadence to 15 min on cellular screen-off

Branch `feat/hbots-16784-5g-watch` from `personal-bots/main` (`d8fd4ae28f`, 1.67.83, release `52ee6c865df8`).

| Commit       | What                                                                                      |
| ------------ | ----------------------------------------------------------------------------------------- |
| `f98b5c7624` | `perf(android)`: stretch `LaptopWatch` cadence to 15 min on cellular screen-off (1.67.84) |

- Built in worktree `_wt/hbots-5g-watch`.
- Release `f98b5c762430`, rollback `52ee6c865df8`.
- **No schema migration** (165 → 165).
- Phone release: every change is in the APK (`hbots-notify` Kotlin module) plus version bump. The server is unchanged apart from the version.

Built by BabyNeon, reviewed and shipped by Neon.

## Why

After 1.67.83 closes the laptop WebSocket 60 s after hbots leaves the screen, socket-frame proofs stop while the phone is locked. On 5G/cellular, `LaptopWatch`'s 5-minute `setAndAllowWhileIdle` wakeup alarm still woke the cellular radio and incurred 5G RRC tail energy throughout screen-off hours.

## What changed

- `LaptopWatchModel.kt`: added `CELLULAR_IDLE_CHECK_EVERY_MS = 15 * 60_000L`, `steadyCheckIntervalMs(meteredOrCellular, screenInteractive)`, and optional `checkEveryMs` on `reduce(...)` and `checkAfterProof(...)`.
  - Steady-state checks (`REACHABLE`, clean/alerted `UNKNOWN`, post-alert) space out to **15 min** when on metered/cellular networks with the screen off.
  - Wi-Fi and screen-on checks remain at **5 min**.
  - On `UNREACHABLE`, failure follow-ups still drop immediately to **2 min** (`FOLLOW_UP_MS`), and mid-streak `UNKNOWN` stays capped at 5 min, preserving the 10-minute laptop-offline alert.
- `LaptopWatch.kt`: added `isMeteredOrCellular(context)` and `isScreenInteractive(context)` helpers, passed `steadyCheckEveryMs(context)` into `reduce`, `checkAfterProof`, and error recovery, and raised `OVERDUE_MS` from 20 min to 35 min.
- `LaptopWatchModelTest.kt`: added unit tests for `steadyCheckIntervalMs`, 15-min cellular-idle steady/failure/recovery/post-alert flows, and `checkAfterProof`.

## Verification

- Sealed gates (`gate-evidence.json` on `f98b5c762430`): `hbots-mobile` PASS (2,324 tests, lint, tsc), `hbots-mobile-kotlin` PASS (178 tests incl. 19/19 `LaptopWatchModelTest`), `parity` PASS.
- Signed arm64 release APK (`versionCode 1067084`): `dev-team/qa/hbots-16784/hbots-1.67.84-arm64-release.apk`, `50356867` bytes, SHA-256 `143f02e36b73b4b1e5fc1e0d69b350dcb8eaeb53fa5c5b09baa1821e0008bae5`, signer matches `release-cert.sha256` (`bf2aaabe597d0d35538d995c784d31c029cb1adfcf38d3f958593429273af76f`).
