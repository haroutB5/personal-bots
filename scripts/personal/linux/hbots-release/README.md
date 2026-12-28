# hbots release runner (Linux)

Linux port of `run/hbots-release.ps1` and `run/hbots-release-launch.ps1`. One tested tool, one command line, every release.
Installed to `~/.personal-bots/run/hbots-release-linux/` (the folder `run/hbots-release` already exists, so the name differs).
Needs the pinned Node 24: `/home/harout/.local/share/mise/installs/node/24.22.3/bin/node`.

## Install, drift check and undo

The release tools run from three folders: the runner (`run/hbots-release-linux`), `dev-team/tools` and the launcher folder `hbots-runtime` that `hbots.service` starts from. Git is the source for all three.

```
$N scripts/personal/linux/release-drift.mjs              # read only: every difference, and which side moved
$N scripts/personal/linux/release-install.mjs            # shows the diff, changes nothing
$N scripts/personal/linux/release-install.mjs --apply    # backup, install, read back, new PINS.json
$N scripts/personal/linux/release-install.mjs --undo     # puts the newest install back, byte for byte
```

`old` means the installed file is an earlier commit. `local` means it holds changes git never had; the installer refuses those until they are committed (or named with `--replace-local`). It also refuses uncommitted sources, files that do not parse, and any time a release is armed. `--only runner|tools|launcher` limits it to one place. Backups are in `~/.personal-bots/run/release-install-backups/`. Nothing is restarted: a launcher change counts from the next server start.

## Commands

Shorthand: `N=/home/harout/.local/share/mise/installs/node/24.22.3/bin/node`, `D=~/.personal-bots/run/hbots-release-linux`,
`A=(--release <12 sha> --rollback <12 sha> --main-sha <40 sha> --version X.Y.Z --notify-thread <uuid> --migration-before N --migration-after N --summary '...')`.

```
$N $D/hbots-release.mjs --prepare "${A[@]}"           # once per release: tools copy (git archive), seal, every guard
$N $D/hbots-release-launch.mjs --guards-only "${A[@]}"   # guards only, detached, prints DONE or REFUSED
$N $D/hbots-release-launch.mjs --dry-run "${A[@]}"       # guards + idle look + timed plan; add --verify-live when the release is live
$N $D/hbots-release-launch.mjs "${A[@]}"                 # ARM the waiter (only when the CTO steers SHIP)
```

Add `--force-backup` for a big release without a migration change. A changed migration level always backs up. `--backup-keep N` (default 3).
`--compact-db` VACUUMs the live state database inside the stopped backup window. It forces a backup even when the migration level is unchanged.
`--migrations-already-applied` is for re-arming a release after an earlier activation of it migrated the live database and then rolled back for another reason (1.68.0, 15 Dec 2026). The guards still check `--migration-before` and `--migration-after` against git. After the restart, a startup log that runs no migration passes only when it has no migration step, no diverging migration history and no migration or SQL errors, and the result records `migrationEvidence: "already-applied"`. A log that migrates to any level other than `--migration-after` still fails. The backup copy is checked at `--migration-after`. The flag needs a migration change and is never the default.
`--legacy-no-evidence` lets `--guards-only` and `--dry-run` accept a release that has no gate evidence (1.66.95); a real run never does.
The runner prints its own help with `--help`. Logs: `~/.personal-bots/logs/restart-<ver>[-mode].log`; result: `~/.personal-bots/run/restart-<ver>[-mode]-result.json`.

