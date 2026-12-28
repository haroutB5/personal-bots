// From a branch to "ready for the OK". Nothing here arms a release or restarts anything.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { artifactNames, loadConfig } from "../../hbots-release/lib/config.mjs";
import { readJson, sha256File } from "../../hbots-release/lib/util.mjs";
import { APP_BUILD_AFTER } from "../../hbots-upstream-sync/lib/appBuild.mjs";
import { carriedEvidence } from "../../hbots-upstream-sync/lib/notes.mjs";
import {
  branchProblems,
  checkDrift,
  checkPackages,
  hashRelease,
  machineProblems,
  refuse,
  rereadRelease,
} from "./checks.mjs";
import {
  commitNotes,
  finisherArgs,
  liveRelease,
  migrations,
  restoreNotes,
  runnerArgs,
  trackOf,
  versionOf,
} from "./release.mjs";
import { Stop, childEnv, flags, keyOf, logged, must } from "./state.mjs";

const HERE = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const APK_SCRIPT = NodePath.join(HERE, "../apk-arm64.sh");
const REHEARSE = NodePath.join(HERE, "../../hbots-upstream-sync/rehearse.mjs");

export const tool = (cfg, name) => NodePath.join(cfg.tools, name);
export const finisher = (cfg) =>
  cfg.commands.finisher ?? [
    ..."systemd-run --user --wait --pipe --collect --quiet bash".split(" "),
    tool(cfg, "hbots-release-finish.sh"),
  ];

function stage(cfg, ctx, dir) {
  return (log) => {
    const command = cfg.commands.stage ?? ["bash", tool(cfg, "build.sh")];
    must("The build", [...command, ctx.worktree], {
      log,
      cwd: ctx.worktree,
      env: childEnv(cfg, ctx.worktree),
    });
    const built = versionOf(cfg, ctx.release);
    refuse(
      `The staged release ${ctx.release} cannot ship`,
      Object.entries({
        version: ctx.version,
        release: ctx.release,
        dirty: "false",
        externals: "copied",
      })
        .filter(([field, want]) => built[field] !== want)
        .map(([field, want]) => `VERSION says ${field}=${built[field]}, expected ${want}`),
    );
    const web = readJson(NodePath.join(dir, "web-build.json"))?.builtBy;
    return {
      hashes: hashRelease(cfg, dir),
      note: web && web !== ctx.release ? `web client reused from ${web}` : "",
    };
  };
}

/** Evidence that passed for exactly the gate-evidence.json on disk, as the notes carry it. */
function passedEvidence(cfg, ctx) {
  const file = NodePath.join(cfg.releases, ctx.release, "gate-evidence.json");
  const notes = NodePath.join(ctx.worktree, ctx.handoff);
  if (!NodeFS.existsSync(file) || !NodeFS.existsSync(notes)) return null;
  const sha256 = sha256File(file);
  const carried = carriedEvidence(NodeFS.readFileSync(notes, "utf8"), ctx.release);
  return carried?.includes(`json-sha256=${sha256} `) ? sha256 : null;
}

