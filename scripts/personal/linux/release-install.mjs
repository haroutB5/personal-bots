#!/usr/bin/env node
// Installs the release tools from this checkout into the three places they run from: the runner,
// dev-team/tools and the launcher folder. It prints the diff, keeps a backup and can be undone.
//   node release-install.mjs                 show the diff, change nothing
//   node release-install.mjs --apply         back up, install, check
//   node release-install.mjs --undo          put the newest install back
//   node release-install.mjs --only tools    one place (repeatable)
// It never overwrites a file whose content git does not know: commit that change first, or name the
// file with --replace-local. It restarts nothing; the launcher folder is read at the next server start.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import {
  LIVE,
  PLACE_OPTIONS,
  describe,
  extraRunnerFiles,
  filePairs,
  findDrift,
  knownCommit,
  read,
  sha256,
} from "./release-drift.mjs";

const MANIFEST = "manifest.json";
const DEFAULT_BACKUPS = NodePath.join(LIVE.runner, "../release-install-backups");

const run = (command, args, env) =>
  NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: env ? { ...process.env, ...env } : process.env,
  });

/** Written beside the target and renamed over it: a running script keeps the file it opened. */
function replaceFile(target, content, mode) {
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  NodeFS.writeFileSync(tmp, content, { mode });
  NodeFS.chmodSync(tmp, mode);
  NodeFS.renameSync(tmp, target);
}

const modeOf = (file) => NodeFS.statSync(file).mode & 0o777;

export function planInstall(places, only) {
  const wanted = (entry) => only.length === 0 || only.includes(entry.place);
  const changes = filePairs(places)
    .filter(wanted)
    .flatMap((pair) => {
      const before = read(pair.target);
      const after = NodeFS.readFileSync(pair.source);
      if (before?.equals(after)) return [];
      const commit = before === null ? null : knownCommit(places.repo, pair.rel, before);
      return [{ ...pair, before, after, commit, local: before !== null && commit === null }];
    });
  const removals = extraRunnerFiles(places)
    .filter(wanted)
    .map((extra) => ({ ...extra, before: read(extra.target), after: null, local: false }));
  return [...changes, ...removals];
}

