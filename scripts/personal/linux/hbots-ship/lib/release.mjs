// What is being shipped: the release and its notes commit, the track, and the options the release
// runner and the finisher get.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { maxMigration } from "../../hbots-release/lib/guards.mjs";
import { versionFields } from "../../hbots-release/lib/seal.mjs";
import { run } from "../../hbots-release/lib/util.mjs";
import { carriedEvidence } from "../../hbots-upstream-sync/lib/notes.mjs";
import { Stop, flags } from "./state.mjs";

export function git(dir, ...args) {
  const result = run("git", ["-C", dir, ...args]);
  if (result.code !== 0) throw new Stop(`git ${args.join(" ")}: ${result.err}`);
  return result.out;
}

const show = (dir, rev, file) => {
  const result = run("git", ["-C", dir, "show", `${rev}:${file}`]);
  return result.code === 0 ? result.out : "";
};

export function newerThan(a, b) {
  const [x, y] = [a, b].map((version) => version.split(".").map(Number));
  const i = x.findIndex((part, at) => part !== y[at]);
  return i >= 0 && x[i] > y[i];
}

export const versionOf = (cfg, release) =>
  versionFields(NodeFS.readFileSync(NodePath.join(cfg.releases, release, "VERSION"), "utf8"));

/** The live release. It is also what a rollback goes back to, so it must be whole. */
export function liveRelease(cfg) {
  const release = NodeFS.readFileSync(NodePath.join(cfg.releases, "current.txt"), "utf8").trim();
  if (!NodeFS.existsSync(NodePath.join(cfg.releases, release, "dist/bin.mjs")))
    throw new Stop(`The live release ${release} is not complete on disk: there is no way back.`);
  return { release, version: versionOf(cfg, release).version };
}

