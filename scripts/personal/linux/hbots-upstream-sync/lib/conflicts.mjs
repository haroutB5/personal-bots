// Tiers for the paths a nightly merge conflicts on.
//
//   mechanical     a script owns the file: Migrations.ts and its id map
//                  (resolve-migrations.ts), routeTree.gen.ts (regenerated),
//                  pnpm-lock.yaml (ours, then `vp i`).
//   personal       our own code: never resolved by a script or an agent.
//   rename         one side renamed or deleted the path: a human or the
//                  resolve agent ports our lines to the new name.
//   take-upstream  our side holds no line of its own: every line we added is
//                  also in upstream's copy, and every line we removed is gone
//                  from it too. Taking upstream's file loses nothing of ours.
//   agent          everything else (our own lines meet upstream's edits).
import { git } from "./git.mjs";

export const MECHANICAL = new Set([
  "apps/server/src/persistence/Migrations.ts",
  "apps/server/src/persistence/upstreamMigrationIds.ts",
  "apps/web/src/routeTree.gen.ts",
  "pnpm-lock.yaml",
]);

const PERSONAL = [
  /^apps\/server\/src\/personal\//,
  /^apps\/web\/src\/features\/personal\//,
  /^packages\/contracts\/src\/personal[^/]*$/,
  /^packages\/personal-client\//,
  /^apps\/hbots-mobile\//,
  /^scripts\/personal\//,
];

export const isPersonalPath = (path) => PERSONAL.some((re) => re.test(path));

const significant = (line) => line.trim().length > 0;

/** Per path: lines our side added and removed since the merge base (git diff -U0). */
export function ownChanges(cwd, base, ours, paths) {
  const out = new Map(paths.map((p) => [p, { added: [], removed: [] }]));
  if (paths.length === 0) return out;
  const diff = git(cwd, ["diff", "-U0", "--no-color", "--no-renames", "--no-ext-diff", base, ours, "--", ...paths], {
    allowFail: true,
  }).stdout;
  let current = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = / b\/(.+)$/.exec(line);
      current = m ? out.get(m[1]) ?? null : null;
      continue;
    }
    if (!current || line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+") && significant(line.slice(1))) current.added.push(line.slice(1));
    else if (line.startsWith("-") && significant(line.slice(1))) current.removed.push(line.slice(1));
  }
  return out;
}

function exists(cwd, ref, path) {
  return git(cwd, ["cat-file", "-e", `${ref}:${path}`], { allowFail: true }).code === 0;
}

function lineSet(cwd, ref, path) {
  const r = git(cwd, ["show", `${ref}:${path}`], { allowFail: true });
  return new Set(r.code === 0 ? r.stdout.split("\n") : []);
}

/**
 * Classifies each conflicted path. Returns [{ path, tier, own, reason }] where
 * `own` is the count of our lines upstream's copy would lose (added lines it
 * lacks plus removed lines it still has).
 */
export function classifyConflicts(cwd, { base, ours, theirs, paths }) {
  const changes = ownChanges(cwd, base, ours, paths);
  return paths.map((path) => {
    if (MECHANICAL.has(path)) return { path, tier: "mechanical", own: null, reason: "handled by a script" };
    const inBase = exists(cwd, base, path);
    const inOurs = exists(cwd, ours, path);
    const inTheirs = exists(cwd, theirs, path);
    const personal = isPersonalPath(path);
    if (!inOurs || !inTheirs || !inBase) {
      const what = !inOurs
        ? inBase
          ? "we deleted or renamed it; upstream changed it"
          : "new on upstream's side under a name our side lacks (an upstream rename of a file we changed)"
        : !inTheirs
          ? "upstream deleted or renamed it; we changed it"
          : "added on both sides";
      return { path, tier: personal ? "personal" : "rename", own: null, reason: what };
    }
    const theirsLines = lineSet(cwd, theirs, path);
    const c = changes.get(path) ?? { added: [], removed: [] };
    const lost = c.added.filter((l) => !theirsLines.has(l)).length + c.removed.filter((l) => theirsLines.has(l)).length;
    if (personal) return { path, tier: "personal", own: lost, reason: "personal code" };
    if (lost === 0) return { path, tier: "take-upstream", own: 0, reason: "no line of ours would be lost" };
    return { path, tier: "agent", own: lost, reason: `${lost} line(s) of ours meet upstream's edits` };
  });
}

export function tierCounts(classified) {
  const counts = {};
  for (const c of classified) counts[c.tier] = (counts[c.tier] ?? 0) + 1;
  return counts;
}
