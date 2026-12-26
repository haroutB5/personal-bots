#!/usr/bin/env node
// Migration rehearsal for a sync candidate, on snapshot copies only.
//
//   1. snapshot: the repo's sqlite-snapshot.cjs copies the live database with
//      SQLite's online backup API (the source is opened read-only) and runs one
//      integrity check. This script never opens the live database itself.
//   2. migrate: a copy of the snapshot is opened by the candidate binary
//      (`auth pairing list --base-dir <copy root>`), which runs every pending
//      migration and exits. Timed, with the WAL peak.
//   3. check: integrity_check, the expected max migration id, and the core row
//      counts unchanged.
//   4. rollback: the live release's binary opens a copy of the migrated
//      database the same way and must exit 0 (binary rollback onto the new
//      schema).
//
// Run it under dev-team/tools/heavy-job.sh. Prints one JSON line at the end.
// Usage: rehearse.mjs --worktree DIR --new-release SHA12 --old-release SHA12
//          --live-db FILE --snap-dir DIR --expect N [--reuse-snapshot]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeSqlite from "node:sqlite";

const { values: a } = NodeUtil.parseArgs({
  options: {
    worktree: { type: "string" },
    "new-release": { type: "string" },
    "old-release": { type: "string" },
    "live-db": { type: "string" },
    "snap-dir": { type: "string" },
    "releases-dir": {
      type: "string",
      default: NodePath.join(process.env.HOME, ".personal-bots", "releases"),
    },
    expect: { type: "string" },
    "reuse-snapshot": { type: "boolean", default: false },
  },
});
for (const k of ["worktree", "new-release", "old-release", "live-db", "snap-dir", "expect"]) {
  if (!a[k]) throw new Error(`--${k} is required`);
}
const SNAP = NodePath.resolve(a["snap-dir"]);
if (/\/\.personal-bots\/(dev|prod)(\/|$)/.test(SNAP))
  throw new Error("the snapshot dir must not be a live root");
const LIVE_DB = NodePath.resolve(a["live-db"]);
const result = { ok: false, steps: {} };
const log = (msg) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);

function binOf(release) {
  for (const rel of ["dist/bin.mjs", "apps/server/dist/bin.mjs"]) {
    const p = NodePath.join(a["releases-dir"], release, rel);
    if (NodeFS.existsSync(p)) return NodeFS.realpathSync(p);
  }
  throw new Error(`no staged bin for release ${release}`);
}

const guard = (file) => {
  if (NodePath.resolve(file) === LIVE_DB || /\/\.personal-bots\/(dev|prod)\//.test(file)) {
    throw new Error(`refusing to open a live database: ${file}`);
  }
};

function dbStats(file, { integrity = false } = {}) {
  guard(file);
  const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    const one = (q) => Object.values(db.prepare(q).get())[0];
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name);
    const want = [
      "projection_threads",
      "projection_thread_messages",
      "orchestration_events",
      "personal_bots",
      "personal_tasks",
    ];
    const counts = {};
    for (const t of want.filter((t) => tables.includes(t)))
      counts[t] = one(`SELECT COUNT(*) FROM "${t}"`);
    const out = {
      maxMigration: one("SELECT MAX(migration_id) FROM effect_sql_migrations"),
      tables: tables.length,
      counts,
    };
    if (integrity) {
      const t0 = performance.now();
      out.integrity = db
        .prepare("PRAGMA integrity_check")
        .all()
        .map((r) => r.integrity_check)
        .slice(0, 5);
      out.integritySeconds = Number(((performance.now() - t0) / 1000).toFixed(1));
    }
    return out;
  } finally {
    db.close();
  }
}