Gate scope: `gateScope.mjs` holds one registry row per check, so every check is skipped, run whole, or run with selected args, and the plan comes from the live-to-release diff. Server tests use the static import graph (`serverTestSelect.mjs`): a test runs when its imports reach a changed file, when it names the changed file's `parent/basename`, or when it sits under a changed fixtures folder; five always-run tests ride the gate command. Kotlin runs the changed module plus its dependents, and all modules when `plugins/` or `app.config.ts` change. e2e always runs the seven core journeys and adds the five resilience journeys for `apps/web/`, `packages/client-runtime/`, `packages/personal-client/` or `scripts/personal/e2e/` changes. Release tools run the changed subtree's `node --test` files and every release-tool test whose source names the changed file or the folder above it. `TOOLCHAIN` (lockfile, root configs, patches, `scripts/lib/`) runs every check whole. A path no row reads is listed in `NO_CHECK`; one that matches nothing stops the plan and names where its row belongs, instead of running everything. Every gate entry records `mode`, `reason` and, for `selected`, `args` and `selector`; the seal and `check-gate-evidence` recompute the plan from the live-to-release diff at the release commit and refuse a mode, arg list or base that differs. Builders run `node scripts/personal/linux/hbots-release/lib/gateScope.mjs --base origin/personal-bots/main --head HEAD --commands` to print the commands for their branch (e2e lines are left out because e2e needs a staged release). The command plans from the merge base, so a branch that trunk has moved past is judged by its own changes, and it reads the gate commands from `scripts/personal/node/gates-linux.scoped.json` at the merge base, never from the branch, so a change cannot edit the command that judges it. A gate the change edited, added or removed is printed (`gate command changed in this change: <gate>; the base command runs`), a branch that deletes the whole gates file prints `gates file deleted in this change` and the base commands still run, and the command refuses to print commands when the base has no gates file (a branch cut before the file existed: merge trunk into it, then plan again). `--gates-json FILE` still names a file by hand. The seal also refuses evidence that omits a planned gate, ran other e2e journeys than planned, or records other args for a whole gate. Test-line budget (`testBudget.mjs`): a change adds at most 400 net test lines on fork paths (`apps/hbots-mobile`, `apps/server/src/personal`, `packages/personal-client`, `scripts/personal`), deleted lines earn nothing: a file that loses lines is credited zero, the lines it loses are reported (`deletes N test lines`) and need an allowance row that names at least that many lines, and a rename counts as lines gained plus lines deleted. The same command prints it, and the seal runs it for every merge on the release's first-parent line. The guard reports only until `scripts/personal/qa/test-budget-allowances.json` says `"enforce": true` at the change's base (default off, read from the base so a change cannot switch it for itself): an over-limit change then prints its report plus a report-mode line, the command exits 0 and the seal records no problem. With `enforce` on, the command exits 2 and the seal refuses the release. A crash of the guard prints a `WARNING` and never blocks in report mode, and fails closed with `enforce` on. A change whose test lines sit in one file is never blocked. Known gaps, each a `todo` test in `tests/test-budget.test.mjs`: a rewrite inside one file that deletes N test lines and adds N nets zero and reads ok, because the guard counts each file's net; one allowance row of N lines excuses N added lines and N deleted lines at once; a release can count an earlier release's deletion again when a branch merges trunk back in (seen at 1.67.30). Over the limit, the lead adds a row to `scripts/personal/qa/test-budget-allowances.json` on the change's own branch (`change`, `lines`, `reason`, `strongest` test, `by`, `date`); only a row that the change adds counts, and it excuses up to its `lines`. The limit is the file's `limit` at the change's base (default 400).
Verification stamp (`verifyStamp.mjs`): each commit message carries a line that starts with `Verified: <how>` (free text, for example `Verified: e2e rig daily-use 3/3`) or `Verified: none (<reason>)`. The line may sit anywhere in the body, above the `Co-Authored-By:` paragraph the team ends every message with, because the reader looks at body lines and not at git trailers. The planner command and the seal print `verify stamp: N of M commits unstamped` and the shas, where M counts the commits that need a stamp. Merge commits (more than one parent) and release commits need none: a `chore(release):` or `docs(release):` subject whose changed files are only `scripts/personal/app-version.txt`, `docs/releases/*.md` and `apps/hbots-mobile/package.json` with nothing changed but its `version` field. A `chore(release):` commit that touches `PINS.json`, any other field of `package.json` or any code is stamped like any other. `scripts/personal/qa/verify-stamp.json` holds `{ "mode": "off" | "observe" | "enforce" }`, read at the change's base so a change cannot switch it for itself. A missing file is observe. A malformed file is observe with a warning. Observe never blocks. Enforce exits 2 from the planner command and refuses the seal.

## What a real run does

`hbots ship` (`../hbots-ship/README.md`) runs all of this for a release. The commands here are what it calls.

