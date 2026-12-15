# 1.68.2: candidate of feat/upstream-sync-daily (no new upstream)

Branch `feat/upstream-sync-daily` from `4b7d1994f22` (personal-bots/main). Built by the daily upstream sync (`scripts/personal/linux/hbots-upstream-sync/sync.mjs`, run 20261215T114633Z), which never restarts or arms hbots.

- Release `85c5c8ad3ce7`, rollback `71804fdaaa38` (live).

- Schema migration 215 -> 215: rehearsed on the 2.24 GB snapshot in 0.6 s (WAL peak 0 MB), integrity ok, row counts unchanged; the live release opens the migrated copy (exit 0).
- Track: full (new APK).

## What changes for Harout

(no triage summary)

## Held and risks

- No phone-compat drift.

## Verification

- Gates on `85c5c8ad3ce7`: PASS (1222 s, budget 5 cores; `/home/harout/Claude/AI/dev-team/qa/hbots-sync-1.68.2/gates-85c5c8ad3ce7.log`).
- Migration rehearsal: `/home/harout/.personal-bots/upstream-sync-linux/runs/20261215T114633Z/rehearsal.log`.
- Sync run: `/home/harout/.personal-bots/upstream-sync-linux/runs/20261215T114633Z`.

## Ship (needs Harout's OK)

Ship folder `/home/harout/Claude/AI/dev-team/qa/hbots-sync-1.68.2/ship`: `prep-runner.sh` has run (prepare, guards, dry run); `arm.sh` arms the release waiter and `finish-launch.sh` starts the finisher. Nothing is armed.