const EVIDENCE =
  /(?:\n## Gate evidence\s*)?\n?<!-- gate-(evidence|timing):begin[^]*?<!-- gate-\1:end -->\n?/g;
/** The notes as a person wrote them. */
export const withoutEvidence = (text) => text.replace(EVIDENCE, "\n").trim();

export function shipContext(cfg, worktree) {
  const version = NodeFS.readFileSync(
    NodePath.join(worktree, "scripts/personal/app-version.txt"),
    "utf8",
  ).trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Stop(`app-version.txt says "${version}".`);
  const handoff = `docs/releases/HANDOFF-${version.replaceAll(".", "")}.md`;
  return { worktree, version, handoff, ...identify(cfg, worktree, handoff) };
}

/**
 * HEAD is the release, or the notes commit on top of it. It is a notes commit only when it changes
 * nothing but the notes, and those notes hold passing evidence for the commit below.
 */
function identify(cfg, worktree, handoff) {
  const head = git(worktree, "rev-parse", "HEAD");
  const below = run("git", ["-C", worktree, "rev-parse", "HEAD^"]).out;
  if (below && git(worktree, "diff", "--name-only", below, head) === handoff) {
    const release = below.slice(0, 12);
    const staged = NodeFS.existsSync(NodePath.join(cfg.releases, release, "gate-evidence.json"));
    if (staged && carriedEvidence(show(worktree, "HEAD", handoff), release))
      return { sha: below, release, mainSha: head };
  }
  return { sha: head, release: head.slice(0, 12), mainSha: null };
}

export function migrations(ctx, live) {
  const [before, after] = [live.release, ctx.sha].map((rev) => maxMigration(ctx.worktree, rev));
  if (before === null || after === null) throw new Stop("Cannot read Migrations.ts from git.");
  return { before, after };
}

/** Does the phone app change? The release's own planner decides, as in the finisher's check. */
export async function trackOf(ctx, live) {
  const load = (name) =>
    import(
      NodeURL.pathToFileURL(
        NodePath.join(ctx.worktree, "scripts/personal/linux/hbots-release/lib", name),
      ).href
    );
  const [{ releaseTrack }, { gitReader }] = await Promise.all([
    load("gateScope.mjs"),
    load("serverTestSelect.mjs"),
  ]);
  const base = git(ctx.worktree, "rev-parse", live.release);
  const { track, reason } = releaseTrack({
    changedPaths: git(ctx.worktree, "diff", "--no-renames", "--name-only", base, ctx.sha)
      .split("\n")
      .filter(Boolean),
    reader: gitReader(ctx.worktree, ctx.sha),
    baseReader: gitReader(ctx.worktree, base),
  });
  return { track, note: `${track}: ${reason}` };
}

/** Puts back notes that only a gate run touched: gates refuse a tree with changed tracked files. */
export function restoreNotes(ctx) {
  const file = NodePath.join(ctx.worktree, ctx.handoff);
  const committed = show(ctx.worktree, "HEAD", ctx.handoff);
  if (!committed || !NodeFS.existsSync(file)) return;
  const now = NodeFS.readFileSync(file, "utf8");
  if (now.trim() === committed.trim()) return;
  if (withoutEvidence(now) !== withoutEvidence(committed))
    throw new Stop(`${ctx.handoff} has changes of its own. Commit them, then ship again.`);
  git(ctx.worktree, "restore", "--staged", "--worktree", "--", ctx.handoff);
}

function generatedNotes(ctx, facts) {
  const { live, levels, track, notes } = facts;
  const range = `${live.release}..${ctx.sha}`;
  const commits = git(ctx.worktree, "log", "--no-merges", "--format=- %s", range).split("\n");
  return [
    `# ${ctx.version}`,
    "",
    notes,
    "",
    `- Release \`${ctx.release}\`, rollback \`${live.release}\` (${live.version}, live when this was built).`,
    `- Migrations ${levels.before} -> ${levels.after}, rehearsed on a copy of the live database.`,
    `- Track: ${track}.`,
    "",
    "## Commits",
    "",
    ...commits.slice(0, 40),
    ...(commits.length > 40 ? [`- and ${commits.length - 40} more`] : []),
  ].join("\n");
}

/** Commits the release notes with the gate evidence and returns the commit trunk will move to. */
export function commitNotes(ctx, facts, handoffFile) {
  const file = NodePath.join(ctx.worktree, ctx.handoff);
  const now = NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : "";
  const evidence = carriedEvidence(now, ctx.release);
  if (!evidence)
    throw new Stop(`The gates left no passing evidence for ${ctx.release} in ${file}.`);
  const written = handoffFile ? NodeFS.readFileSync(handoffFile, "utf8") : now;
  const own = withoutEvidence(written);
  // The release checks call shorter notes a stub.
  const text = own.length >= 200 ? own : generatedNotes(ctx, facts);
  const full = `${text}\n\n## Gate evidence\n\n${evidence}\n`;
  if (ctx.mainSha && show(ctx.worktree, "HEAD", ctx.handoff).trim() === full.trim())
    return ctx.mainSha;
  NodeFS.writeFileSync(file, full);
  git(ctx.worktree, "add", "--", ctx.handoff);
  const message = `docs(release): notes and gate evidence for ${ctx.version}`;
  git(ctx.worktree, "commit", "-q", "-m", message, "--", ctx.handoff);
  return git(ctx.worktree, "rev-parse", "HEAD");
}

/** Plain text for the runner: it refuses quotes, backticks and $, and more than 400 characters. */
const summaryOf = (notes) => notes.replace(/["`$]/g, "").replace(/\s+/g, " ").trim().slice(0, 300);

export const runnerArgs = (cfg, ready) => [
  ...flags({
    "repo-root": ready.worktree,
    version: ready.version,
    release: ready.release,
    rollback: ready.rollback,
    "main-sha": ready.mainSha,
    "migration-before": ready.migrations.before,
    "migration-after": ready.migrations.after,
    summary: summaryOf(ready.notes),
    "notify-thread": ready.notifyThread,
  }),
  ...cfg.runnerArgs,
];

export const finisherArgs = (cfg, ready, dir) => [
  ...flags({
    version: ready.version,
    release: ready.release,
    "main-sha": ready.mainSha,
    worktree: ready.worktree,
    "qa-dir": dir,
  }),
  ...(ready.track === "server-only"
    ? ["--server-only"]
    : flags({
        apk: ready.apk.file,
        "apk-sha256": ready.apk.sha256,
        notes: ready.notes,
        "android-text": ready.androidText || ready.notes,
      })),
  ...cfg.finisherArgs,
];
