// Drift check and installer against copies of the three places. Nothing live is read or written.
// Run: node --test scripts/personal/linux/hbots-release/tests/release-install.test.mjs
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";
import { findDrift } from "../../release-drift.mjs";

const LINUX = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");
const REPO = NodePath.resolve(LINUX, "../../..");
const RUNNER = "scripts/personal/linux/hbots-release";
const TOOLS = "scripts/personal/linux/dev-team-tools";
const NODE = "scripts/personal/node";
const UNITS = "scripts/personal/linux/systemd";

/** One file per place that the older release had in another version. */
const OLDER = [`${RUNNER}/lib/idle.mjs`, `${TOOLS}/heavy-job.sh`, `${NODE}/lib/proc.mjs`];
const note = (file) => (file.endsWith(".sh") ? "\n# older\n" : "\n// older\n");

const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "release-install-"));
NodeTest.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
const repo = NodePath.join(root, "repo");

const sh = (command, args) => {
  const result = NodeChildProcess.spawnSync(command, args, { encoding: "utf8" });
  return { ...result, text: result.stdout + result.stderr };
};
const git = (...args) => {
  const who = ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid"];
  const result = sh("git", ["-C", repo, ...who, ...args]);
  NodeAssert.equal(result.status, 0, result.text);
  return result.stdout.trim();
};
const text = (file) => NodeFS.readFileSync(file, "utf8");
const append = (file, extra) => NodeFS.appendFileSync(file, extra);
const copyFiles = (from, to, keep) => {
  NodeFS.mkdirSync(to, { recursive: true });
  for (const entry of NodeFS.readdirSync(from, { withFileTypes: true }))
    if (entry.isFile() && keep(entry.name))
      NodeFS.copyFileSync(NodePath.join(from, entry.name), NodePath.join(to, entry.name));
};
const isModule = (name) => name.endsWith(".mjs");

NodeTest.before(() => {
  for (const dir of [RUNNER, `${RUNNER}/lib`, TOOLS, NODE, `${NODE}/lib`, UNITS])
    copyFiles(NodePath.join(REPO, dir), NodePath.join(repo, dir), () => true);
  const now = OLDER.map((file) => text(NodePath.join(repo, file)));
  for (const file of OLDER) append(NodePath.join(repo, file), note(file));
  sh("git", ["init", "-q", repo]);
  git("add", "-A");
  git("commit", "-q", "-m", "older");
  OLDER.forEach((file, i) => NodeFS.writeFileSync(NodePath.join(repo, file), now[i]));
  git("commit", "-q", "-am", "newer");
});

/** Installed copies that match git, unless `older` asks for the previous release. */
function installed({ older = false } = {}) {
  const base = NodeFS.mkdtempSync(NodePath.join(root, "places-"));
  const places = {
    repo,
    runner: NodePath.join(base, "runner"),
    tools: NodePath.join(base, "tools"),
    launcher: NodePath.join(base, "launcher"),
    units: NodePath.join(base, "units"),
  };
  copyFiles(NodePath.join(repo, RUNNER), places.runner, isModule);
  copyFiles(NodePath.join(repo, RUNNER, "lib"), NodePath.join(places.runner, "lib"), isModule);
  copyFiles(NodePath.join(repo, TOOLS), places.tools, (name) => name !== "README.md");
  for (const name of NodeFS.readdirSync(places.tools).filter((n) => n.endsWith(".sh")))
    NodeFS.chmodSync(NodePath.join(places.tools, name), 0o755);
  copyFiles(NodePath.join(repo, NODE), NodePath.join(places.launcher, NODE), isModule);
  copyFiles(
    NodePath.join(repo, NODE, "lib"),
    NodePath.join(places.launcher, NODE, "lib"),
    isModule,
  );
  const dropIns = NodePath.join(places.units, "hbots.service.d");
  NodeFS.mkdirSync(dropIns, { recursive: true });
  for (const [from, to] of [
    ["hbots-runtime-path.conf", "20-runtime-path.conf"],
    ["hbots-no-swap.conf", "50-no-swap.conf"],
    ["hbots-fast-recovery.conf", "80-fast-recovery.conf"],
  ])
    NodeFS.copyFileSync(NodePath.join(repo, UNITS, from), NodePath.join(dropIns, to));
  if (older) for (const file of targets(places)) append(file, note(file));
  const pins = NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(places.runner, "hbots-release.mjs"), "--write-pins"],
    {
      encoding: "utf8",
      env: { ...process.env, HBOTS_RELEASE_TEST: "1", HBOTS_RELEASE_TEST_TOOLS: places.tools },
    },
  );
  NodeAssert.equal(pins.status, 0, pins.stderr);
  return { ...places, backups: NodePath.join(base, "backups") };
}

