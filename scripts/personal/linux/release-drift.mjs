#!/usr/bin/env node
// Read-only: lists every difference between git and the installed copies of the release tools.
// Three places: the runner (run/hbots-release-linux), dev-team/tools and the launcher folder
// (hbots-runtime). Unit drop-ins with a template in the repo are compared as well.
// Exit 0 = one source of truth, 1 = drift.
//   node release-drift.mjs [--json] [--runner DIR] [--tools DIR] [--launcher DIR] [--units DIR] [--repo DIR]
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const HOME = NodeOS.homedir();
export const REPO = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../..",
);
export const LIVE = {
  runner: NodePath.join(HOME, ".personal-bots/run/hbots-release-linux"),
  tools: "/home/harout/Claude/AI/dev-team/tools",
  launcher: "/home/harout/Claude/AI/hbots-runtime",
  units: NodePath.join(HOME, ".config/systemd/user"),
};
export const PLACE_OPTIONS = {
  runner: { type: "string", default: LIVE.runner },
  tools: { type: "string", default: LIVE.tools },
  launcher: { type: "string", default: LIVE.launcher },
  units: { type: "string", default: LIVE.units },
  repo: { type: "string", default: REPO },
};

const RUNNER_SRC = "scripts/personal/linux/hbots-release";
const TOOLS_SRC = "scripts/personal/linux/dev-team-tools";
const LAUNCHER_SRC = "scripts/personal/node";
const UNITS_SRC = "scripts/personal/linux/systemd";

/** Tools a release calls. They must be installed; any other repo tool only counts when it already is. */
const REQUIRED_TOOLS = [
  "build.sh",
  "check-gate-evidence.mjs",
  "check-release-notes.mjs",
  "ci-common.mjs",
  "ci-remote.mjs",
  "ci-sandbox.mjs",
  "ci-worker.mjs",
  "gate-canary.mjs",
  "gate-common.mjs",
  "gate-evidence.mjs",
  "gate-file-reporter.mjs",
  "gate-retry.mjs",
  "hbots-async-gates.mjs",
  "hbots-release-finish.sh",
  "hbots-release-livecheck.sh",
  "hbots-slot.sh",
  "heavy-job.sh",
  "notify-release.mjs",
  "ops-common.mjs",
  "pre-gate.mjs",
];
export const DROP_INS = {
  "hbots-runtime-path.conf": "hbots.service.d/20-runtime-path.conf",
  "hbots-no-swap.conf": "hbots.service.d/50-no-swap.conf",
  "hbots-fast-recovery.conf": "hbots.service.d/80-fast-recovery.conf",
};