1. Guards: pinned helpers, unit and smoke CLI, seal of dist/node_modules/tools copy/gate evidence, concurrency rule 5, release notes check, gate evidence check, migration levels from git, backup plan (reflink + disk), active release, no other waiter.
2. Idle gate. The server reports by itself in `<state dir>/server-activity.json` whether a bot turn runs or waits to run (every change, and every 10 s). When that report is fresh, comes from the running server and says idle since 15 s, 2 quiet looks 5 s apart are enough. A report that is missing, older than 25 s, from another process or contradicted by what the runner sees falls back to the outside look alone: 4 quiet looks 15 s apart. A report that says busy always waits, also when the outside looks quiet; `--ignore-server-report` is the way out if it is wrong. The outside look reads the process tree, the unit's cgroup (`cgroup.procs`, `cpu.stat`), the newest `events.*.log` and the heavy-job lock. Never reads the database. Waits up to 48 h. A busy report also names who holds it (`busyWith`: bot, chat, turn or background task, since when); the waiting notice prints that. It is text only: a report without names, as older servers write it, is judged the same.
3. Takes the heavy-job gate (`omarchy-heavy.lock`) EXCLUSIVE, so no build starts until verified and both heavy-job slots wait it out, re-verifies the seal, takes a last 3 s idle look.
4. Sets `current.txt`, writes the update-restart marker (keeps the Cloudflare tunnel), then either `systemctl --user restart hbots.service` or (big release) stop, reflink copy of the data files, start. With `--compact-db`, the stopped window also verifies the backup copy and VACUUMs the live database.
5. Smoke with a 120 s stability window; checks A (version, listener, cgroup, sw.js, push 401, key files) run inside it; checks B (log scans, migration evidence from the startup log) after it.
6. Any failure: binary rollback (`current.txt` back, restart, smoke on the old release), result `rolled_back` or `rollback_failed`.
   Any restart of the new release that the runner did not ask for counts as a failure, also when systemd has already brought it back (`80-fast-recovery.conf` restarts it after 5 s). The rollback itself tolerates one.
7. The fresh backup copy is checkpointed and integrity-checked afterwards at `nice 10 ionice -c3`, then old backups are pruned to `--backup-keep`.
8. App sheet live line, result JSON, notice to the CTO thread (always, in a finally block).

The launcher starts the runner with `systemd-run --user --unit=hbots-release-<mode>-<ver> --collect`, so it lives outside `hbots.service`'s cgroup and survives the restart. It prints `ARMED`, `DONE` or `REFUSED`.

## Database compaction (`--compact-db`)

`--compact-db` returns free pages inside the live state database to the filesystem. The 1.67.0 history cleanup left about 7 GB of free pages in `statev2.sqlite`, and only a full VACUUM with the server stopped returns them.

The step runs only inside the stopped backup window, after the pre-restart backup copy exists and its integrity check passed. It compacts the database the new release opens: `statev2.sqlite` when present, otherwise `state.sqlite`. The last database present is the live one, the same rule the backup uses. A root that still has the pre-1.67 `state.sqlite` keeps that file untouched as the rollback database.

Order inside the step:

1. `PRAGMA wal_checkpoint(TRUNCATE)`.
2. `PRAGMA auto_vacuum = INCREMENTAL`, then `VACUUM`. Incremental matches the server's own `DatabaseMaintenance.compact`, and `DatabaseStorage` reclaims free pages later only when `auto_vacuum` is 2.
3. Rebuild the `orchestration_v2_message_search` FTS index, because VACUUM can renumber message rowids and that index is keyed by rowid. The SQL mirrors `apps/server/src/orchestration-v2/messageSearchIndex.ts`.
4. `PRAGMA quick_check`. The pre-VACUUM backup already passed a full `integrity_check`. A second full check on the 5 GB result would add several minutes to the stopped window, and quick_check still fails the step on a broken b-tree.

`SQLITE_TMPDIR` and `TMPDIR` point at a per-run folder under `~/.personal-bots/tmp`, on the same disk as the database. `/tmp` is a RAM disk and must not hold a multi-GB VACUUM temporary file.

Guards and limits:

- The flag forces the pre-restart backup even when `--migration-before` equals `--migration-after`.
- Before VACUUM, the step needs the database size plus 2 GB free on its filesystem. If there is less, it logs the reason, records `compact.skipped`, and starts the release without compacting.
- The VACUUM child has a hard limit of 15 minutes (`HBOTS_RELEASE_TEST_COMPACT_TIMEOUT_MS` in tests only). The runner kills a stuck child.
- On any failure (checkpoint, VACUUM, search rebuild, quick_check, timeout), the runner copies the verified backup of that database back, removes the failed run's `-wal`, `-shm` and `-journal`, checks the restored file's SHA-256 against the backup, and only then starts the server. A compact failure is not a release failure. If the restore itself fails, the runner leaves the service stopped and marks the run failed.

The result JSON records `compact.database`, `compact.exit`, `compact.beforeBytes`, `compact.afterBytes`, `compact.seconds`, `compact.autoVacuum`, `compact.freelistAfter`, `compact.check`, `compact.checkResult`, `compact.backupSha256`, `compact.timeoutMs`, and `timings["compact.database"]`. A skip adds `compact.skipped` and `compact.reason`. A failure adds `compact.error`, `compact.restored`, `compact.restoreVerified` and `compact.restoreSha256`. `timings["backup.stopped-window"]` includes the verify and the VACUUM.

