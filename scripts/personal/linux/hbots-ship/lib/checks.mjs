// The checks around a release: this machine, the branch, the installed tools, the system packages and
// the staged files on disk. Everything here reads; nothing is changed.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { sha256File, run } from "../../hbots-release/lib/util.mjs";
import { describe, findDrift } from "../../release-drift.mjs";
import { git, liveRelease, newerThan } from "./release.mjs";
import { Stop } from "./state.mjs";

const HERE = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));

const inProgress = (gitDir) =>
  ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"].filter((name) =>
    NodeFS.existsSync(NodePath.join(gitDir, name)),
  );

/** Really allocates: the size a tmpfs reports hides a per-user quota. */
function tmpHasRoom(mb) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hbots-ship-"));
  try {
    const file = NodePath.join(dir, "room");
    return run("fallocate", ["-l", `${mb}M`, file], { timeout: 30_000 }).code === 0;
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

/** What can change between a finished check and the OK: checked before the build and again before arming. */
export function branchProblems(cfg, ctx) {
  const { worktree, version, handoff } = ctx;
  const problems = [];
  const live = liveRelease(cfg);
  if (NodeFS.realpathSync(worktree) === NodeFS.realpathSync(cfg.repo))
    problems.push(`${worktree} is the live checkout. Ship from the release's own worktree.`);
  const common = (dir) => git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (common(worktree) !== common(cfg.repo))
    problems.push(`${worktree} is not a worktree of ${cfg.repo}.`);
  const changed = git(worktree, "status", "--porcelain", "--untracked-files=all")
    .split("\n")
    .filter((line) => line && line.trim().split(/\s+/).pop() !== handoff);
  if (changed.length)
    problems.push(`The worktree has uncommitted changes: ${changed.slice(0, 5).join(", ")}`);
  const busy = inProgress(git(worktree, "rev-parse", "--absolute-git-dir"));
  if (busy.length) problems.push(`Git is in the middle of something: ${busy.join(", ")}`);
  if (!newerThan(version, live.version))
    problems.push(`Version ${version} is not newer than the live ${live.version}.`);
  if (run("git", ["-C", worktree, "merge-base", "--is-ancestor", cfg.trunk, "HEAD"]).code !== 0)
    problems.push(`${cfg.trunk} has commits this branch lacks. Rebase, then ship again.`);
  const list = "--user list-units --plain --no-legend --state=running,activating";
  const armed = run("systemctl", [...list.split(" "), cfg.armedUnits]);
  if (armed.code !== 0) problems.push(`Could not ask systemd for armed releases: ${armed.err}`);
  else if (armed.out) problems.push(`A release is already armed: ${armed.out.split(/\s+/)[0]}`);
  return problems;
}

export function machineProblems(cfg, ctx) {
  const problems = [];
  const { bavail, bsize } = NodeFS.statfsSync(cfg.releases);
  const freeGb = Math.floor((bavail * bsize) / 1e9);
  if (freeGb < cfg.minFreeGb)
    problems.push(`${freeGb} GB free for releases, ${cfg.minFreeGb} GB needed.`);
  if (!tmpHasRoom(cfg.tmpMb)) problems.push(`${NodeOS.tmpdir()} has no room for ${cfg.tmpMb} MB.`);
  for (const command of [
    [cfg.node, "--version"],
    ["systemctl", "--version"],
  ])
    if (run(command[0], command.slice(1)).code !== 0) problems.push(`${command[0]} does not run.`);
  const objects = "fsck --no-full --no-dangling --no-reflogs --connectivity-only HEAD";
  const fsck = run("git", ["-C", ctx.worktree, ...objects.split(" ")]);
  if (fsck.code !== 0) problems.push(`git fsck: ${(fsck.err || fsck.out).slice(0, 300)}`);
  return problems;
}

export function refuse(what, problems) {
  if (problems.length) throw new Stop(`${what}:\n  ${problems.join("\n  ")}`);
}

/**
 * The installed release tools must be what trunk says. Tool changes this release brings are listed,
 * not refused: they are installed after it is live.
 */
export function checkDrift(cfg, ctx, { reason, accepted = [] }) {
  const { findings } = findDrift({ ...cfg.places, repo: cfg.repo });
  const items = findings.map(describe);
  const fresh = items.filter((item) => !accepted.includes(item));
  if (fresh.length && !reason)
    refuse(
      "The installed release tools differ from trunk",
      fresh.concat(
        "Install them with release-install.mjs, or name why it is fine: --allow-drift REASON",
      ),
    );
  const known = new Set(findings.map((finding) => finding.target));
  const toInstall = findDrift({ ...cfg.places, repo: ctx.worktree })
    .findings.map((finding) => finding.target)
    .filter((target) => !known.has(target));
  return { accepted: items, toInstall };
}

/** Lines of `pacman -Qkk` that mean damage. A changed config file or owner is normal. */
export function packageDamage(text) {
  return text
    .split("\n")
    .filter((line) => !line.startsWith("backup file:"))
    .filter((line) => /\((SHA256 checksum mismatch|Size mismatch|No such file)|^error:/.test(line));
}

export function checkPackages(cfg, log) {
  const command = cfg.commands.packages ?? ["pacman", "-Qkk"];
  const result = run(command[0], [...command.slice(1), ...cfg.packages], {
    env: { ...process.env, LC_ALL: "C" },
  });
  const text = `${result.out}\n${result.err}`;
  NodeFS.writeFileSync(log, text);
  const checked = [...text.matchAll(/^\S+: \d+ total files/gm)].length;
  refuse("Damaged system packages", packageDamage(text));
  if (checked !== cfg.packages.length)
    throw new Stop(
      `Only ${checked} of ${cfg.packages.length} packages could be checked, see ${log}`,
    );
  return { note: `${checked} packages match their checksums` };
}

const HASH = NodePath.join(HERE, "../../hbots-release/lib/hash.mjs");
const PARTS = ["dist", "node_modules"];

/** The hashes of a staged release, over the same parts as the runner's seal. */
export function hashRelease(cfg, dir) {
  const tree = (part) => {
    const result = run(cfg.node, [HASH, NodePath.join(dir, part)], { timeout: 10 * 60_000 });
    if (result.code !== 0) throw new Stop(`Cannot read ${dir}/${part}: ${result.err}`);
    return JSON.parse(result.out).sha256;
  };
  return {
    VERSION: sha256File(NodePath.join(dir, "VERSION")),
    ...Object.fromEntries(PARTS.map((part) => [part, tree(part)])),
  };
}

/** Writes out what is pending, drops the cached pages and hashes again: this is what a start would read. */
export function rereadRelease(cfg, dir, staged) {
  const sync = run("sync", ["-f", dir]);
  if (sync.code !== 0) throw new Stop(`sync failed for ${dir}: ${sync.err}`);
  const evict = run("python3", ["-I", NodePath.join(HERE, "evict.py"), dir]);
  if (evict.code !== 0) throw new Stop(`Cannot drop cached pages: ${evict.err.slice(-300)}`);
  const { files, cached } = JSON.parse(evict.out);
  const now = hashRelease(cfg, dir);
  refuse(
    "The staged release changed since it was built",
    Object.keys(staged)
      .filter((part) => staged[part] !== now[part])
      .map((part) => `${dir}/${part}`),
  );
  return {
    note: `${files} files read back${cached ? `, ${cached} of them from memory (in use)` : ""}`,
  };
}