function gates(cfg, ctx, live, track, apkFile) {
  return (log) => {
    // On the notes commit the gates have run already; they refuse any commit but the staged one.
    if (!ctx.mainSha) {
      restoreNotes(ctx);
      const command = cfg.commands.gates ?? [cfg.node, tool(cfg, "gate-evidence.mjs")];
      const build = ["bash", APK_SCRIPT, tool(cfg, "heavy-job.sh"), ctx.worktree, apkFile];
      must(
        "The gates",
        [
          ...command,
          ...flags({
            version: ctx.version,
            release: ctx.release,
            "repo-root": ctx.worktree,
            "gates-json": "scripts/personal/node/gates-linux.scoped.json",
          }),
        ],
        {
          log,
          cwd: ctx.worktree,
          env: childEnv(cfg, ctx.worktree, {
            GATE_CPU_BUDGET: String(cfg.gateCpuBudget),
            ...(track === "server-only"
              ? {}
              : {
                  GATE_ANDROID_BUILD: build.map((part) => `'${part}'`).join(" "),
                  GATE_ANDROID_BUILD_AFTER: APP_BUILD_AFTER,
                }),
          }),
        },
      );
    }
    const evidence = passedEvidence(cfg, ctx);
    if (!evidence) throw new Stop(`No passing gate evidence for ${ctx.release}, see ${log}`);
    const { gateScope } = readJson(NodePath.join(cfg.releases, ctx.release, "gate-evidence.json"));
    if (gateScope?.baseSha && !gateScope.baseSha.startsWith(live.release))
      throw new Stop(
        `The gates compared ${ctx.release} with ${gateScope.baseSha.slice(0, 12)}, but ${live.release} is live now. Ship a new commit.`,
      );
    if (track === "server-only") return { evidence };
    if (!NodeFS.existsSync(apkFile)) throw new Stop(`The gates left no app at ${apkFile}`);
    return { evidence, apk: { file: apkFile, sha256: sha256File(apkFile) } };
  };
}

function rehearse(cfg, ctx, live, levels) {
  return (log) => {
    const command = cfg.commands.rehearse ?? [
      "bash",
      tool(cfg, "heavy-job.sh"),
      ...flags({
        label: `hbots ship rehearsal ${ctx.version}`,
        "work-dir": ctx.worktree,
        "wait-seconds": 10_800,
      }),
      "--",
      cfg.node,
      "--disable-warning=ExperimentalWarning",
      REHEARSE,
    ];
    const { text } = logged(
      [
        ...command,
        ...flags({
          worktree: ctx.worktree,
          "new-release": ctx.release,
          "old-release": live.release,
          "live-db": cfg.liveDb,
          "snap-dir": cfg.snapDir,
          "releases-dir": cfg.releases,
          expect: levels.after,
        }),
      ],
      { log, cwd: ctx.worktree, env: childEnv(cfg, ctx.worktree) },
    );
    const line = text.split("\n").findLast((entry) => entry.startsWith("REHEARSAL "));
    const result = line ? JSON.parse(line.slice("REHEARSAL ".length)) : { error: "no result" };
    if (!result.ok)
      throw new Stop(
        `The migration rehearsal failed: ${result.error ?? result.problems?.join("; ")}, log ${log}`,
      );
    return { note: `migrations ${levels.before} -> ${levels.after}, and back` };
  };
}

/** A tools copy of an earlier candidate of this version is renamed, never deleted: --prepare refuses it. */
function setAsideOldTools(ready) {
  const release = loadConfig();
  const names = artifactNames(release, { version: ready.version, prepare: true });
  const seal = readJson(names.seal);
  if (!NodeFS.existsSync(names.tools) || seal?.mainSha === ready.mainSha) return;
  NodeFS.renameSync(names.tools, `${names.tools}.stale-${Date.now()}`);
}

/** The release runner's own prepare, guards and dry run, then the finisher's check. */
function runnerSteps(cfg, ready, ship) {
  const runner = (name) => [cfg.node, NodePath.join(cfg.places.runner, name)];
  const options = (log) => ({
    log,
    cwd: ship.dir,
    env: childEnv(cfg, ready.worktree),
  });
  const args = runnerArgs(cfg, ready);
  ship.step("prepare", {}, (log) => {
    setAsideOldTools(ready);
    must("Prepare", [...runner("hbots-release.mjs"), "--prepare", ...args], options(log));
  });
  for (const mode of ["guards-only", "dry-run"])
    ship.step(mode, {}, (log) => {
      must(mode, [...runner("hbots-release-launch.mjs"), `--${mode}`, ...args], options(log));
    });
  ship.step("finisher", {}, (log) => {
    must(
      "The finisher's check",
      [...finisher(cfg), "--check", ...finisherArgs(cfg, ready, ship.dir)],
      options(log),
    );
  });
}

