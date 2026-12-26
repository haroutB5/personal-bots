# hbots ship

One command for a release: from its branch to the live record. It replaces the per-release `ship/` scripts
(`params.sh`, `prep-runner.sh`, `arm.sh`, `finish-args.sh`, `finish-launch.sh`).

```bash
cd <release worktree>                       # version bumped, everything committed, .env copied
node scripts/personal/node/hbots.mjs ship --notes "What changes for the reader."
# ... prints READY with the version, the shas, the way back and the next command
node scripts/personal/node/hbots.mjs ship ok --by Harout --release <sha> --words "<their words>" --where "<chat>"
node scripts/personal/node/hbots.mjs ship status --version <x.y.z>
```

After a failure, fix the cause and run `ship` again. The build, the gates, the rehearsal and the extra checks
are kept while the commit and the live release stay the same. Everything else is cheap and runs every time.

## Steps

| Step | What it proves |
| --- | --- |
| preflight | Own clean worktree on top of trunk, newer version, no armed release, the live release is complete (it is the way back), disk and `/tmp` space, git objects are whole |
| drift | The installed release tools are what trunk says (`release-drift.mjs`) |
| packages | The files of the system packages hbots runs on match their checksums |
| stage | `build.sh`; the web client is reused when nothing it is built from changed |
| gates | `gate-evidence.mjs`; the phone app is built beside it when the release changes it |
| rehearsal | Migrations forward on a copy of the live database, and the live release opens the result |
| check-NAME | Your own `--check NAME=COMMAND`, for example the emulator flows. It gets `SHIP_VERSION`, `SHIP_RELEASE` and `SHIP_DIR` |
| notes | Commits `HANDOFF-<version>.md` with the gate evidence. That commit is what trunk moves to |
| reread | The staged files, read from the disk and not from memory, are the ones that were built |
| prepare, guards-only, dry-run | The release runner's own seal, guards and dry run |
| finisher | The finisher's own check |

## The OK

`ship ok` writes down who, the words, where and when, and binds them to the version, both shas, the way back,
the notes and the app. If any of these changes, or a run was started and failed, it needs a new OK. Without one
nothing is armed. The command records what it is told: it cannot prove who typed it.

Then the runner waits until hbots is idle, activates, checks, and goes back to the named version by itself if
something fails. The finisher publishes the app, moves and pushes trunk, removes the worktree and writes
`LIVE-RECORD.md`. Both run outside hbots, so the bot that armed them may stop. `--follow` waits for the record;
from a bot's own turn it is refused, because that turn would keep hbots busy.

If arming was refused, fix the cause and run `ship go`. If it says the release IS ARMED but the finisher did
not start, `ship go` starts only the finisher.

## Files

Everything of a release is in `dev-team/qa/hbots-ship-<version>/`: the app, and in `ship/` the state, one log
per step and `LIVE-RECORD.md`.

Tests: `node --test scripts/personal/linux/hbots-release/tests/ship.test.mjs`. They replace places and
commands with `HBOTS_SHIP_TEST=1` and `HBOTS_SHIP_CONFIG=<json>` (`lib/config.mjs`).
