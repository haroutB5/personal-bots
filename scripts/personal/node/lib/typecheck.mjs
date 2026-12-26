// Lean typecheck: run a package's tsc with one checker so the peak RAM stays bounded.
//
// The server program (3,000 files, 3.1M types) peaks at 6.3-6.9 GiB with tsc 7's
// default 4 checkers. Checked in shards of tsconfig.typecheck-*.json, one at a
// time, with one checker and GOGC=25, each shard stays under 2.6 GiB (Optimizer,
// 26 Oct, qa/build-diet-20261026). The shards must list exactly the files of the
// package's tsconfig.json; checkCoverage proves that on every run.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";

export const SHARD_PREFIX = "tsconfig.typecheck-";

export function findShards(dir) {
  return NodeFS.readdirSync(dir)
    .filter((f) => f.startsWith(SHARD_PREFIX) && f.endsWith(".json"))
    .sort();
}

// Lean is the default: the package's own tsconfig.json as one program, one checker, with
// incremental state so an unchanged tree checks in seconds. HBOTS_TYPECHECK=shards runs the
// tsconfig.typecheck-*.json shards one at a time (lower peak RAM, about 5x the CPU: shared
// sources are checked once per shard). HBOTS_TYPECHECK=full is the old single `tsc --noEmit`.
export const BUILD_INFO = "tsconfig.typecheck-all.tsbuildinfo";

export function leanSettings(env) {
  const mode = (env.HBOTS_TYPECHECK ?? "lean").trim().toLowerCase();
  if (mode === "full") return { lean: false, sharded: false, env: {}, args: [] };
  if (mode !== "lean" && mode !== "shards")
    throw new Error(`HBOTS_TYPECHECK must be lean, shards or full, got "${mode}"`);
  const checkers = (env.HBOTS_TYPECHECK_CHECKERS ?? "1").trim();
  if (!/^[1-9][0-9]?$/.test(checkers)) throw new Error("HBOTS_TYPECHECK_CHECKERS must be 1-99");
  const sharded = mode === "shards";
  return {
    lean: true,
    sharded,
    // A caller's own GOGC wins (Go reads it at start-up).
    env: sharded && !env.GOGC ? { GOGC: "25" } : {},
    args: ["--checkers", checkers],
  };
}

