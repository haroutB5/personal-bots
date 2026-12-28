# Linux dev-team commands

These files run from `/home/harout/Claude/AI/dev-team/tools/`. Git is the source: change them here,
never there. `scripts/personal/linux/release-install.mjs` installs them together with the release
runner and the launcher folder, and `release-drift.mjs` lists every difference. See
`scripts/personal/linux/hbots-release/README.md`.
These tools do not restart the live server. The collector writes staged evidence
and release notes; DevOps must check it before activating a release.

```
bash tools/heavy-job.sh --label 'Backend server types' --work-dir /path/to/repo -- node node_modules/typescript/bin/tsc --noEmit
bash tools/build.sh /path/to/repo
node tools/gate-evidence.mjs --version 1.2.3 --release 0123456789ab --repo-root /path/to/repo --gates-json /path/to/linux-gates.json
node tools/check-gate-evidence.mjs --version 1.2.3 --release 0123456789ab --repo-root /path/to/repo --commit FULL_NOTES_COMMIT
```

Pass `scripts/personal/node/gates-linux.scoped.json` as `--gates-json` to the new tool (it carries the `{args}` templates and the `release-tools` gate). The installed (old) tool must be given `scripts/personal/node/gates-linux.json`: it knows no placeholder. A change to a file that the installed tool reads must stay readable by the installed tool for one release. A `--gates-json` file inside the repo is read from the live release with `git show <live>:<path>`, never from the tree under test. A gate the change edited, added or removed is printed, written to the release notes and recorded as `gateScope.gateChanges`; the base command still runs. A file outside the repo is read as given.