/** Everything up to the OK. Returns what the OK will be about. */
export async function prepareShip(cfg, ctx, ship, options) {
  const { state, step } = ship;
  // Text and extra checks given once count for every later run of this version.
  state.notes = options.notes ?? state.notes;
  state.androidText = options.androidText ?? state.androidText;
  state.checks = { ...state.checks, ...options.checks };
  const { notes } = state;
  if (!notes?.trim()) throw new Stop("Say what changes for the reader: --notes TEXT");
  if (notes.length > 500 || notes.split("\n").length > 8)
    throw new Stop("--notes: at most 500 characters and 8 lines, the phone shows no more.");

  const live = liveRelease(cfg);
  const dir = NodePath.join(cfg.releases, ctx.release);
  step("preflight", {}, () => {
    refuse("Not ready to ship", [...branchProblems(cfg, ctx), ...machineProblems(cfg, ctx)]);
    return { note: `${ctx.version} from ${ctx.release}, live is ${live.version} ${live.release}` };
  });
  // Only now: a release that is armed keeps what its finisher needs.
  delete state.ready;
  ship.save();
  const drift = step("drift", {}, () => {
    const { accepted, toInstall } = checkDrift(cfg, ctx, { reason: options.allowDrift });
    const reason = accepted.length ? options.allowDrift : undefined;
    const note = accepted.length
      ? `${accepted.length} differences accepted: ${reason}`
      : "installed tools match trunk";
    return { accepted, toInstall, reason, note };
  });
  step("packages", {}, (log) => checkPackages(cfg, log));

  const staged = step(
    "stage",
    { key: keyOf(ctx.release), still: () => NodeFS.existsSync(NodePath.join(dir, "dist/bin.mjs")) },
    stage(cfg, ctx, dir),
  );
  const { track } = await trackOf(ctx, live);
  const levels = migrations(ctx, live);
  const apkFile = NodePath.join(ship.qa, `hbots-${ctx.version}-arm64-release.apk`);
  const gated = step(
    "gates",
    {
      key: keyOf(ctx.release, live.release, track),
      still: (data) =>
        passedEvidence(cfg, ctx) === data.evidence &&
        (!data.apk ||
          (NodeFS.existsSync(data.apk.file) && sha256File(data.apk.file) === data.apk.sha256)),
    },
    gates(cfg, ctx, live, track, apkFile),
  );
  step(
    "rehearsal",
    { key: keyOf(ctx.release, live.release, levels) },
    rehearse(cfg, ctx, live, levels),
  );
  for (const [name, command] of Object.entries(state.checks))
    step(`check-${name}`, { key: keyOf(ctx.release, command) }, (log) => {
      const env = { SHIP_VERSION: ctx.version, SHIP_RELEASE: ctx.release, SHIP_DIR: ship.qa };
      must(`Check ${name}`, ["bash", "-c", command], {
        log,
        cwd: ctx.worktree,
        env: childEnv(cfg, ctx.worktree, env),
      });
    });
  const { mainSha } = step("notes", {}, () => {
    const facts = { live, levels, track, notes };
    return { mainSha: commitNotes(ctx, facts, options.handoffFile) };
  });
  step("reread", {}, () => rereadRelease(cfg, dir, staged.hashes));

  const ready = {
    version: ctx.version,
    release: ctx.release,
    mainSha,
    rollback: live.release,
    rollbackVersion: live.version,
    worktree: ctx.worktree,
    migrations: levels,
    track,
    notes,
    androidText: state.androidText ?? "",
    apk: gated.apk ?? null,
    notifyThread: options.notifyThread ?? cfg.notifyThread,
    installAfter: drift.toInstall,
  };
  runnerSteps(cfg, ready, ship);
  state.ready = { ...ready, at: new Date().toISOString() };
  ship.save();
  return state.ready;
}
