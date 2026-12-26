#!/usr/bin/env node
// hbots ship: from a release branch to the live record. See README.md.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import { run } from "../hbots-release/lib/util.mjs";
import {
  arm,
  assertOutsideServer,
  describeOutcome,
  follow,
  liveRecord,
  recordOk,
} from "./lib/arm.mjs";
import { shipConfig } from "./lib/config.mjs";
import { prepareShip } from "./lib/pipeline.mjs";
import { shipContext } from "./lib/release.mjs";
import { Stop, openShip } from "./lib/state.mjs";

const HELP = `hbots ship: one release, from its worktree to the live record

  hbots ship --notes TEXT       build, gate, rehearse and check, then stop at "ready". Run it again
                                after a failure: what passed is not repeated.
  hbots ship ok --by Harout --release SHA --words "..." --where CHAT
                                record the OK, arm the release and start the finisher
  hbots ship go                 arm again with the recorded OK, when arming was refused
  hbots ship status             what passed, what is armed, how it ended

Options
  --worktree DIR        the release worktree (default: this folder's)
  --version X.Y.Z       with status: which release (its worktree is gone once it is live)
  --android-text TEXT   the phone app's line in apps/hbots-android.md (default: the notes)
  --handoff-file FILE   the release notes to commit (default: the committed ones, or a generated page)
  --check NAME=COMMAND  one more check that must pass, for example the emulator flows (repeatable)
  --allow-drift REASON  ship although the installed tools differ from trunk
  --notify-thread ID    the chat that gets the release notice
  --follow              with ok or go: wait for the live record (not from a bot's own turn)
`;

function parseChecks(entries) {
  return Object.fromEntries(
    entries.map((entry) => {
      const at = entry.indexOf("=");
      const name = entry.slice(0, at);
      if (at < 1 || !/^[a-z0-9-]+$/.test(name)) throw new Stop(`--check "${entry}": NAME=COMMAND`);
      return [name, entry.slice(at + 1)];
    }),
  );
}

function printReady(ready) {
  console.log(`
READY: hbots ${ready.version}, nothing is armed
  release     ${ready.release}, notes commit ${ready.mainSha}
  rollback    ${ready.rollbackVersion} (${ready.rollback})
  migrations  ${ready.migrations.before} -> ${ready.migrations.after}
  phone app   ${ready.apk ? ready.apk.sha256 : "unchanged, no new app"}
  notes       ${ready.notes.replaceAll("\n", "\n              ")}

When Harout says OK:
  hbots ship ok --by Harout --release ${ready.release} --words "<their words>" --where "<chat>"`);
}

function printStatus(cfg, ship) {
  const { steps, ready, ok } = ship.state;
  for (const [name, entry] of Object.entries(steps))
    console.log(
      `${name.padEnd(12)} ${entry.ok ? "ok    " : "FAILED"} ${entry.at} ${entry.seconds} s ${entry.error ?? entry.data?.note ?? ""}`,
    );
  console.log(
    ready ? `ready        ${ready.release}, rollback ${ready.rollbackVersion}` : "not ready",
  );
  if (ok) console.log(`OK           by ${ok.by} at ${ok.at}, "${ok.words}" (${ok.where})`);
  if (ok?.armedAt) console.log(`armed        ${ok.armedAt}`);
  const record = liveRecord(cfg, ship);
  if (record) console.log(describeOutcome(ready, record));
}

function toolsHint(ready) {
  const count = ready.installAfter.length;
  if (count)
    console.log(
      `This release changes ${count} release tool files. Once it is live: node scripts/personal/linux/release-install.mjs`,
    );
}

export async function main(argv) {
  const { values, positionals } = NodeUtil.parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      worktree: { type: "string" },
      version: { type: "string" },
      notes: { type: "string" },
      "android-text": { type: "string" },
      "handoff-file": { type: "string" },
      check: { type: "string", multiple: true, default: [] },
      "allow-drift": { type: "string" },
      "notify-thread": { type: "string" },
      by: { type: "string" },
      words: { type: "string" },
      where: { type: "string" },
      release: { type: "string" },
      follow: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  const [command = "prepare", ...rest] = positionals;
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (rest.length || !["prepare", "ok", "go", "status"].includes(command))
    throw new Stop(`Unknown command "${positionals.join(" ")}". See hbots ship --help.`);
  const cfg = shipConfig();
  if (cfg.test) console.log("TEST CONFIG: this is not a real release");
  if (command === "status" && values.version) {
    printStatus(cfg, openShip(cfg, values.version));
    return 0;
  }
  const top = run("git", ["-C", values.worktree ?? ".", "rev-parse", "--show-toplevel"]);
  if (top.code !== 0) throw new Stop("Run this in the release worktree, or name it: --worktree");
  const ctx = shipContext(cfg, NodeFS.realpathSync(top.out));
  const ship = openShip(cfg, ctx.version);

  if (command === "status") {
    printStatus(cfg, ship);
    return 0;
  }
  ship.lock();
  if (command === "prepare") {
    const ready = await prepareShip(cfg, ctx, ship, {
      notes: values.notes,
      androidText: values["android-text"],
      handoffFile: values["handoff-file"],
      checks: parseChecks(values.check),
      allowDrift: values["allow-drift"],
      notifyThread: values["notify-thread"],
    });
    printReady(ready);
    toolsHint(ready);
    return 0;
  }
  if (values.follow) assertOutsideServer();
  if (command === "ok") recordOk(cfg, ship, values);
  arm(cfg, ctx, ship);
  const { ready } = ship.state;
  console.log(
    `${ready.version} waits for hbots to be idle, then goes live. If it fails it goes back to ${ready.rollbackVersion}.
The finisher writes ${NodePath.join(ship.dir, "LIVE-RECORD.md")}`,
  );
  toolsHint(ready);
  if (!values.follow) return 0;
  const record = await follow(cfg, ship);
  console.log(describeOutcome(ready, record));
  return record.ok ? 0 : 1;
}

export async function cli(argv) {
  try {
    process.exitCode = await main(argv);
  } catch (error) {
    if (!(error instanceof Stop) && !String(error.code).startsWith("ERR_PARSE_ARGS")) throw error;
    console.error(`STOPPED: ${error.message}`);
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  NodeFS.realpathSync(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
)
  await cli(process.argv.slice(2));