`build.sh` calls the chosen repo's `node scripts/personal/node/hbots.mjs build
--copy-externals` under the lock. It never activates. `heavy-job.sh` accepts an
argument vector after `--`; use `bash -o pipefail -c '...'` for shell syntax.
`--wait-seconds` defaults to 10800; timeout exits 75. A job from a bot's turn also
exits 75, at once, while an hbots release is armed. The chat is then noted in
`run/release-waiters/` and the server wakes it when the release is over, however it
ended, so a bot never waits for a release itself. All checkouts share the
gate `/home/harout/.personal-bots/run/omarchy-heavy.lock` on this single-user
laptop. A normal job takes that gate SHARED plus one of four EXCLUSIVE slot files
(`omarchy-heavy-1.lock` to `-4.lock`; at most three hold an Android job), so
four jobs run at once and the hbots server's cap probe sees the gate held either way; the release runner takes the
gate EXCLUSIVE, so it waits for all of them. A fifth job waits for a slot without
holding the gate, so it never starves a release. Each slot file carries its own
holder line (pid, start, label, cwd, slot). Do not unlink the files: a job
inherits the locked descriptors, preventing overlap even if its wrapper exits.
The file's text identifies the last holder; it is current only while locked.
`HEAVY_JOB_BASE` moves the whole set (tests only). The wrapper sets absolute
nice 10 and ionice idle. Nested calls retaining fds 8 and 9 reuse both locks.
Do not detach a job inside the wrapper. The job runs in its own user scope
(`heavy-job-PID.scope`, CPUWeight 20) with a soft `MemoryHigh` of 5G, a hard
`MemoryMax` of 6G and a hard `MemorySwapMax` of 4G. Past MemoryHigh the kernel
reclaims from the job and slows it; past the hard caps it kills the job inside
the scope, so a runaway build or emulator cannot push the box to 90% swap. Two
jobs at both limits leave room for the hbots server. Each cap takes a size such
as 8G, or `off`: `HEAVY_JOB_MEMORY_HIGH`, `HEAVY_JOB_MEMORY_MAX`,
`HEAVY_JOB_SWAP_MAX`. Raise the hard caps for a known-big job such as an
emulator. `HEAVY_JOB_MEMORY_HIGH=off` runs unscoped, and without
`systemd-run --user` the wrapper warns and runs unscoped.

`bash tools/emulator-free.sh [--wait SECONDS]` says whether an Android emulator is
running (exit 0 free, 1 busy with its PIDs, 3 at the wait's deadline). It matches the
program of each process, never a shell whose arguments name an emulator, so use it
instead of `pgrep`. To run an emulator, queue on `heavy-job.sh --lane android` instead.
`tests/throwaway-stop.test.mjs` (run from `tools.test.mjs`) checks that
`throwaway-server.mjs stop` ends the server's whole process group, also after its
leader crashed.

Gate definitions use the PowerShell shape, with POSIX shell commands:
`[{"id":"server-tests","kind":"vitest","cwd":"apps/server","commands":["vp test run src/personal src/mcp"]}, ...]`.
Required ids/kinds: server-tests/vitest, server-tsc/tsc, web-tests/vitest,
web-tsc/tsc, e2e/e2e. Add lint and Linux ops tests as appropriate. Typechecks use
`../../node_modules/.bin/tsc --noEmit`; web tests use
`vp test run --project unit src/features/personal src/authBootstrap.test.ts`.
The E2E command must launch the staged artifact in a throwaway root and print
one JSON line with `journeys: [{id, ok, ms}, ...]` and `failed: 0`.
At least five distinct passing journeys are required. Vitest counts are parsed
from its `Tests ... passed ... failed` summary. Logs stay beside the staged release.
Never include secret values in command strings or command output.

The existing `e2e-smoke.ps1` and `e2e/run.mjs` server-control path still require
PowerShell. This collector deliberately has no default that skips that work:
it requires explicit Linux definitions, and refuses incomplete proof. Wiring a
Linux phone harness and the checker into the idle waiter remains release work.
`--gates a,b --merge` reruns selected gates only when the previous evidence
matches the clean commit and artifact. `--releases-dir DIR` and `--skip-notes`
support isolated tests. Missing arguments fail immediately, never prompt.

Run `node --test tools.test.mjs` for synthetic Git release, tamper, lock and
staging-wrapper checks. These tests never touch the live database or server.

## What a gate run does

1. **Pre-gate** (`pre-gate.mjs`, about 40 s): parity, the planner's own tests, the
   always-run server guards, the changed tests that fit in 20 s, and the machine itself
   (temp folder, room, Brave, Android SDK). Every failure is listed at once, and with any
   failure no gate starts. By hand:
   `heavy-job.sh --label pre-gate -- node pre-gate.mjs --repo-root DIR [--base SHA]`.
   `GATE_SKIP_PREFLIGHT=1` leaves it out.
2. **Reuse** (`hbots-release/lib/resultReuse.mjs`): a pass from an earlier commit still holds
   when the planner would skip that check for the change since then. Server tests are
   decided per file, every other gate per job. Another command, toolchain, installed
   packages, environment, kernel or gate tool, an unknown path, a dirty tree, a damaged
   record or one older than 7 days means it runs. The seal works every claim out again.
   - `shadow` (the default) looks up, runs everything and compares. `on` skips what holds, and
     still runs up to 8 of those files as a check. `off` neither reads nor writes.
   - Set it with `GATE_REUSE`, or with the word in `<store>/mode`. The store is
     `gate-results` beside the heavy-job locks, or `GATE_RESULTS_DIR`.
   - A failure where a pass was said to hold writes `<store>/DISABLED`. Reuse is then off
     until someone has found out why and removed that file.
   - `GATE_REUSE=shadow` on a full run is the nightly audit: nothing is skipped.
3. **The gates**, side by side. Each job counts its measured cores and memory:
   `GATE_CPU_BUDGET`, `GATE_MEM_BUDGET_MB` (14336) and `GATE_SERVER_LANES` (7) are the limits.
4. **One retry** (`gate-retry.mjs`): at most 3 failed test files run alone once more. A pass
   then reads FLAKY in the output, the notes, the evidence and `<store>/flakes.jsonl`, with
   both logs. A second failure is a failure. Guards, ledgers, migrations, auth, typechecks and a
   test the release itself changed get no second try.
5. **The kernel log** (`gate-canary.mjs`): a job that ran while the kernel reported bad memory
   or a bad disk is SUSPECT and runs again, pass or fail. A second time is a failure.

A second run for the same release moves the first run's logs to
`gate-evidence-logs/earlier-N`. `node --test gate-runner.test.mjs` proves each rule above; the release gate runs it through `tools.test.mjs`.

## Ported Windows tools

Install `ab.sh`, `ab.py`, `install-skill.sh`, `install-skill.py`, `ops-common.mjs`,
`throwaway-server.mjs`, `notify-release.mjs`, `check-release-notes.mjs`,
`restore-test.mjs`, `reset-browser-profile.mjs` and `pair.mjs` beside the runtime files.
None of them restarts or deploys the live app, and none opens the live database.

```
bash tools/ab.sh --check
bash tools/ab.sh --session frontend-ab12cd34 --steps steps.txt --out run.log
node tools/throwaway-server.mjs start|up|down|stop|pair|list --name n --release <sha12> --repo-root <repo> [--port n] [--no-pair] [--schedulers-off]
node tools/pair.mjs --release <sha12> --base-dir <throwaway-root> [--connect] [--ttl 15m]
node tools/notify-release.mjs --thread-id <id> --version <x.y.z> --release <sha12> --outcome <text> --base-dir <root>
node tools/check-release-notes.mjs --version <x.y.z> --repo-root <repo> --commit <sha>
node tools/restore-test.mjs --backup <dir> --release <sha12> --repo-root <repo>
node tools/reset-browser-profile.mjs --root dev|prod --owner-approved [--cancel] [--base-dir <test-root>]
bash tools/install-skill.sh [--check]
```

`ab.py` launches `/usr/bin/brave` headless from a clean config literal, one isolated
HOME per session under `~/.cache/hbots-agent-browser`, and exits 0 ok, 2 refused,
3 failed, 4 timeout, 5 internal. Schedulers stay on in a throwaway root so release
notices are consumed; pass `--schedulers-off` to stop that. `--connect` pairing needs
a real T3 Connect URL and cannot work on a throwaway.

Run `node --test linux-ports.test.mjs` for the fixture tests and
`node smoke-linux-ports.mjs <repo-root> <sha12>` for the real-Brave, real-server smoke.
The phone E2E harness still depends on release 1.66.96.

## CI worker (shadow only)

`ci-remote.mjs` runs the server gates (`server-tests`, `server-tsc`) of one commit on a second
machine, `omarchy-old`, and compares the result with the local gate. The local gate decides, always:
the remote result is never written to the evidence, and no mode exists in which it counts.

```
node tools/ci-remote.mjs status      # the switch, and what the worker says about itself
node tools/ci-remote.mjs enable      # shadow runs from the next collector run on
node tools/ci-remote.mjs disable     # off (so is a missing config file)
GATE_REMOTE=off node tools/gate-evidence.mjs ...   # off for one run
node tools/ci-remote.mjs run --commit SHA --repo-root /path/to/repo --out DIR [--against gate-evidence.json]
```

The switch is `/home/harout/.personal-bots/run/ci-remote.json`. A shadow run writes
`gate-remote.json` and the worker's logs beside the gate logs, and prints one line per gate that
starts with `worker (shadow)`. `run` exits 0 for a proven pass, 1 for a proven failure, 75 when the
run proves nothing: run the gate locally.

- `ci-remote.mjs`, laptop: sends the commit, starts the job, pulls the result, judges it. The worker
  never connects to the laptop. A result counts only when its signature (a key made for that job),
  commit, tree, tools, packages, escape checks, log hashes and per-file report all hold; the tests
  are counted again from the pulled logs. Anything late, missing, altered or odd is `unusable`.
- `ci-worker.mjs`, worker: started over ssh, one job at a time, as the user unit `hbots-ci.service`
  in `hbotsci.slice`.
- `ci-sandbox.mjs`, worker: the bubblewrap walls. A test run sees the system programs, the tools, the
  packages and the commit, all read-only, with changes kept in memory; it has no network, no home
  folder and no environment of ours. An install run reaches `registry.npmjs.org:443` only, through a
  proxy that refuses private addresses. Every job tries to break out before it starts and stops if
  one wall does not hold.
- `ci-common.mjs`: what both halves must work out the same way.

Limits: idle CPU weight and at most 14 of 20 threads, at most 9 GB of memory and never the last
1.2 GB of what was free at the start, 2 GB of swap, first in line for the kernel's memory killer,
25 minutes. The job ends itself when the machine drops under 700 MB of free memory. There is no hard
disk limit: the user's systemd has no io controller. Test runs write nothing to disk, installs do.

Everything on the worker is in `~/hbots-ci`: `bin` (these files, by hash), `repo`, `pnpm`, `browsers`,
`store`, `deps/<key>` (one folder of packages per lockfile) and `jobs` (logs). Nothing is removed by
itself. By hand, while `status` says `busy: null`: any `deps/<key>` with its `<key>.json`, any
`*.partial-*` and any `jobs/*`; the next run makes again what it needs.
