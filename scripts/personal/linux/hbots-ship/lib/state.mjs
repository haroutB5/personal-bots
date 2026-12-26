// The ship folder of one version: what passed, its logs, the OK, and one ship command at a time.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { atomicWrite, errMsg, readJson, round1 } from "../../hbots-release/lib/util.mjs";

/** A reason to stop that the reader can act on. Everything else is a bug and keeps its stack. */
export class Stop extends Error {}

export const keyOf = (...parts) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

export function openShip(cfg, version) {
  const qa = NodePath.join(cfg.qaRoot, `hbots-ship-${version}`);
  // The finisher gets this folder as its --qa-dir, so LIVE-RECORD.md lands here too.
  const dir = NodePath.join(qa, "ship");
  const file = NodePath.join(dir, "state.json");
  const state = readJson(file) ?? { schema: 1, version, steps: {} };
  const save = () => atomicWrite(file, `${JSON.stringify(state, null, 2)}\n`);

  /** Another ship command for this version would write the same files. */
  function lock() {
    NodeFS.mkdirSync(dir, { recursive: true });
    const lockFile = NodePath.join(dir, "lock");
    const holder = Number(readJson(lockFile)?.pid);
    if (holder && holder !== process.pid && alive(holder))
      throw new Stop(`Another ship command for ${version} is running (pid ${holder}).`);
    NodeFS.rmSync(lockFile, { force: true });
    try {
      NodeFS.writeFileSync(lockFile, JSON.stringify({ pid: process.pid }), { flag: "wx" });
    } catch {
      throw new Stop(`Another ship command for ${version} just started.`);
    }
    process.once("exit", () => NodeFS.rmSync(lockFile, { force: true }));
  }

  /**
   * Runs one step and keeps its result. `key` names everything the result depends on: a step that
   * passed with the same key is not run again, unless `still` says its result is gone. A step
   * without a key runs every time.
   */
  function step(name, { key, still = () => true }, body) {
    const before = state.steps[name];
    if (key && before?.ok && before.key === key && still(before.data)) {
      console.log(`${name.padEnd(12)} passed before (${before.seconds} s), not repeated`);
      return before.data;
    }
    const started = Date.now();
    const finish = (fields) => {
      state.steps[name] = {
        ...fields,
        key,
        at: new Date().toISOString(),
        seconds: round1((Date.now() - started) / 1000),
      };
      save();
      return state.steps[name].seconds;
    };
    console.log(`${name.padEnd(12)} ...`);
    try {
      const data = body(NodePath.join(dir, `${name}.log`)) ?? {};
      const seconds = finish({ ok: true, data });
      console.log(`${name.padEnd(12)} ok, ${seconds} s${data.note ? `: ${data.note}` : ""}`);
      return data;
    } catch (error) {
      console.log(`${name.padEnd(12)} FAILED, ${finish({ ok: false, error: errMsg(error) })} s`);
      throw error;
    }
  }

  return { qa, dir, state, save, lock, step };
}

/** { name: value } as command line options. */
export const flags = (options) =>
  Object.entries(options).flatMap(([name, value]) => [`--${name}`, String(value)]);

/** The environment a build or gate gets: no saved secrets, no NODE_ENV, the pinned node first. */
export function childEnv(cfg, worktree, extra = {}) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith("PB_SECRET_")) delete env[name];
  delete env.NODE_ENV;
  delete env.GATE_TIER;
  env.PATH = [
    NodePath.dirname(cfg.node),
    cfg.pnpmDir,
    NodePath.join(worktree, "node_modules/.bin"),
    env.PATH,
  ].join(":");
  return { ...env, ...extra };
}

/** Runs a command with its output in `log`. Returns { code, text }. */
export function logged(command, { log, cwd, env }) {
  const [name, ...args] = command;
  NodeFS.writeFileSync(log, `$ ${command.join(" ")}\n`);
  const fd = NodeFS.openSync(log, "a");
  const result = NodeChildProcess.spawnSync(name, args, {
    cwd,
    env,
    stdio: ["ignore", fd, fd],
    timeout: 6 * 3600_000,
  });
  NodeFS.closeSync(fd);
  if (result.error) NodeFS.appendFileSync(log, `${result.error.message}\n`);
  return { code: result.status ?? 128, text: NodeFS.readFileSync(log, "utf8") };
}

/** Same, but a failure stops the ship and shows the end of the log. */
export function must(what, command, options) {
  const { code, text } = logged(command, options);
  if (code === 0) return text;
  const end = text.trimEnd().split("\n").slice(-12).join("\n  ");
  throw new Stop(`${what} failed (exit ${code}), log ${options.log}\n  ${end}`);
}
