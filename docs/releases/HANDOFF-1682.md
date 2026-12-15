# 1.68.2: candidate of feat/upstream-sync-daily (no new upstream)

Branch `feat/upstream-sync-daily` from `4b7d1994f22` (personal-bots/main). Built by the daily upstream sync (`scripts/personal/linux/hbots-upstream-sync/sync.mjs`, run 20261215T121203Z), which never restarts or arms hbots.

- Release `2dbe8d7074a8`, rollback `71804fdaaa38` (live).

- Schema migration 215 -> 215: rehearsed on the 2.19 GB snapshot in 0.5 s (WAL peak 0 MB), integrity ok, row counts unchanged; the live release opens the migrated copy (exit 0).
- Track: full (new APK).

## What changes for Harout

(no triage summary)

## Held and risks

- No phone-compat drift.

## Verification

- Gates on `2dbe8d7074a8`: PASS (1058 s, budget 5 cores; `/home/harout/Claude/AI/dev-team/qa/hbots-sync-1.68.2/gates-2dbe8d7074a8.log`).
- Migration rehearsal: `/home/harout/.personal-bots/upstream-sync-linux/runs/20261215T121203Z/rehearsal.log`.
- Sync run: `/home/harout/.personal-bots/upstream-sync-linux/runs/20261215T121203Z`.

## Ship (needs Harout's OK)

Ship folder `/home/harout/Claude/AI/dev-team/qa/hbots-sync-1.68.2/ship`: `prep-runner.sh` has run (prepare, guards, dry run); `arm.sh` arms the release waiter and `finish-launch.sh` starts the finisher. Nothing is armed.