export const read = (file) => {
  try {
    return NodeFS.readFileSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};
export const sha256 = (content) => NodeCrypto.createHash("sha256").update(content).digest("hex");
const mjs = (dir) =>
  NodeFS.existsSync(dir)
    ? NodeFS.readdirSync(dir)
        .filter((name) => name.endsWith(".mjs"))
        .sort()
    : [];

/** Every file each place takes from the repo: { place, rel, source, target }, target absolute. */
export function filePairs(places) {
  const { repo } = places;
  const at = (place, src, base, names) =>
    names.map((name) => ({
      place,
      rel: NodePath.join(src, name),
      source: NodePath.join(repo, src, name),
      target: NodePath.join(base, name),
    }));
  const withLib = (src) => mjs(NodePath.join(repo, src, "lib")).map((n) => NodePath.join("lib", n));
  const tools = NodeFS.readdirSync(NodePath.join(repo, TOOLS_SRC), { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter(
      (name) =>
        REQUIRED_TOOLS.includes(name) || NodeFS.existsSync(NodePath.join(places.tools, name)),
    )
    .sort();
  return [
    ...at("runner", RUNNER_SRC, places.runner, [
      ...withLib(RUNNER_SRC),
      ...mjs(NodePath.join(repo, RUNNER_SRC)),
    ]),
    ...at("tools", TOOLS_SRC, places.tools, tools),
    // The parts first, the entry file last, so a start in the middle of an install finds what it imports.
    ...at("launcher", LAUNCHER_SRC, NodePath.join(places.launcher, LAUNCHER_SRC), [
      ...withLib(LAUNCHER_SRC),
      "hbots.mjs",
    ]),
  ];
}

/** Modules in the runner's lib folder that the repo no longer has. */
export function extraRunnerFiles(places) {
  const known = new Set(mjs(NodePath.join(places.repo, RUNNER_SRC, "lib")));
  return mjs(NodePath.join(places.runner, "lib"))
    .filter((name) => !known.has(name))
    .map((name) => ({ place: "runner", target: NodePath.join(places.runner, "lib", name) }));
}

/** The commit that first had this content at this path, or null when git never had it. */
export function knownCommit(repo, rel, content) {
  const blob = NodeCrypto.createHash("sha1")
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest("hex");
  const log = NodeChildProcess.execFileSync(
    "git",
    [
      "-C",
      repo,
      "log",
      "--format=commit %H",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "-m",
      "--",
      rel,
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  let commit = null;
  let first = null;
  for (const line of log.split("\n")) {
    if (line.startsWith("commit ")) commit = line.slice(7, 19);
    else if (line.startsWith(":") && line.split(" ")[3] === blob) first = commit;
  }
  return first;
}

function stalePins(places) {
  const raw = read(NodePath.join(places.runner, "PINS.json"));
  if (raw === null) return [{ place: "runner", kind: "missing", target: "PINS.json" }];
  return Object.entries(JSON.parse(raw).files).flatMap(([name, want]) => {
    const file = name.startsWith("tools/")
      ? NodePath.join(places.tools, name.slice(6))
      : NodePath.join(places.runner, name);
    const content = read(file);
    return content !== null && sha256(content) === want
      ? []
      : [{ place: "runner", kind: "stale-pin", target: name }];
  });
}

/**
 * Findings: { place, kind, target, ... } with kind
 *   missing    not installed
 *   old        the installed file is an older committed version (`commit`)
 *   local      the installed file holds changes git never had
 *   extra      an installed runner module the repo no longer has
 *   stale-pin  PINS.json does not match the installed file
 */
export function findDrift(places) {
  const pairs = filePairs(places);
  const findings = [];
  const compare = ({ place, rel, source, target }) => {
    const installed = read(target);
    if (installed === null) {
      findings.push({ place, kind: "missing", target, rel });
      return;
    }
    if (installed.equals(NodeFS.readFileSync(source))) return;
    const commit = knownCommit(places.repo, rel, installed);
    findings.push({ place, kind: commit ? "old" : "local", target, rel, commit });
  };
  pairs.forEach(compare);
  for (const [name, target] of Object.entries(DROP_INS)) {
    const source = NodePath.join(places.repo, UNITS_SRC, name);
    if (NodeFS.existsSync(source))
      compare({
        place: "units",
        rel: NodePath.join(UNITS_SRC, name),
        source,
        target: NodePath.join(places.units, target),
      });
  }
  for (const extra of extraRunnerFiles(places)) findings.push({ ...extra, kind: "extra" });
  findings.push(...stalePins(places));
  return { findings, compared: pairs.length + Object.keys(DROP_INS).length };
}

const WORDS = {
  missing: () => "not installed",
  old: (f) => `older than git, matches ${f.commit}`,
  local: () => "holds changes git never had",
  extra: () => "not in the repo any more",
  "stale-pin": () => "PINS.json does not match the installed file",
};
export const describe = (finding) =>
  `${finding.place.padEnd(8)} ${finding.kind.padEnd(9)} ${finding.target} (${WORDS[finding.kind](finding)})`;

if (
  process.argv[1] &&
  NodeFS.realpathSync(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  const { values } = NodeUtil.parseArgs({
    options: { ...PLACE_OPTIONS, json: { type: "boolean" } },
    strict: true,
  });
  const { findings, compared } = findDrift(values);
  if (values.json) console.log(JSON.stringify({ findings, compared }, null, 2));
  else {
    for (const finding of findings) console.log(describe(finding));
    console.log(`${findings.length} difference(s) in ${compared} files`);
  }
  process.exitCode = findings.length ? 1 : 0;
}
