// Tiers for the paths a nightly merge conflicts on.
//
//   mechanical     a script owns the file: Migrations.ts and its id map
//                  (resolve-migrations.ts), routeTree.gen.ts (regenerated),
//                  pnpm-lock.yaml (ours, then `vp i`).
//   rule           an exact path in held-upstream.json `mergeRules` (read at
//                  our base): take upstream's file, keep our delete, or accept
//                  upstream's delete. Resolved by script, with the rule's reason.
//   personal       our own code: never resolved by a script or an agent.
//   take-upstream  our side holds no line of its own: every line we added is
//                  also in upstream's copy, and every line we removed is gone
//                  from it too. Taking upstream's file loses nothing of ours.
//                  This includes a file upstream renamed (counted from its old
//                  name) or deleted when we changed nothing that would be lost.
//   agent          our own lines meet upstream's edits, also across an
//                  upstream rename (our lines are counted from the old name).
//   rename         a structural conflict with no line count: we deleted a file
//                  upstream changed, a file of ours sits in a directory upstream
//                  moved, or both sides added the path.
//
// Only `agent` and `rename` need the resolve agent and count toward
// maxAgentFiles (see agentTierFiles).
import * as NodePath from "node:path";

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

/** The actions a merge rule may name, and what each needs to be true to apply. */
export const RULE_ACTIONS = {
  // Take upstream's file (it exists on upstream's side).
  "take-upstream": ({ inTheirs }) => inTheirs,
  // We deleted the file and upstream changed it: keep it deleted.
  "keep-our-delete": ({ inOurs, inTheirs }) => !inOurs && inTheirs,
  // Upstream deleted the file and we changed it: delete it.
  "accept-upstream-delete": ({ inOurs, inTheirs }) => inOurs && !inTheirs,
};

/**
 * Reads `mergeRules` from held-upstream.json text: [{ path, action, why, followUp? }].
 * `followUp` is a follow-up script under scripts/personal/sync/ the merge runs after install.
 * Exact paths only (no globs): a wrong rule must not be able to drop a file it
 * does not name. Malformed entries are returned in `invalid` and never applied.
 */
export function readMergeRules(text) {
  let parsed = {};
  try {
    parsed = JSON.parse(text ?? "{}") ?? {};
  } catch {
    parsed = {};
  }
  const rules = new Map();
  const invalid = [];
  for (const r of Array.isArray(parsed.mergeRules) ? parsed.mergeRules : []) {
    const ok =
      r &&
      typeof r.path === "string" &&
      r.path.length > 0 &&
      !/[*?[\]{}]/.test(r.path) &&
      Object.hasOwn(RULE_ACTIONS, r.action) &&
      typeof r.why === "string" &&
      r.why.trim().length > 0 &&
      (r.followUp === undefined || /^scripts\/personal\/sync\/[\w.-]+\.mjs$/.test(r.followUp)) &&
      !rules.has(r.path);
    if (ok) rules.set(r.path, { action: r.action, why: r.why, followUp: r.followUp ?? null });
    else invalid.push(r);
  }
  return { rules, invalid };
}

const significant = (line) => line.trim().length > 0;

/** Per path: lines our side added and removed since the merge base (git diff -U0). */
export function ownChanges(cwd, base, ours, paths) {
  const out = new Map(paths.map((p) => [p, { added: [], removed: [] }]));
  if (paths.length === 0) return out;
  const diff = git(
    cwd,
    ["diff", "-U0", "--no-color", "--no-renames", "--no-ext-diff", base, ours, "--", ...paths],
    { allowFail: true },
  ).stdout;
  let current = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = / b\/(.+)$/.exec(line);
      current = m ? (out.get(m[1]) ?? null) : null;
      continue;
    }
    if (!current || line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+") && significant(line.slice(1))) current.added.push(line.slice(1));
    else if (line.startsWith("-") && significant(line.slice(1)))
      current.removed.push(line.slice(1));
  }
  return out;
}

function exists(cwd, ref, path) {
  return git(cwd, ["cat-file", "-e", `${ref}:${path}`], { allowFail: true }).code === 0;
}

function lines(cwd, ref, path) {
  const r = git(cwd, ["show", `${ref}:${path}`], { allowFail: true });
  return r.code === 0 ? r.stdout.split("\n") : [];
}

/**
 * Upstream's renames between the merge base and its tip: new path -> old path,
 * plus directory moves (new dir -> old dirs) taken from renames that kept the
 * file name, so a file of ours that git's directory-rename detection carried
 * along can be traced back.
 */
export function upstreamRenames(cwd, base, theirs) {
  const out = git(cwd, ["diff", "-M", "--diff-filter=R", "--name-status", "-z", base, theirs], {
    allowFail: true,
  }).stdout;
  const parts = out.split("\0").filter((p) => p.length > 0);
  const files = new Map();
  const dirs = new Map();
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const [status, from, to] = [parts[i], parts[i + 1], parts[i + 2]];
    if (!status?.startsWith("R") || !from || !to) continue;
    files.set(to, from);
    if (NodePath.posix.basename(from) === NodePath.posix.basename(to)) {
      const nd = NodePath.posix.dirname(to);
      const od = NodePath.posix.dirname(from);
      if (nd !== od) dirs.set(nd, new Set([...(dirs.get(nd) ?? []), od]));
    }
  }
  return { files, dirs };
}

/** Lines of ours upstream's copy (at `theirsPath`) would lose. */
function lostLines(change, theirsLines) {
  const set = new Set(theirsLines);
  return (
    change.added.filter((l) => !set.has(l)).length + change.removed.filter((l) => set.has(l)).length
  );
}

