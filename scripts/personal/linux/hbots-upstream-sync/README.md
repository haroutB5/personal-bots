# hbots daily upstream sync

Phase 2 of `dev-team/plans/hbots-upstream-strategy.md`. Once a day (timer installed **disabled**; enabled only with Harout's OK), it merges the newest upstream T3 Code **nightly tag** onto a sync branch in its own worktree, `/home/harout/Claude/AI/_wt/hbots-sync`. It resolves what it safely can, runs the full release gates and a migration rehearsal, and stops at **ready to ship**. It never restarts, deploys or arms hbots.

## Steps

| # | Step | What happens | Stops with |
|---|------|--------------|------------|
| 0 | preflight | lock, the right worktree, clean tree, 25 GB free, fetch origin + upstream tags | `error` |
| 1 | pick | newest `v*-nightly.*` tag newer than the newest one already in `personal-bots/main`; it must be on upstream/main | `no-new` (quiet) |
| 2 | analyse | commit count by type; dry merge (`git merge-tree`, no ref touched) with each conflict tiered (`lib/conflicts.mjs`); phone-compat drift (`lib/phoneCompat.mjs`); upstream migrations; runtime-external packages; new top-level folders; pending holds | |
| 3 | triage | read-only `claude -p` with `runbook-triage.md`: plain summary, product decisions | |
| 4 | decide | **held**: a phone-compat `hold` finding (new keybinding commands), a new product decision, `needs_judgment`, or a modified or non-additive upstream migration. **conflicts**: a conflict in personal code, or more own-line/rename files than `maxAgentFiles` (15) | `held`, `conflicts` |
| 5 | merge | branch `sync/upstream-<date>.<build>`; `resolve-migrations.ts`; routeTree and lock take ours; the take-upstream tier takes upstream's file; the resolve agent (`runbook-resolve.md`) takes the rest; no markers; `pnpm install --no-frozen-lockfile`; `gen-route-tree.mjs`; merge commit | `conflicts` (merge aborted, partial patch kept) |
| 6 | version | patch bump in `app-version.txt` and `apps/hbots-mobile/package.json` | |
| 7 | stage | `dev-team/tools/build.sh` (never activates) | `red` |
| 8 | gates | `gate-evidence.mjs`, full and untiered at 5 cores, with the background arm64 APK on the phone track; one agent repair round, then gates again | `red` |
| 9 | rehearsal | `rehearse.mjs` under heavy-job: `sqlite-snapshot.cjs` snapshot, the candidate migrates a copy (timed, WAL peak), integrity, expected max migration, row counts, the live binary opens the migrated copy | `red` |
| 10 | phone check | the previous phone build (x86_64 QA APK) runs flows 1, 9, 12 against the candidate (team verify script, android lane), then `emulator-free.sh` | `red` |
| 11 | ship | HANDOFF commit; release worktree `_wt/hbots-sync-rel-<ver>`; ship folder `dev-team/qa/hbots-sync-<ver>/ship` (params, prep-runner, arm, finish scripts); runner `--prepare`, `--guards-only`, `--dry-run`; branch pushed only with `--push` (never forced) | `red` |
| 12 | notify | a release notice to chat `759552c5-…` with the plain summary (outcome `failed` in the notice protocol, with a detail line saying it is a sync report: nothing was activated). The same stop is notified once. | |

Everything for a run is in `~/.personal-bots/upstream-sync-linux/runs/<stamp>/` (`sync.log`, `report.md`, `report.json`, `conflicts.json`, `phone-compat.json`, `triage.json`). State is in `state.json` beside it, and `config.json` there overrides the defaults at the top of `sync.mjs`.

## Commands

```bash
cd /home/harout/Claude/AI/_wt/hbots-sync
N=/home/harout/.local/share/mise/installs/node/24.22.3/bin/node
J=~/.personal-bots/run/hbots-upstream-sync/sync.mjs
$N $J                 # preflight and analysis only: no branch, no notice
$N $J --run           # the whole job (what the unit runs)
$N $J --resume        # after a human or bot resolved and committed a sync merge: version, stage, gates, rehearsal, phone check, ship
```

Options: `--nightly TAG`, `--base REF`, `--no-agent`, `--no-triage`, `--no-notify`, `--push`, `--skip-emulator`, `--max-agent-files N`.

Install or update the job (copies to `~/.personal-bots/run/hbots-upstream-sync`, renders the unit, never enables the timer):

```bash
bash scripts/personal/linux/hbots-upstream-sync/install.sh
```

## Phone-compat drift

`lib/phoneCompat.mjs` reads every closed string list in `packages/contracts/src`: `const X = [...] as const` with spreads, `Schema.Literals([...])`, multi-value `Schema.Literal(...)`, and the per-file tags of tagged structs and errors. It reports the members upstream added to a list our base already has. `phone-compat-policy.json` decides what a finding means:

- **hold**: keybinding command lists. The 1.68.0 catch-up added five, and 1.67.x phones rejected the whole server config ("Loading chat"). The old-client filter only covers pre-1.68 clients, so a new command needs a new client capability flag before it ships.
- **safe**: reviewed lists, such as tagged error classes and desktop-only IPC.
- **review**: everything else. These are listed in the report and the HANDOFF, and the old-phone emulator check must pass.

Tests: `node --test scripts/personal/linux/hbots-upstream-sync/tests/*.test.mjs`. They include a regression on the real phase 1 commits: the five keybinding commands are found and held.