const targets = (places) => [
  NodePath.join(places.runner, "lib/idle.mjs"),
  NodePath.join(places.tools, "heavy-job.sh"),
  NodePath.join(places.launcher, NODE, "lib/proc.mjs"),
];
const installer = (places, ...args) =>
  sh(process.execPath, [
    NodePath.join(LINUX, "release-install.mjs"),
    ...["repo", "runner", "tools", "launcher", "units", "backups"].flatMap((key) => [
      `--${key}`,
      places[key],
    ]),
    // Never the live glob: a real armed release must not decide a test.
    ...["--armed-units", "hbots-installtest-none-*.service"],
    ...args,
  ]);
const kinds = (places) =>
  findDrift(places).findings.map((f) => `${f.place}:${f.kind}:${NodePath.basename(f.target)}`);

/** Every file below the three places with its content and mode, to prove "exactly as before". */
function snapshot(places) {
  const out = {};
  for (const key of ["runner", "tools", "launcher"])
    for (const name of NodeFS.readdirSync(places[key], { recursive: true }).sort()) {
      const file = NodePath.join(places[key], name);
      const stat = NodeFS.statSync(file);
      if (stat.isFile()) out[`${key}/${name}`] = `${(stat.mode & 0o777).toString(8)} ${text(file)}`;
    }
  return out;
}

NodeTest.test("no drift when every place matches git", () => {
  NodeAssert.deepEqual(kinds(installed()), []);
});

for (const [index, place] of ["runner", "tools", "launcher"].entries()) {
  NodeTest.test(`drift in the ${place}: an older file and a local change are told apart`, () => {
    const places = installed();
    const file = targets(places)[index];
    const name = NodePath.basename(file);
    append(file, note(file));
    NodeAssert.ok(kinds(places).includes(`${place}:old:${name}`), kinds(places).join());
    append(file, "\n// edited by hand\n".replace("//", file.endsWith(".sh") ? "#" : "//"));
    NodeAssert.ok(kinds(places).includes(`${place}:local:${name}`), kinds(places).join());
    NodeFS.unlinkSync(file);
    NodeAssert.ok(kinds(places).includes(`${place}:missing:${name}`), kinds(places).join());
  });
}

NodeTest.test("drift: a stale pin, a leftover module and a changed drop-in are named", () => {
  const places = installed();
  const pins = NodePath.join(places.runner, "PINS.json");
  const json = JSON.parse(text(pins));
  json.files["lib/seal.mjs"] = "0".repeat(64);
  NodeFS.writeFileSync(pins, JSON.stringify(json));
  NodeFS.writeFileSync(NodePath.join(places.runner, "lib/gone.mjs"), "export {};\n");
  append(NodePath.join(places.units, "hbots.service.d/80-fast-recovery.conf"), "RestartSec=15\n");
  NodeAssert.deepEqual(kinds(places).sort(), [
    "runner:extra:gone.mjs",
    "runner:stale-pin:seal.mjs",
    "units:local:80-fast-recovery.conf",
  ]);
});