/**
 * Classifies each conflicted path. Returns [{ path, tier, own, reason, action?, from? }]
 * where `own` is the count of our lines upstream's copy would lose (added
 * lines it lacks plus removed lines it still has), or null when it has no
 * meaning (mechanical, structural).
 */
export function classifyConflicts(cwd, { base, ours, theirs, paths, rules = new Map() }) {
  const renames = paths.length
    ? upstreamRenames(cwd, base, theirs)
    : { files: new Map(), dirs: new Map() };
  const renamedFrom = new Map();
  for (const p of paths) {
    const from = renames.files.get(p);
    if (from) renamedFrom.set(p, from);
  }
  const changes = ownChanges(cwd, base, ours, [...new Set([...paths, ...renamedFrom.values()])]);
  const changeOf = (p) => changes.get(p) ?? { added: [], removed: [] };

  return paths.map((path) => {
    if (MECHANICAL.has(path))
      return { path, tier: "mechanical", own: null, reason: "handled by a script" };
    const inBase = exists(cwd, base, path);
    const inOurs = exists(cwd, ours, path);
    const inTheirs = exists(cwd, theirs, path);
    const personal = isPersonalPath(path);

    const rule = rules.get(path);
    if (rule && !personal && RULE_ACTIONS[rule.action]({ inBase, inOurs, inTheirs })) {
      const own = inOurs
        ? lostLines(changeOf(path), inTheirs ? lines(cwd, theirs, path) : [])
        : null;
      return {
        path,
        tier: "rule",
        action: rule.action,
        own,
        reason: `merge rule ${rule.action}: ${rule.why}`,
        ...(rule.followUp ? { followUp: rule.followUp } : {}),
      };
    }

    if (inBase && inOurs && inTheirs) {
      const lost = lostLines(changeOf(path), lines(cwd, theirs, path));
      if (personal) return { path, tier: "personal", own: lost, reason: "personal code" };
      if (lost === 0)
        return { path, tier: "take-upstream", own: 0, reason: "no line of ours would be lost" };
      return {
        path,
        tier: "agent",
        own: lost,
        reason: `${lost} line(s) of ours meet upstream's edits`,
      };
    }
    if (personal) {
      return {
        path,
        tier: "personal",
        own: null,
        reason: "personal code (renamed, deleted or added on both sides)",
      };
    }

    // Upstream renamed a file we changed: count our lines from the old name.
    const from = renamedFrom.get(path);
    if (!inBase && !inOurs && inTheirs && from && exists(cwd, ours, from)) {
      const lost = lostLines(changeOf(from), lines(cwd, theirs, path));
      if (lost === 0)
        return {
          path,
          tier: "take-upstream",
          own: 0,
          from,
          reason: `upstream renamed ${from}; no line of ours would be lost`,
        };
      return {
        path,
        tier: "agent",
        own: lost,
        from,
        reason: `upstream renamed ${from}; ${lost} line(s) of ours to port to the new name`,
      };
    }
    // Upstream deleted a file we changed.
    if (inBase && inOurs && !inTheirs) {
      const lost = changeOf(path).added.length;
      if (lost === 0)
        return {
          path,
          tier: "take-upstream",
          own: 0,
          reason: "upstream deleted it; we only removed lines",
        };
      return {
        path,
        tier: "agent",
        own: lost,
        reason: `upstream deleted it; ${lost} line(s) of ours were in it`,
      };
    }
    // A file of ours that upstream's directory move carried along.
    if (!inBase && !inOurs && !inTheirs) {
      const name = NodePath.posix.basename(path);
      const origin = [...(renames.dirs.get(NodePath.posix.dirname(path)) ?? [])]
        .map((d) => `${d}/${name}`)
        .find((p) => exists(cwd, ours, p) && !exists(cwd, base, p));
      if (origin)
        return {
          path,
          tier: "rename",
          own: lines(cwd, ours, origin).filter(significant).length,
          from: origin,
          reason: `our file ${origin} sits in a directory upstream moved; keep personal files out of upstream directories`,
        };
    }
    const what = !inOurs
      ? inBase
        ? "we deleted or renamed it; upstream changed it"
        : "new on upstream's side under a name our side lacks"
      : !inTheirs
        ? "upstream deleted or renamed it; we changed it"
        : "added on both sides";
    return { path, tier: "rename", own: null, reason: what };
  });
}

/** The conflicted files that need the resolve agent (and count toward maxAgentFiles). */
export const agentTierFiles = (classified) =>
  classified.filter((c) => c.tier === "agent" || c.tier === "rename");

/** The files a script resolves by taking upstream's side or a delete. */
export const scriptTierFiles = (classified) =>
  classified.filter((c) => c.tier === "take-upstream" || c.tier === "rule");

/**
 * In a merge in progress: resolves the take-upstream and rule tiers. Upstream's
 * file when the action takes it and upstream has it, otherwise a delete
 * (keep-our-delete, accept-upstream-delete, or an upstream delete of a file that
 * holds no line of ours). Returns what it did, per file.
 */
export function resolveScripted(cwd, theirs, files) {
  return files.map((c) => {
    const action = c.tier === "rule" ? c.action : "take-upstream";
    if (action === "take-upstream" && exists(cwd, theirs, c.path)) {
      git(cwd, ["checkout", "--theirs", "--", c.path]);
      git(cwd, ["add", "--", c.path]);
      return { ...c, action, did: "took upstream's file" };
    }
    git(cwd, ["rm", "-q", "--ignore-unmatch", "--", c.path]);
    return { ...c, action, did: "deleted" };
  });
}

export function tierCounts(classified) {
  const counts = {};
  for (const c of classified) counts[c.tier] = (counts[c.tier] ?? 0) + 1;
  return counts;
}