function printDiff(change) {
  const label = change.before === null ? "new" : change.after === null ? "remove" : "update";
  console.log(`\n=== ${change.place}: ${label} ${change.target}`);
  if (change.after === null) return;
  const diff = NodeChildProcess.spawnSync(
    "diff",
    [
      "-u",
      "--label",
      "installed",
      "--label",
      "git",
      change.before === null ? "/dev/null" : "-",
      change.source,
    ],
    { input: change.before ?? "", encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (diff.status > 1) throw new Error(`diff failed: ${diff.stderr}`);
  process.stdout.write(diff.stdout);
}

/** Reasons not to install, all of them at once. */
function refusals(places, changes, { replaceLocal, armedUnits }) {
  const problems = [];
  for (const { target, rel } of changes.filter((c) => c.local))
    if (!replaceLocal.includes(NodePath.basename(target)))
      problems.push(
        `${target} holds changes git never had. Commit them to ${rel}, or pass --replace-local ${NodePath.basename(target)}.`,
      );
  const sources = changes.flatMap((c) => (c.rel ? [c.rel] : []));
  const git = (...args) => run("git", ["-C", places.repo, ...args]);
  const dirty = sources.length ? git("status", "--porcelain", "--", ...sources) : null;
  if (dirty && (dirty.status !== 0 || dirty.stdout.trim()))
    problems.push(`Not committed in ${places.repo}: ${dirty.stdout.trim() || dirty.stderr.trim()}`);
  for (const { source } of changes.filter((c) => c.source)) {
    const check = source.endsWith(".mjs")
      ? run(process.execPath, ["--check", source])
      : source.endsWith(".sh")
        ? run("bash", ["-n", source])
        : null;
    if (check && check.status !== 0)
      problems.push(`${source} does not parse: ${check.stderr.trim()}`);
  }
  const armed = run("systemctl", [
    "--user",
    "list-units",
    "--state=active,activating",
    "--plain",
    "--no-legend",
    armedUnits,
  ]);
  if (armed.status !== 0)
    problems.push(`Could not ask systemd for armed releases: ${armed.stderr.trim()}`);
  else if (armed.stdout.trim())
    problems.push(`A release is armed or running: ${armed.stdout.trim().split(/\s+/)[0]}`);
  return problems;
}

/** The runner hashes what is installed now, so the pins and the files cannot disagree. */
function writePins(places) {
  const result = run(
    process.execPath,
    [NodePath.join(places.runner, "hbots-release.mjs"), "--write-pins"],
    {
      HBOTS_RELEASE_TEST: "1",
      HBOTS_RELEASE_TEST_TOOLS: places.tools,
      HBOTS_RELEASE_TEST_PINS: NodePath.join(places.runner, "PINS.json"),
    },
  );
  if (result.status !== 0) throw new Error(`PINS.json was not written: ${result.stderr.trim()}`);
}

const saveManifest = (dir, manifest) =>
  replaceFile(NodePath.join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, 0o644);

function newestBackup(backups) {
  const names = NodeFS.existsSync(backups) ? NodeFS.readdirSync(backups).sort().reverse() : [];
  for (const name of names) {
    const dir = NodePath.join(backups, name);
    const raw = read(NodePath.join(dir, MANIFEST));
    if (raw === null) continue;
    const manifest = JSON.parse(raw);
    if (manifest.status !== "undone") return { dir, manifest };
  }
  return null;
}

const hashOf = (file) => {
  const content = read(file);
  return content === null ? null : sha256(content);
};

/** Puts every file of one backup back. Files the install added move into the backup folder. */
export function undoInstall({ dir, manifest }, { force = false } = {}) {
  const changed = manifest.files.filter(({ target, installed }) => hashOf(target) !== installed);
  if (changed.length && !force)
    throw new Error(
      `Changed since the install, nothing was put back: ${changed.map((f) => f.target).join(", ")}`,
    );
  // The entry files were written last, so they go back first.
  for (const file of manifest.files.toReversed()) {
    if (hashOf(file.target) === file.previous) continue;
    if (file.backup !== null)
      replaceFile(file.target, NodeFS.readFileSync(NodePath.join(dir, file.backup)), file.mode);
    else if (NodeFS.existsSync(file.target)) {
      const aside = NodePath.join(dir, "added", `${file.index}-${NodePath.basename(file.target)}`);
      NodeFS.mkdirSync(NodePath.dirname(aside), { recursive: true });
      NodeFS.copyFileSync(file.target, aside);
      NodeFS.unlinkSync(file.target);
    }
  }
  const wrong = manifest.files.filter((file) => hashOf(file.target) !== file.previous);
  if (wrong.length)
    throw new Error(
      `Not put back: ${wrong.map((f) => f.target).join(", ")}. The copies are in ${dir}.`,
    );
  saveManifest(dir, { ...manifest, status: "undone", undoneAt: new Date().toISOString() });
}

export function applyInstall(places, changes, backups) {
  const pins = NodePath.join(places.runner, "PINS.json");
  const pinned = changes.some((c) => c.place !== "launcher");
  const steps = pinned
    ? [...changes, { place: "runner", target: pins, before: read(pins) }]
    : changes;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = NodePath.join(backups, stamp);
  NodeFS.mkdirSync(dir, { recursive: true });
  const files = steps.map(({ place, target, before, after }, index) => {
    const backup = before === null ? null : `${index}-${NodePath.basename(target)}`;
    if (backup !== null) {
      const copy = NodePath.join(dir, backup);
      NodeFS.writeFileSync(copy, before);
      if (sha256(NodeFS.readFileSync(copy)) !== sha256(before))
        throw new Error(`The backup copy ${copy} does not match; nothing was installed.`);
    }
    return {
      index,
      place,
      target,
      backup,
      mode: before === null ? (target.endsWith(".sh") ? 0o755 : 0o644) : modeOf(target),
      previous: before === null ? null : sha256(before),
      installed: before === null ? null : sha256(before),
      wanted: after == null ? null : sha256(after),
    };
  });
  const manifest = {
    schema: 1,
    status: "installing",
    commit: run("git", ["-C", places.repo, "rev-parse", "HEAD"]).stdout.trim(),
    places,
    files,
  };
  saveManifest(dir, manifest);
  try {
    changes.forEach((change, index) => {
      if (change.after === null) NodeFS.unlinkSync(change.target);
      else {
        replaceFile(change.target, change.after, files[index].mode);
        // Read back from disk: the laptop's RAM has flipped bits before.
        if (sha256(NodeFS.readFileSync(change.target)) !== files[index].wanted)
          throw new Error(`${change.target} does not match git after the copy`);
      }
      files[index].installed = files[index].wanted;
    });
    if (pinned) {
      writePins(places);
      files.at(-1).installed = sha256(NodeFS.readFileSync(pins));
    }
    saveManifest(dir, { ...manifest, status: "installed", installedAt: new Date().toISOString() });
  } catch (error) {
    undoInstall({ dir, manifest }, { force: true });
    throw new Error(`Install failed and was put back: ${error.message}`, { cause: error });
  }
  return dir;
}

function main() {
  const { values } = NodeUtil.parseArgs({
    options: {
      ...PLACE_OPTIONS,
      backups: { type: "string", default: DEFAULT_BACKUPS },
      only: { type: "string", multiple: true, default: [] },
      "replace-local": { type: "string", multiple: true, default: [] },
      "armed-units": { type: "string", default: "hbots-release-run-*.service" },
      apply: { type: "boolean" },
      undo: { type: "boolean" },
    },
    strict: true,
  });
  for (const place of values.only)
    if (!["runner", "tools", "launcher"].includes(place))
      throw new Error(`--only takes runner, tools or launcher, not ${place}.`);
  const { runner, tools, launcher, units, repo } = values;
  const places = { runner, tools, launcher, units, repo };
  const options = { replaceLocal: values["replace-local"], armedUnits: values["armed-units"] };
  const refuse = (problems) => {
    if (problems.length) throw new Error(`Refused:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  };

  if (values.undo) {
    const newest = newestBackup(values.backups);
    if (!newest) throw new Error(`No install to undo in ${values.backups}.`);
    refuse(refusals(places, [], options));
    undoInstall(newest);
    console.log(`Put back ${newest.manifest.files.length} file(s) from ${newest.dir}`);
    return;
  }

  const changes = planInstall(places, values.only);
  if (!changes.length) {
    console.log("Nothing to install: every file matches git.");
    return;
  }
  changes.forEach(printDiff);
  console.log(`\n${changes.length} file(s) to change.`);
  refuse(refusals(places, changes, options));
  if (!values.apply) {
    console.log("Nothing was changed. Add --apply to install.");
    return;
  }
  const dir = applyInstall(places, changes, values.backups);
  console.log(`Installed ${changes.length} file(s). Backup: ${dir}`);
  console.log("Undo: node release-install.mjs --undo");
  const left = findDrift(places).findings.filter(
    (f) => values.only.length === 0 || values.only.includes(f.place),
  );
  for (const finding of left) console.log(`still different: ${describe(finding)}`);
}

if (
  process.argv[1] &&
  NodeFS.realpathSync(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