function freshCopy(source, root) {
  NodeFS.mkdirSync(NodePath.join(root, "userdata"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(root, "homes"), { recursive: true });
  const dest = NodePath.join(root, "userdata", "statev2.sqlite");
  for (const suffix of ["", "-wal", "-shm"]) NodeFS.rmSync(dest + suffix, { force: true });
  const r = NodeChildProcess.spawnSync("cp", ["--reflink=auto", source, dest], {
    stdio: "inherit",
  });
  if (r.status !== 0) throw new Error(`copy ${source} -> ${dest} failed`);
  NodeFS.chmodSync(dest, 0o600);
  return dest;
}

function cleanEnv(root) {
  return {
    PATH: `/usr/bin:/bin:${NodePath.dirname(process.execPath)}`,
    HOME: root,
    LANG: "C.UTF-8",
    XDG_CONFIG_HOME: NodePath.join(root, "homes/config"),
    XDG_DATA_HOME: NodePath.join(root, "homes/data"),
    XDG_CACHE_HOME: NodePath.join(root, "homes/cache"),
    SQLITE_TMPDIR: NodePath.join(SNAP, "tmp"),
    T3CODE_PERSONAL_SCHEDULERS: "off",
    PB_DESKTOP_LINUX_STOP_CHORD: "off",
    T3CODE_AUTO_CONNECT: "false",
    T3CODE_ENVIRONMENT_LABEL: "Sync rehearsal",
  };
}

/** Opens the copy with `bin` (runs pending migrations) and times it. */
function openWith(bin, root, tag) {
  return new Promise((resolve) => {
    const wal = NodePath.join(root, "userdata", "statev2.sqlite-wal");
    const out = NodeFS.openSync(NodePath.join(SNAP, `open-${tag}.log`), "w");
    const t0 = performance.now();
    const child = NodeChildProcess.spawn(
      process.execPath,
      [bin, "auth", "pairing", "list", "--base-dir", root],
      {
        env: cleanEnv(root),
        stdio: ["ignore", out, out],
      },
    );
    let peak = 0;
    const timer = setInterval(() => {
      try {
        peak = Math.max(peak, NodeFS.statSync(wal).size);
      } catch {}
    }, 200);
    const kill = setTimeout(() => child.kill("SIGKILL"), 30 * 60 * 1000);
    child.on("exit", (code, signal) => {
      clearInterval(timer);
      clearTimeout(kill);
      NodeFS.closeSync(out);
      resolve({
        code: code ?? (signal ? 128 : 1),
        seconds: Number(((performance.now() - t0) / 1000).toFixed(1)),
        walPeakBytes: peak,
        log: NodePath.join(SNAP, `open-${tag}.log`),
      });
    });
  });
}

async function main() {
  NodeFS.mkdirSync(NodePath.join(SNAP, "tmp"), { recursive: true });
  const base = NodePath.join(SNAP, "base.sqlite");
  const newBin = binOf(a["new-release"]);
  const oldBin = binOf(a["old-release"]);
  log(`new bin ${newBin}`);
  log(`old bin ${oldBin}`);

  // 1. snapshot (the repo tool; refuses an existing target, so clear our own files first)
  if (!a["reuse-snapshot"] || !NodeFS.existsSync(base)) {
    for (const f of [base, `${base}.integrity.json`, `${base}-wal`, `${base}-shm`])
      NodeFS.rmSync(f, { force: true });
    const t0 = performance.now();
    const r = NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(a.worktree, "scripts/personal/sqlite-snapshot.cjs")],
      {
        env: { ...process.env, PB_SNAPSHOT_SOURCE: LIVE_DB, PB_SNAPSHOT_TARGET: base },
        stdio: "inherit",
      },
    );
    result.steps.snapshot = {
      code: r.status,
      seconds: Number(((performance.now() - t0) / 1000).toFixed(1)),
    };
    if (r.status !== 0) throw new Error("snapshot failed");
  } else {
    result.steps.snapshot = { reused: true };
  }
  result.steps.snapshot.bytes = NodeFS.statSync(base).size;
  // The snapshot tool may leave a -wal/-shm next to its output; it is complete either way.
  const before = dbStats(base);
  result.before = before;
  log(`snapshot: ${JSON.stringify(result.steps.snapshot)} base ${JSON.stringify(before)}`);

  // 2. migrate a copy with the candidate
  const migRoot = NodePath.join(SNAP, "mig");
  const migDb = freshCopy(base, migRoot);
  const mig = await openWith(newBin, migRoot, "new");
  result.steps.migrate = mig;
  log(`migrate: ${JSON.stringify(mig)}`);
  if (mig.code !== 0)
    throw new Error(`the candidate failed to open the copy (exit ${mig.code}); see ${mig.log}`);

  // 3. check
  const after = dbStats(migDb, { integrity: true });
  result.after = after;
  log(`after: ${JSON.stringify(after)}`);
  const expect = Number(a.expect);
  const problems = [];
  if (after.maxMigration !== expect)
    problems.push(`max migration ${after.maxMigration}, expected ${expect}`);
  if (after.integrity?.length !== 1 || after.integrity[0] !== "ok")
    problems.push(`integrity: ${after.integrity?.join("; ")}`);
  for (const [t, c] of Object.entries(before.counts)) {
    if (after.counts[t] !== c) problems.push(`${t}: ${c} rows before, ${after.counts[t]} after`);
  }

  // 4. rollback binary on the migrated schema
  const rbRoot = NodePath.join(SNAP, "rollback");
  freshCopy(migDb, rbRoot);
  const rb = await openWith(oldBin, rbRoot, "rollback");
  result.steps.rollback = rb;
  log(`rollback: ${JSON.stringify(rb)}`);
  if (rb.code !== 0)
    problems.push(
      `the live release could not open the migrated copy (exit ${rb.code}); see ${rb.log}`,
    );

  result.problems = problems;
  result.ok = problems.length === 0;
}

main()
  .catch((error) => {
    result.error = String(error?.message ?? error);
  })
  .finally(() => {
    console.log(`REHEARSAL ${JSON.stringify(result)}`);
    process.exitCode = result.ok ? 0 : 1;
  });