Expect a longer stopped window than a plain backup: the full integrity check of the copy, then the VACUUM. Measure it on a copy before arming a release.

## Tests

```
bash /home/harout/Claude/AI/dev-team/tools/heavy-job.sh --label hbots-release-tests -- $N --test --test-concurrency=1 tests/release.test.mjs tests/compact.test.mjs
$N tests/bench.mjs      # production constants, about 3 minutes, prints arm-to-verified and runner CPU/RAM
```

The tests start a throwaway systemd user unit with a fake server under `~/.cache/hbots-release-fixture-*`; the real hbots service and data are never touched. Each fixture is built in a hidden staging dir the reaper ignores, writes `fixture.json` (owner PID and its `/proc` start time, unit name, dir) there, and is then renamed into place, so a concurrent reaper never sees a fixture without its record. Every `makeEnv` first reaps orphaned fixtures: a fixture is live only while that owner still carries that start time, and anything else (dead PID, reused PID, missing or unreadable record) is stopped, its unit file and dir removed. Unit names carry a short hash of the fixture cache dir, so two caches that share the runtime unit dir never treat each other's units as strays. Cleanup is registered on the test context (`t.after`) and in `node:test` after/exit/SIGINT/SIGTERM handlers, so a passing, failing or failed-prepare test cleans up and the next run cleans up after a SIGKILL. Unit files live in `$XDG_RUNTIME_DIR/systemd/user` (cleared by a reboot) and carry `RuntimeMaxSec=900`. A plain suite run uses the real `~/.cache` and reaps leftovers from earlier crashed runs; set `HBOTS_RELEASE_FIXTURE_CACHE` and `HBOTS_RELEASE_FIXTURE_CONFIG_DIR` to a scratch root to leave them alone. Inspect what the reaper would remove, without removing anything: `node tests/env.mjs --dry-run`. Reap them for real with `node tests/env.mjs` (no flag).

While waiting, the result JSON includes `blockers` with process IDs, command prefixes, ages and reasons. Orphan tools whose immediate parent is init or the user systemd are reported separately after 30 minutes of process age. They block for 10 minutes after first observation, then are ignored without being killed. Active provider event logs, other tools, CPU and the heavy lock still block. The same per-process timer is used for the final idle check. Idle helpers never block (`isHelper` in `lib/idle.mjs`, anchored on their exact command lines since 1.67.50): the Bots page's server-stats ssh stream (`ssh -T -o BatchMode=yes ... <host> exec timeout 170 sh -s`), the adb server (`adb -L tcp:<port> fork-server server`), the agent-device daemon and expo-device-hub from `tools/<name>/<ver>/node_modules/...`. A running emulator (`qemu-system-*`, `netsimd`) still blocks. Only processes inside `hbots.service`'s cgroup count: a browser systemd moved into its own `app-org.chromium.Chromium-*.scope` is not hbots work and cannot hold a release.

Desktop waiting alerts fire once at 20 and once at 60 minutes, as a critical notification that names one blocker, and the same moment writes a `waiting` notice into the app's release-notice inbox so the requesting chat gets it too (the runner writes it, so it does not depend on which server is live during the wait). Both are recorded in the result (`waitingAlerts`). The server skips a result whose `waitingAlert.noticeFile` is set, so the notice posts once.

The accompanying `hbots-desk-status` shows a yellow waiting-on line and every running heavy job. The `bot-bin/opencode` wrapper uses `--standalone` for `models`, `auth list` and version queries. Install the wrapper to `~/.personal-bots/run/hbots-bot-bin/opencode` and prepare the `systemd/10-opencode-path.conf` drop-in for the next hbots restart; it does not affect the already-running server. Install the runner and its helpers together with `bash scripts/personal/linux/hbots-release/install.sh`.

## Bootstrap rule: files the installed tool reads

Two gate definition files sit in `scripts/personal/node/`. `gates-linux.json` is read by the INSTALLED `gate-evidence.mjs` (`--gates-json`) while it gates the release that replaces it. It knows no placeholder and runs each command as plain text, so this file holds only whole-gate commands (no `{args}`) until every machine has the new tool. `gates-linux.scoped.json` holds the templated definitions (`{args}`, the `release-tools` gate) that the planner and the new tool read; the caller of the new tool passes it as `--gates-json`. **Rule: a change to a file that the installed tool reads must stay readable by the installed tool for one release.** 1.67.28 failed four gates because this branch put `{args}` into `gates-linux.json`; the regression test in `dev-team-tools/tools.test.mjs` fails if a placeholder returns. When the new tool is installed, the next release may fold the two files into one.
