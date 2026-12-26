// Where `hbots ship` finds things. The defaults are the real places. Tests replace single values with
// a JSON file: HBOTS_SHIP_TEST=1 and HBOTS_SHIP_CONFIG=<file>. The file is ignored without the first.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  DEFAULT_HOME,
  DEFAULT_REPO,
  DEFAULT_TOOLS,
  PINNED_NODE,
} from "../../hbots-release/lib/config.mjs";
import { LIVE } from "../../release-drift.mjs";

const DEV_TEAM = NodePath.dirname(DEFAULT_TOOLS);

export function shipConfig(env = process.env) {
  const defaults = {
    /** The checkout that follows trunk. The finisher fast-forwards and pushes it; ship only reads it. */
    repo: DEFAULT_REPO,
    trunk: "personal-bots/main",
    releases: NodePath.join(DEFAULT_HOME, "releases"),
    run: NodePath.join(DEFAULT_HOME, "run"),
    tools: DEFAULT_TOOLS,
    /** The installed copies: the runner ship drives, and the places the drift check compares. */
    places: LIVE,
    qaRoot: NodePath.join(DEV_TEAM, "qa"),
    node: PINNED_NODE,
    pnpmDir: NodePath.join(NodeOS.homedir(), ".local/share/mise/installs/pnpm/11.10.0"),
    liveDb: NodePath.join(DEFAULT_HOME, "dev/userdata/statev2.sqlite"),
    snapDir: NodePath.join(DEFAULT_HOME, "qa/hbots-sync-snap"),
    /** The chat that gets the release notice. */
    notifyThread: "759552c5-0b8c-4680-8cc6-5c7487c8081e",
    /** Whose OK arms a release. */
    owner: "Harout",
    armedUnits: "hbots-release-run-*.service",
    minFreeGb: 25,
    tmpMb: 256,
    gateCpuBudget: 5,
    /** System packages the build, the server and the release itself run on. */
    packages: [
      ...["systemd", "systemd-libs", "glibc", "gcc-libs", "bash", "coreutils", "util-linux"],
      ...["git", "tar", "openssl", "zlib", "btrfs-progs"],
    ],
    /** Command prefixes a test can replace; null means the real tool. */
    commands: { stage: null, gates: null, rehearse: null, packages: null, finisher: null },
    /** Extra options for the release runner and for the finisher. */
    runnerArgs: [],
    finisherArgs: [],
    followSeconds: 5 * 3600,
    pollMs: 5000,
    test: false,
  };
  if (env.HBOTS_SHIP_TEST !== "1") return defaults;
  const given = JSON.parse(NodeFS.readFileSync(env.HBOTS_SHIP_CONFIG, "utf8"));
  return {
    ...defaults,
    ...given,
    commands: { ...defaults.commands, ...given.commands },
    test: true,
  };
}
