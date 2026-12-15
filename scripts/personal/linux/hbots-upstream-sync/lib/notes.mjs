// Release notes (docs/releases/HANDOFF-<ver>.md) written by the sync.
//
// dev-team/tools/gate-evidence.mjs appends an evidence block to the notes
// file in the worktree; the release runner's evidence check
// (gate-common.mjs validate) refuses a release whose committed notes lack the
// exact marker for that release and gate-evidence.json hash. The sync writes
// its own HANDOFF after the gates, so it carries the block over.

/** The gate-evidence block (and timing block) for `release` from a notes file, or null. */
export function carriedEvidence(notes, release) {
  const ev =
    /<!-- gate-evidence:begin sha=[0-9a-f]{40} release=([0-9a-f]{12}) json-sha256=[0-9a-f]{64} result=PASS -->[^]*?<!-- gate-evidence:end -->/.exec(
      notes,
    );
  if (!ev || ev[1] !== release) return null;
  const timing = /<!-- gate-timing:begin -->[^]*?<!-- gate-timing:end -->/.exec(notes);
  return timing ? `${ev[0]}\n\n${timing[0]}` : ev[0];
}