// A fresh install hoists the TypeScript apps/marketing ranges on (6.0.3) into
// the root .bin, or leaves it empty. Resolve the catalog pin instead.
export function resolveCatalogTsc({
  repoRoot,
  readFile = (file) => NodeFS.readFileSync(file, "utf8"),
  exists = NodeFS.existsSync,
}) {
  const workspace = readFile(NodePath.join(repoRoot, "pnpm-workspace.yaml"));
  const catalog = /^catalog:[ \t]*\n((?:(?:[ \t]+.*)?\n)*)/m.exec(workspace)?.[1] ?? "";
  const version = /^[ \t]+typescript:[ \t]*([^\s#]+)/m.exec(catalog)?.[1];
  if (version === undefined || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error("pnpm-workspace.yaml catalog has no exact typescript version");
  }
  const tsc = NodePath.join(
    repoRoot,
    "node_modules",
    ".pnpm",
    `typescript@${version}`,
    "node_modules",
    "typescript",
    "lib",
    "tsc.js",
  );
  if (!exists(tsc)) {
    throw new Error(`TypeScript ${version} from the catalog is not installed at ${tsc}`);
  }
  return tsc;
}

// tsc --pretty false prints one diagnostic per block: a line at column 0 plus
// indented continuation lines. Shards share source files, so the same block can
// come from several shards; print each once, in first-seen order.
export function splitBlocks(text) {
  const blocks = [];
  for (const line of text.split(/\r?\n/)) {
    if (line === "") continue;
    if (/^\s/.test(line) && blocks.length) blocks[blocks.length - 1] += `\n${line}`;
    else blocks.push(line);
  }
  return blocks;
}

export function compareCoverage(full, shards) {
  const union = new Set(shards.flat());
  const fullSet = new Set(full);
  return {
    missing: full.filter((f) => !union.has(f)),
    extra: [...union].filter((f) => !fullSet.has(f)),
  };
}

// A .d.ts or a `declare global` / `declare module "x"` changes types for every
// file of a program, not only for its importers. The full program always has
// our own ones, so every shard must too, or a shard can check against
// different types (26 Oct: without vite-env.d.ts the web tests shard had 164
// errors the full run does not).
const AMBIENT = /^\s*(export\s+)?declare\s+(global\b|module\s+["'])/m;

export function isOwnAmbient(file, read) {
  if (file.includes("/node_modules/") || !file.startsWith("/")) return false;
  return file.endsWith(".d.ts") || AMBIENT.test(read(file));
}

function tscRunner(tsc, cwd, env) {
  const command = tsc.endsWith(".js") ? process.execPath : tsc;
  const prefix = command === tsc ? [] : [tsc];
  return (args) =>
    NodeChildProcess.spawnSync(command, [...prefix, ...args], {
      cwd,
      env: { ...process.env, ...env },
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
}

function listFiles(run, project) {
  const r = run(["-p", project, "--listFilesOnly"]);
  if (r.status !== 0 && !r.stdout)
    throw new Error(`tsc --listFilesOnly -p ${project} failed: ${r.stderr}`);
  return r.stdout.split(/\r?\n/).filter(Boolean);
}

export function runTypecheck({
  cwd,
  tsc,
  env = process.env,
  out = process.stdout,
  log = process.stderr,
}) {
  const settings = leanSettings(env);
  const run = tscRunner(tsc, cwd, settings.env);
  if (!settings.lean) {
    const r = NodeChildProcess.spawnSync(tsc, ["--noEmit"], { cwd, stdio: "inherit" });
    return r.status ?? 1;
  }
  const shards = settings.sharded ? findShards(cwd) : [];
  const single = shards.length ? [] : ["--incremental", "--tsBuildInfoFile", BUILD_INFO];
  const projects = shards.length ? shards : ["tsconfig.json"];
  if (shards.length) {
    const full = listFiles(run, "tsconfig.json");
    const lists = shards.map((s) => listFiles(run, s));
    const cov = compareCoverage(full, lists);
    if (cov.missing.length || cov.extra.length) {
      log.write(
        `typecheck: shards do not cover tsconfig.json exactly (missing ${cov.missing.length}, extra ${cov.extra.length})\n`,
      );
      for (const f of cov.missing.slice(0, 20)) log.write(`  missing: ${f}\n`);
      for (const f of cov.extra.slice(0, 20)) log.write(`  extra: ${f}\n`);
      return 2;
    }
    const ambient = full.filter((f) => isOwnAmbient(f, (p) => NodeFS.readFileSync(p, "utf8")));
    let gaps = 0;
    shards.forEach((shard, i) => {
      const have = new Set(lists[i]);
      for (const f of ambient.filter((a) => !have.has(a))) {
        log.write(`typecheck: ${shard} must include ${f} (it declares global types)\n`);
        gaps++;
      }
    });
    if (gaps) return 2;
  }
  const seen = new Set();
  let exit = 0;
  for (const project of projects) {
    const t0 = Date.now();
    const r = run(["--noEmit", "--pretty", "false", "-p", project, ...settings.args, ...single]);
    for (const block of splitBlocks(`${r.stdout}${r.stderr}`)) {
      if (seen.has(block)) continue;
      seen.add(block);
      out.write(`${block}\n`);
    }
    const status = r.status ?? 1;
    log.write(
      `typecheck: ${NodePath.basename(project)} exit ${status} in ${((Date.now() - t0) / 1000).toFixed(1)}s\n`,
    );
    if (status !== 0 && exit === 0) exit = status;
  }
  return exit;
}