NodeTest.test(
  "install shows the diff first, then installs all three places; undo puts every byte back",
  () => {
    const places = installed({ older: true });
    NodeFS.writeFileSync(NodePath.join(places.runner, "lib/gone.mjs"), "export {};\n");
    NodeFS.unlinkSync(NodePath.join(places.tools, "hbots-release-livecheck.sh"));
    const before = snapshot(places);

    const shown = installer(places);
    NodeAssert.equal(shown.status, 0, shown.text);
    NodeAssert.match(shown.stdout, /runner: update .*idle\.mjs[\s\S]*\n-\/\/ older/);
    NodeAssert.match(shown.stdout, /Nothing was changed/);
    NodeAssert.deepEqual(snapshot(places), before);

    const applied = installer(places, "--apply");
    NodeAssert.equal(applied.status, 0, applied.text);
    NodeAssert.deepEqual(kinds(places), []);
    // A replaced script keeps its mode, a new one can be run.
    for (const name of ["heavy-job.sh", "hbots-release-livecheck.sh"])
      NodeAssert.equal(NodeFS.statSync(NodePath.join(places.tools, name)).mode & 0o777, 0o755);

    const undone = installer(places, "--undo");
    NodeAssert.equal(undone.status, 0, undone.text);
    NodeAssert.deepEqual(snapshot(places), before);
    NodeAssert.match(installer(places, "--undo").text, /No install to undo/);
  },
);

NodeTest.test("a change git never had is refused and kept, unless it is named", () => {
  const places = installed();
  const [, heavyJob] = targets(places);
  append(heavyJob, "\n# only here\n");
  const refused = installer(places, "--apply");
  NodeAssert.equal(refused.status, 1);
  NodeAssert.match(refused.stderr, /heavy-job\.sh holds changes git never had/);
  NodeAssert.match(text(heavyJob), /# only here/);
  NodeAssert.equal(NodeFS.existsSync(places.backups), false);
  const named = installer(places, "--apply", "--replace-local", "heavy-job.sh");
  NodeAssert.equal(named.status, 0, named.text);
  NodeAssert.doesNotMatch(text(heavyJob), /# only here/);
});

NodeTest.test("--only leaves the other places alone", () => {
  const places = installed({ older: true });
  const applied = installer(places, "--apply", "--only", "launcher");
  NodeAssert.equal(applied.status, 0, applied.text);
  NodeAssert.deepEqual(kinds(places), ["runner:old:idle.mjs", "tools:old:heavy-job.sh"]);
});

NodeTest.test("undo refuses when a file changed after the install", () => {
  const places = installed({ older: true });
  NodeAssert.equal(installer(places, "--apply").status, 0);
  append(targets(places)[1], "\n# later edit\n");
  const refused = installer(places, "--undo");
  NodeAssert.equal(refused.status, 1);
  NodeAssert.match(refused.stderr, /nothing was put back/);
  NodeAssert.doesNotMatch(text(targets(places)[0]), /\n\/\/ older\n/);
});

NodeTest.test("an install that fails half way is put back", () => {
  const places = installed({ older: true });
  const before = snapshot(places);
  // The launcher comes last; a read-only folder makes its first write fail.
  const lib = NodePath.join(places.launcher, NODE, "lib");
  NodeFS.chmodSync(lib, 0o555);
  const failed = installer(places, "--apply");
  NodeFS.chmodSync(lib, 0o755);
  NodeAssert.equal(failed.status, 1, failed.text);
  NodeAssert.deepEqual(snapshot(places), before);
});

NodeTest.test("an armed release blocks install and undo", (t) => {
  const places = installed({ older: true });
  const unit = `hbots-installtest-${process.pid}.service`;
  const started = sh("systemd-run", [
    "--user",
    "--quiet",
    "--collect",
    `--unit=${unit}`,
    "sleep",
    "60",
  ]);
  NodeAssert.equal(started.status, 0, started.text);
  t.after(() => sh("systemctl", ["--user", "stop", unit]));
  const before = snapshot(places);
  for (const args of [["--apply"], ["--undo"]]) {
    if (args[0] === "--undo")
      NodeAssert.match(installer(places, ...args).text, /No install to undo/);
    const blocked = installer(places, "--armed-units", unit, ...args);
    NodeAssert.equal(blocked.status, 1);
    if (args[0] === "--apply") NodeAssert.match(blocked.stderr, /A release is armed or running/);
  }
  NodeAssert.deepEqual(snapshot(places), before);
});
