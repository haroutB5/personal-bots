// A whole release in a throwaway world: a trunk checkout with a local origin, a release worktree,
// installed copies of the release tools and a running fixture server. The build, the gates and the
// rehearsal are stand-ins; the runner, the launcher, the finisher and git are the real ones.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { flags } from "../../hbots-ship/lib/state.mjs";
import { DROP_INS, filePairs } from "../../release-drift.mjs";
import { HERE, makeEnv, sh } from "./env.mjs";

const REPO = NodePath.resolve(HERE, "../../../../..");
const SHIP = NodePath.join(REPO, "scripts/personal/linux/hbots-ship/ship.mjs");
const TOOL_DIRS = [
  "scripts/personal/linux/hbots-release",
  "scripts/personal/linux/hbots-release/lib",
  "scripts/personal/linux/dev-team-tools",
  "scripts/personal/linux/systemd",
  "scripts/personal/node",
  "scripts/personal/node/lib",
];

const write = (file, text, mode) => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text, { mode });
  return file;
};

export async function makeShip(t) {
  const env = await makeEnv({ constants: { STABLE_SECONDS: 2 } });
  t.after(() => env.stop());
  const { tmp, home, repo } = env;
  const at = (...parts) => NodePath.join(tmp, ...parts);
  const git = (dir, ...args) => {
    const result = sh("git", ["-C", dir, ...args]);
    NodeAssert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };

  // Trunk: the fixture's baseline plus the release tools, pushed to a local origin.
  git(repo, "config", "user.name", "fixture");
  git(repo, "config", "user.email", "fixture@example.invalid");
  git(repo, "checkout", "-q", "-B", "trunk", env.rollbackFull);
  for (const dir of TOOL_DIRS)
    for (const entry of NodeFS.readdirSync(NodePath.join(REPO, dir), { withFileTypes: true }))
      if (entry.isFile())
        write(
          NodePath.join(repo, dir, entry.name),
          NodeFS.readFileSync(NodePath.join(REPO, dir, entry.name)),
        );
  write(NodePath.join(repo, "apps/hbots-mobile/package.json"), '{ "name": "mobile" }\n');
  write(NodePath.join(repo, "scripts/personal/app-version.txt"), `${env.baselineVersion}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "trunk");
  sh("git", ["init", "-q", "--bare", "-b", "trunk", at("origin.git")]);
  git(repo, "remote", "add", "origin", at("origin.git"));
  git(repo, "push", "-q", "origin", "trunk");
  env.rollbackFull = git(repo, "rev-parse", "HEAD");
  env.rollback = env.rollbackFull.slice(0, 12);

  // The release: a server change and the new version, in its own worktree.
  const worktree = at("wt");
  git(repo, "worktree", "add", "-q", "-b", "release/9.9.1", worktree);
  write(NodePath.join(worktree, "scripts/personal/app-version.txt"), `${env.targetVersion}\n`);
  write(NodePath.join(worktree, "apps/server/src/personal/tasks/note.ts"), "export const n = 1;\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", "feat: a note");
  env.mainSha = git(worktree, "rev-parse", "HEAD");
  env.release = env.mainSha.slice(0, 12);
  env.makeRelease(env.rollback, env.baselineVersion);
  NodeFS.writeFileSync(NodePath.join(home, "releases/current.txt"), `${env.rollback}\n`);
  env.start();

  // The installed copies of the release tools.
  const places = {
    runner: at("installed/runner"),
    tools: at("installed/tools"),
    launcher: at("installed/launcher"),
    units: at("installed/units"),
  };
  for (const pair of filePairs({ ...places, repo }))
    write(
      pair.target,
      NodeFS.readFileSync(pair.source),
      pair.target.endsWith(".sh") ? 0o755 : 0o644,
    );
  for (const [name, target] of Object.entries(DROP_INS))
    write(
      NodePath.join(places.units, target),
      NodeFS.readFileSync(NodePath.join(repo, "scripts/personal/linux/systemd", name)),
    );
  // What the build and the gates would leave behind, made now and put in place by the stand-ins.
  const built = env.target();
  NodeFS.renameSync(NodePath.join(built, "gate-evidence.json"), at("evidence.json"));
  NodeFS.renameSync(built, at("built"));
  const calls = at("calls");
  const standIn = (name, body) => [
    "bash",
    write(at(`${name}.sh`), `set -eu\necho ${name} >> ${calls}\n${body}`),
  ];
  const notes = NodePath.join(worktree, "docs/releases/HANDOFF-991.md");
  const commands = {
    stage: standIn("stage", `cp -a ${at("built")} ${built}`),
    gates: standIn(
      "gates",
      `cp ${at("evidence.json")} ${built}/gate-evidence.json
[[ -e ${at("gates-red")} ]] && result=FAIL || result=PASS
json=$(sha256sum ${at("evidence.json")} | cut -c1-64)
mkdir -p ${NodePath.dirname(notes)}
cat > ${notes} <<EOF
# HANDOFF 9.9.1

## Gate evidence

<!-- gate-evidence:begin sha=${env.mainSha} release=${env.release} json-sha256=$json result=$result -->
all gates
<!-- gate-evidence:end -->
EOF
[[ $result == PASS ]]`,
    ),
    rehearse: standIn("rehearse", `echo 'REHEARSAL {"ok":true}'`),
    packages: standIn(
      "packages",
      `cat ${at("damage")} 2>/dev/null || true; for name; do echo "$name: 9 total files, 0 altered files"; done`,
    ),
    finisher: [
      "bash",
      write(
        at("finisher.sh"),
        `# The finisher's unit gets no environment from its caller, so a throwaway one is started here.
export HOME=${tmp} HBOTS_FINISH_TOOLS=${places.tools} HBOTS_FINISH_RUN_DIR=${home}/run HBOTS_FINISH_LOG_DIR=${home}/logs
export HBOTS_FINISH_URL=http://127.0.0.1:${env.port} HBOTS_SLOT_ROOT=${tmp}/slots HBOTS_SLOT_STATE=${tmp}/slots
[[ $1 == --launch ]] || exec bash ${places.tools}/hbots-release-finish.sh "$@"
shift
names=(HOME "\${!HBOTS_FINISH_@}" "\${!HBOTS_SLOT_@}")
exec systemd-run --user --quiet --collect --unit=${env.runnerPrefix}-finish "\${names[@]/#/--setenv=}" \\
  bash ${places.tools}/hbots-release-finish.sh --run "$@"
`,
      ),
    ],
  };

  const pins = sh(env.node, [NodePath.join(places.runner, "hbots-release.mjs"), "--write-pins"], {
    env: {
      ...env.processEnv(),
      HBOTS_RELEASE_TEST_TOOLS: places.tools,
      HBOTS_RELEASE_TEST_PINS: NodePath.join(places.runner, "PINS.json"),
    },
  });
  NodeAssert.equal(pins.status, 0, pins.stderr);
  env.writePins();

  const config = {
    repo,
    trunk: "trunk",
    places,
    commands,
    node: env.node,
    releases: NodePath.join(home, "releases"),
    run: NodePath.join(home, "run"),
    qaRoot: at("qa"),
    tools: env.tools,
    notifyThread: env.thread,
    armedUnits: `${env.runnerPrefix}-run-*`,
    minFreeGb: 0,
    tmpMb: 1,
    pollMs: 500,
    followSeconds: 180,
    runnerArgs: flags({
      "app-sheet": env.sheet,
      "app-history": env.history,
      "stable-seconds": 2,
    }),
    finisherArgs: [
      ...flags({ repo, trunk: "trunk", out: tmp, node: env.node, "timeout-sec": 180 }),
      "--no-livecheck",
    ],
  };
  write(at("ship.json"), JSON.stringify(config));

  // Not the sync form: the tests of a file run side by side.
  const ship = (...args) =>
    new Promise((done) => {
      const options = {
        cwd: NodeFS.existsSync(worktree) ? worktree : tmp,
        env: { ...env.processEnv(), HBOTS_SHIP_TEST: "1", HBOTS_SHIP_CONFIG: at("ship.json") },
      };
      NodeChildProcess.execFile(env.node, [SHIP, ...args], options, (error, stdout, stderr) =>
        done({ status: error ? error.code : 0, text: stdout + stderr }),
      );
    });
  return {
    env,
    at,
    git,
    worktree,
    places,
    ship,
    built,
    dir: at("qa/hbots-ship-9.9.1/ship"),
    calls: () => NodeFS.readFileSync(calls, "utf8").trim().split("\n"),
    ok: (...extra) =>
      ship("ok", "--by", "Harout", "--words", "ship it", "--where", "chat", ...extra),
    current: () => NodeFS.readFileSync(NodePath.join(home, "releases/current.txt"), "utf8").trim(),
    armed: () => NodeFS.existsSync(NodePath.join(home, "run/restart-9.9.1-result.json")),
    originTrunk: () => git(at("origin.git"), "rev-parse", "trunk"),
  };
}
