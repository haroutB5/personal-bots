// After "ready": record the OK, arm the release runner, start the finisher, read the live record.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { readJson, sha256File, sleep } from "../../hbots-release/lib/util.mjs";
import { branchProblems, checkDrift, refuse } from "./checks.mjs";
import { finisher } from "./pipeline.mjs";
import { finisherArgs, liveRelease, runnerArgs } from "./release.mjs";
import { Stop, childEnv, keyOf, logged, must } from "./state.mjs";

/** The OK is for exactly these: anything else that ships needs a new one. */
const boundTo = (ready) => {
  const { version, release, mainSha, rollback, track, migrations, notes } = ready;
  return keyOf(version, release, mainSha, rollback, track, migrations, notes, ready.apk?.sha256);
};

const resultOf = (cfg, version) =>
  readJson(NodePath.join(cfg.run, `restart-${version}-result.json`));

export function recordOk(cfg, ship, given) {
  const { ready } = ship.state;
  if (!ready) throw new Stop("Nothing is ready: run hbots ship first.");
  if (given.by !== cfg.owner) throw new Stop(`Only ${cfg.owner} can give the OK (--by).`);
  if (!given.words?.trim()) throw new Stop("--words: what they wrote, word for word.");
  if (!given.where?.trim()) throw new Stop("--where: the chat or message that holds the OK.");
  if (given.release !== ready.release)
    throw new Stop(`--release must name the release that is ready: ${ready.release}.`);
  ship.state.ok = {
    by: given.by,
    words: given.words.trim(),
    where: given.where.trim(),
    at: new Date().toISOString(),
    release: ready.release,
    boundTo: boundTo(ready),
  };
  ship.save();
}

/** Why this release must not be armed now. The runner checks its own seal and guards again after this. */
function armProblems(cfg, ctx, ship) {
  const { ready, ok, steps } = ship.state;
  if (!ready) throw new Stop("Nothing is ready: run hbots ship first.");
  if (!ok) throw new Stop(`${ready.version} is ready, but there is no recorded OK. Not armed.`);
  if (ok.boundTo !== boundTo(ready))
    throw new Stop("What is ready changed after the OK. It needs a new OK.");
  if (ok.armedAt)
    throw new Stop(
      `This OK was used at ${ok.armedAt}, and the run ended as ${resultOf(cfg, ready.version)?.status}. Arming again needs a new OK.`,
    );
  const problems = branchProblems(cfg, ctx);
  if (ctx.release !== ready.release || ctx.mainSha !== ready.mainSha)
    problems.push(`The branch moved since the checks: ready was ${ready.mainSha.slice(0, 12)}.`);
  const live = liveRelease(cfg);
  if (live.release !== ready.rollback)
    problems.push(`${live.release} is live now, the checks ran against ${ready.rollback}.`);
  if (ready.apk && sha256File(ready.apk.file) !== ready.apk.sha256)
    problems.push(`${ready.apk.file} changed since the checks.`);
  checkDrift(cfg, ctx, { accepted: steps.drift.data.accepted });
  return problems;
}

const ACTIVE = ["waiting_for_idle", "backing_up", "activating", "smoking", "live_verified"];

/**
 * Arms with the recorded OK and starts the finisher. Safe to repeat: when the release is armed and
 * only the finisher did not start, it starts just that.
 */
export function arm(cfg, ctx, ship) {
  const { state, dir } = ship;
  const { ready, ok } = state;
  const env = childEnv(cfg, ctx.worktree);
  const finisherMissing =
    ok?.armedAt && !ok.finisherAt && ACTIVE.includes(resultOf(cfg, ready.version)?.status);
  if (!finisherMissing) {
    refuse("Not armed", armProblems(cfg, ctx, ship));
    const log = NodePath.join(dir, "arm.log");
    const launcher = NodePath.join(cfg.places.runner, "hbots-release-launch.mjs");
    const { text } = logged([cfg.node, launcher, ...runnerArgs(cfg, ready)], {
      log,
      cwd: dir,
      env,
    });
    const armed = /^ARMED .*/m.exec(text)?.[0];
    if (!armed)
      throw new Stop(`The release runner refused, log ${log}\n  ${text.trim().slice(-600)}`);
    ok.armedAt = new Date().toISOString();
    ship.save();
    console.log(armed);
  }
  try {
    const command = [...finisher(cfg), "--launch", ...finisherArgs(cfg, ready, dir)];
    must("The finisher", command, { log: NodePath.join(dir, "finish-launch.log"), cwd: dir, env });
  } catch (error) {
    throw new Stop(
      `${ready.version} IS ARMED, but its finisher did not start. Fix this, then: hbots ship go\n${error.message}`,
    );
  }
  ok.finisherAt = new Date().toISOString();
  ship.save();
}

/** The outcome in LIVE-RECORD.md, or null while there is none for this arming. */
export function liveRecord(cfg, ship) {
  const { ready, ok } = ship.state;
  const file = NodePath.join(ship.dir, "LIVE-RECORD.md");
  if (!ok?.armedAt || !NodeFS.existsSync(file)) return null;
  if (NodeFS.statSync(file).mtimeMs < Date.parse(ok.armedAt)) return null;
  const text = NodeFS.readFileSync(file, "utf8");
  if (!text.includes(ready.release)) return null;
  // The finisher writes line by line, and this is its last one: before that the record is half there.
  if (!/^- \*\*Finisher:\*\*.*\n/m.test(text)) return null;
  const outcome = /\*\*Outcome:\*\* `(\w+)`/.exec(text)?.[1];
  const pushed = /fast-forward pushed: yes/.test(text);
  const published =
    ready.track === "server-only" || /\*\*latest\.json published:\*\* yes/.test(text);
  return { file, outcome, ok: outcome === "live_verified" && pushed && published };
}

export function describeOutcome(ready, record) {
  if (record.ok) return `${ready.version} is live and recorded: ${record.file}`;
  if (record.outcome === "rolled_back")
    return `${ready.version} was rolled back to ${ready.rollbackVersion} (${ready.rollback}): ${record.file}`;
  return `${ready.version} ended as ${record.outcome}, look at ${record.file}`;
}

/** Waiting inside hbots itself would keep the server busy, so the release would never start. */
export function assertOutsideServer() {
  if (/\/hbots\.service/.test(NodeFS.readFileSync("/proc/self/cgroup", "utf8")))
    throw new Stop("--follow from a bot's own turn keeps hbots busy. Leave it out, use status.");
}

export async function follow(cfg, ship) {
  const end = Date.now() + cfg.followSeconds * 1000;
  let last = "";
  while (Date.now() < end) {
    const record = liveRecord(cfg, ship);
    if (record) return record;
    const status = resultOf(cfg, ship.state.ready.version)?.status ?? "";
    if (status !== last) console.log(`release runner: ${status}`);
    last = status;
    await sleep(cfg.pollMs);
  }
  throw new Stop("No live record yet. See hbots ship status.");
}
