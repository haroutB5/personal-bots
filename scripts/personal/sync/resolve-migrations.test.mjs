// Regression fixture for resolve-migrations.ts, built from the real 6303 merge
// (upstream nightly v0.1.17-nightly.20261216.6303 onto hbots 1.68.3). Upstream
// added migrations 140-149 AND edited Migrations.ts itself (LONG_MIGRATION_IDS,
// formatDatabaseMigrationProgress, a checkDatabaseFile option). The resolver
// used to write ours plus the renumbered entries and silently drop those edits.
// Run:
//   node --test scripts/personal/sync/resolve-migrations.test.mjs
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";
const { test } = NodeTest;

const HERE = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const SCRIPT = NodePath.join(HERE, "resolve-migrations.ts");
const REPO = NodeChildProcess.execFileSync("git", ["rev-parse", "--show-toplevel"], {
  cwd: HERE,
  encoding: "utf8",
}).trim();

// The real 6303 commits (all on personal-bots/main's history).
const BASE = "939a15fda5bc66202e942b5b9e6638cb445ea568"; // merge-base
const UPSTREAM = "05f5f232e6c08c39f74124dfcb7d13fe9847d31f"; // nightly 6303
const OURS = "0a26cb661418d6ac56edfc22d01f28e337c9fbf2"; // main before the merge (1.68.3)

const MIGRATIONS_TS = "apps/server/src/persistence/Migrations.ts";
const MIGRATIONS_DIR = "apps/server/src/persistence/Migrations/";
const MAP_TS = "apps/server/src/persistence/upstreamMigrationIds.ts";

const have = [BASE, UPSTREAM, OURS].every(
  (sha) =>
    NodeChildProcess.spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: REPO })
      .status === 0,
);
const skip = have ? false : "the 6303 commits are not in this clone (shallow?)";

const show = (sha, path) =>
  NodeChildProcess.execFileSync("git", ["show", `${sha}:${path}`], {
    cwd: REPO,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

const addedMigrations = () =>
  NodeChildProcess.execFileSync(
    "git",
    ["diff", "--name-status", "--no-renames", BASE, UPSTREAM, "--", MIGRATIONS_DIR],
    { cwd: REPO, encoding: "utf8" },
  )
    .split("\n")
    .filter((line) => line.startsWith("A\t") && /\/\d{3}_\w+\.ts$/.test(line))
    .filter((line) => !line.endsWith(".test.ts"))
    .map((line) => line.slice(2));

// A small repo with the three Migrations.ts versions and upstream's new
// migration files, mid-merge (git merge --no-commit), like the sync job's.
function mergeRepo(upstreamRegistry) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "resolve-migrations-test-"));
  const run = (...args) => NodeChildProcess.spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  const ok = (...args) => {
    const r = run(...args);
    NodeAssert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const write = (path, text) => {
    NodeFS.mkdirSync(NodePath.join(dir, NodePath.dirname(path)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, path), text);
  };
  ok("init", "-q", "-b", "main");
  ok("config", "user.email", "test@example.invalid");
  ok("config", "user.name", "test");
  ok("config", "commit.gpgsign", "false");
  write(MIGRATIONS_TS, show(BASE, MIGRATIONS_TS));
  write(MAP_TS, show(OURS, MAP_TS));
  ok("add", ".");
  ok("commit", "-q", "--no-verify", "-m", "base");
  const base = ok("rev-parse", "HEAD");
  ok("switch", "-q", "-c", "upstream");
  write(MIGRATIONS_TS, upstreamRegistry);
  for (const path of addedMigrations()) write(path, show(UPSTREAM, path));
  ok("add", ".");
  ok("commit", "-q", "--no-verify", "-m", "upstream");
  ok("switch", "-q", "main");
  write(MIGRATIONS_TS, show(OURS, MIGRATIONS_TS));
  ok("commit", "-q", "--no-verify", "-am", "ours");
  run("merge", "--no-ff", "--no-commit", "upstream");
  const resolve = (...flags) => {
    const r = NodeChildProcess.spawnSync(
      process.execPath,
      [SCRIPT, "--base", base, "--upstream", "upstream", ...flags],
      { cwd: dir, encoding: "utf8" },
    );
    return { code: r.status, out: JSON.parse(r.stdout.trim().split("\n").at(-1)), r };
  };
  const read = (path) => NodeFS.readFileSync(NodePath.join(dir, path), "utf8");
  // Resolved in the index: no unmerged stages left and staged against HEAD.
  const staged = () => {
    const unmerged = run("diff", "--name-only", "--diff-filter=U").stdout.split("\n");
    return run("diff", "--cached", "--name-only")
      .stdout.split("\n")
      .filter((path) => path && !unmerged.includes(path));
  };
  const cleanup = () => NodeFS.rmSync(dir, { recursive: true, force: true });
  return { resolve, read, staged, cleanup };
}

const RENUMBERED = [
  ["140_LimitRecoveryWakeIndex", 216],
  ["149_HomeWidgetInlineWorkOutput", 225],
];

test("6303: stops instead of dropping upstream's Migrations.ts edits", { skip }, () => {
  const repo = mergeRepo(show(UPSTREAM, MIGRATIONS_TS));
  try {
    const before = repo.read(MIGRATIONS_TS);
    const { code, out } = repo.resolve();
    NodeAssert.equal(code, 2);
    NodeAssert.equal(out.status, "needs_judgment");
    NodeAssert.match(out.reason, /silently drop/);
    NodeAssert.match(out.diff, /LONG_MIGRATION_IDS/);
    NodeAssert.match(out.diff, /formatDatabaseMigrationProgress/);
    NodeAssert.match(out.diff, /sqliteClientLayer/);
    // Upstream's new migration lines are the resolver's job, not "edits".
    NodeAssert.doesNotMatch(out.diff, /Migration0140|\[140, "LimitRecoveryWakeIndex"/);
    // Nothing written or staged.
    NodeAssert.equal(repo.read(MIGRATIONS_TS), before);
    NodeAssert.ok(!repo.staged().includes(MIGRATIONS_TS));
  } finally {
    repo.cleanup();
  }
});

test(
  "6303: --carry-registry-edits merges upstream's edits, leaves the real conflict",
  { skip },
  () => {
    const repo = mergeRepo(show(UPSTREAM, MIGRATIONS_TS));
    try {
      const { code, out } = repo.resolve("--carry-registry-edits");
      const registry = repo.read(MIGRATIONS_TS);
      const map = repo.read(MAP_TS);
      for (const [file, id] of RENUMBERED) {
        const alias = `MigrationUpstream0${file.slice(0, 3)}`;
        NodeAssert.ok(registry.includes(`import ${alias} from "./Migrations/${file}.ts";`));
        NodeAssert.ok(registry.includes(`[${id}, "${file.slice(4)}", ${alias}],`));
        NodeAssert.ok(map.includes(`"${file}": ${id},`));
      }
      NodeAssert.deepEqual(
        out.appended.map(({ id }) => id),
        Array.from({ length: 10 }, (_, i) => 216 + i),
      );
      // Upstream's edits are in the file, never dropped.
      NodeAssert.match(registry, /const LONG_MIGRATION_IDS/);
      NodeAssert.match(registry, /formatDatabaseMigrationProgress\(step\)/);
      NodeAssert.match(registry, /readonly sqliteClientLayer\?/);
      // Upstream's own registry lines never come in at upstream ids.
      NodeAssert.doesNotMatch(registry, /^\s*\[140, "LimitRecoveryWakeIndex"/m);
      // Both sides edited checkDatabaseFile (ours: refuseUnknown, upstream:
      // sqliteClientLayer): one conflict for a human, Migrations.ts left unstaged.
      NodeAssert.equal(code, 2, JSON.stringify(out));
      NodeAssert.equal(out.status, "needs_judgment");
      NodeAssert.match(out.reason, /1 conflict/);
      NodeAssert.equal(registry.match(/^<<<<<<< ours$/gm)?.length, 1);
      NodeAssert.match(
        registry,
        /^<<<<<<< ours\n[^]*refuseUnknown[^]*^=======\n[^]*sqliteClientLayer[^]*^>>>>>>> upstream$/m,
      );
      NodeAssert.ok(!repo.staged().includes(MIGRATIONS_TS));
      NodeAssert.ok(repo.staged().includes(MAP_TS));
    } finally {
      repo.cleanup();
    }
  },
);

// Upstream's 6303 registry minus its non-migration edits: base plus the ten
// new import and entry lines.
function additionsOnly() {
  const upstream = show(UPSTREAM, MIGRATIONS_TS).split("\n");
  const importLines = upstream.filter((l) => /^import Migration014\d from /.test(l));
  const entryLines = upstream.filter((l) => /^\s*\[14\d, "/.test(l));
  NodeAssert.equal(importLines.length, 10);
  NodeAssert.equal(entryLines.length, 10);
  return show(BASE, MIGRATIONS_TS)
    .replace(
      'import Migration0139 from "./Migrations/139_TurnItemFoldPlanningIndexes.ts";',
      (line) => [line, ...importLines].join("\n"),
    )
    .replace('  [139, "TurnItemFoldPlanningIndexes", Migration0139],', (line) =>
      [line, ...entryLines].join("\n"),
    );
}

test("6303 long-migration list alone: --carry-registry-edits carries it cleanly", { skip }, () => {
  const upstream = show(UPSTREAM, MIGRATIONS_TS);
  const longList = upstream.slice(
    upstream.indexOf("// Each of these scans or rewrites"),
    upstream.indexOf("const makeMigrationLoader"),
  );
  NodeAssert.match(longList, /^const LONG_MIGRATION_IDS[^]*\]\);\n\n$/m);
  const anchor =
    "export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);\n\n";
  const repo = mergeRepo(additionsOnly().replace(anchor, anchor + longList));
  try {
    const stopped = repo.resolve();
    NodeAssert.equal(stopped.code, 2);
    NodeAssert.match(stopped.out.diff, /LONG_MIGRATION_IDS/);
    const { code, out } = repo.resolve("--carry-registry-edits");
    NodeAssert.equal(code, 0, JSON.stringify(out));
    NodeAssert.equal(out.carried, true);
    NodeAssert.match(out.note, /upstream migration id/);
    NodeAssert.equal(out.maxId, 225);
    const registry = repo.read(MIGRATIONS_TS);
    NodeAssert.ok(registry.includes(longList));
    NodeAssert.doesNotMatch(registry, /^(<<<<<<<|=======|>>>>>>>)/m);
    NodeAssert.ok(repo.staged().includes(MIGRATIONS_TS));
  } finally {
    repo.cleanup();
  }
});

test("6303 migrations only (no registry edits): resolves as before", { skip }, () => {
  const repo = mergeRepo(additionsOnly());
  try {
    const { code, out } = repo.resolve();
    NodeAssert.equal(code, 0, JSON.stringify(out));
    NodeAssert.equal(out.status, "resolved");
    NodeAssert.equal(out.carried, undefined);
    NodeAssert.equal(out.maxId, 225);
    NodeAssert.ok(repo.staged().includes(MIGRATIONS_TS));
    const registry = repo.read(MIGRATIONS_TS);
    NodeAssert.ok(registry.includes('[225, "HomeWidgetInlineWorkOutput", MigrationUpstream0149],'));
    NodeAssert.doesNotMatch(registry, /LONG_MIGRATION_IDS/);
  } finally {
    repo.cleanup();
  }
});

// 6347 on: upstream's registry loads each migration lazily, and the formatter
// splits an entry over 100 columns one value per line. A small synthetic repo,
// so it runs in any clone.
function lazyRepo({ upstreamExtra = "" } = {}) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "resolve-migrations-lazy-"));
  const run = (...args) => NodeChildProcess.spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  const ok = (...args) => {
    const r = run(...args);
    NodeAssert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  };
  const write = (path, text) => {
    NodeFS.mkdirSync(NodePath.join(dir, NodePath.dirname(path)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, path), text);
  };
  const entry = (id, file) => {
    const line = `  [${id}, "${file.slice(4)}", () => import("./Migrations/${file}.ts")],`;
    return line.length <= 100
      ? line
      : `  [\n    ${id},\n    "${file.slice(4)}",\n    () => import("./Migrations/${file}.ts"),\n  ],`;
  };
  const registry = (entries, extra = "") =>
    `const migrationEntries = [\n${entries.join("\n")}\n] as const;\n${extra}\nexport const manifest = migrationEntries;\n`;
  const migration =
    "export default Effect.gen(function* () { yield* sql`CREATE TABLE t (id TEXT)`; });\n";
  ok("init", "-q", "-b", "main");
  ok("config", "user.email", "test@example.invalid");
  ok("config", "user.name", "test");
  ok("config", "commit.gpgsign", "false");
  const baseEntries = [
    entry(1, "001_Events"),
    entry(2, "002_ProjectionThreadSessionRuntimeModeColumnsAndMore"),
  ];
  write(MIGRATIONS_TS, registry(baseEntries));
  write(MAP_TS, "export const UPSTREAM_MIGRATION_IDS: Record<string, number> = {\n};\n");
  write(`${MIGRATIONS_DIR}001_Events.ts`, migration);
  write(`${MIGRATIONS_DIR}002_ProjectionThreadSessionRuntimeModeColumnsAndMore.ts`, migration);
  ok("add", ".");
  ok("commit", "-q", "--no-verify", "-m", "base");
  const base = run("rev-parse", "HEAD").stdout.trim();
  ok("switch", "-q", "-c", "upstream");
  const upstreamAdded = [
    "003_Short",
    "004_AVeryLongUpstreamMigrationNameThatWillNotFitOnOneLineAnyMore",
  ];
  write(
    MIGRATIONS_TS,
    registry(
      [...baseEntries, entry(3, upstreamAdded[0]), entry(4, upstreamAdded[1])],
      upstreamExtra,
    ),
  );
  for (const file of upstreamAdded) write(`${MIGRATIONS_DIR}${file}.ts`, migration);
  ok("add", ".");
  ok("commit", "-q", "--no-verify", "-m", "upstream");
  ok("switch", "-q", "main");
  write(
    MIGRATIONS_TS,
    registry([...baseEntries, entry(3, "003_HbotsOwn"), entry(4, "004_HbotsOther")]),
  );
  write(`${MIGRATIONS_DIR}003_HbotsOwn.ts`, migration);
  write(`${MIGRATIONS_DIR}004_HbotsOther.ts`, migration);
  ok("add", ".");
  ok("commit", "-q", "--no-verify", "-m", "ours");
  run("merge", "--no-ff", "--no-commit", "upstream");
  const resolve = (...flags) => {
    const r = NodeChildProcess.spawnSync(
      process.execPath,
      [SCRIPT, "--base", base, "--upstream", "upstream", ...flags],
      { cwd: dir, encoding: "utf8" },
    );
    return { code: r.status, out: JSON.parse(r.stdout.trim().split("\n").at(-1)) };
  };
  const read = (path) => NodeFS.readFileSync(NodePath.join(dir, path), "utf8");
  return { resolve, read, cleanup: () => NodeFS.rmSync(dir, { recursive: true, force: true }) };
}

test("lazy registry: appends renumbered lazy entries, splitting long ones", () => {
  const repo = lazyRepo();
  try {
    const { code, out } = repo.resolve();
    NodeAssert.equal(code, 0, JSON.stringify(out));
    NodeAssert.equal(out.carried, undefined);
    NodeAssert.equal(out.maxId, 6);
    NodeAssert.deepEqual(
      out.appended.map(({ file, id }) => [file, id]),
      [
        ["003_Short", 5],
        ["004_AVeryLongUpstreamMigrationNameThatWillNotFitOnOneLineAnyMore", 6],
      ],
    );
    const registry = repo.read(MIGRATIONS_TS);
    NodeAssert.ok(registry.includes('  [5, "Short", () => import("./Migrations/003_Short.ts")],'));
    NodeAssert.ok(
      registry.includes(
        '  [\n    6,\n    "AVeryLongUpstreamMigrationNameThatWillNotFitOnOneLineAnyMore",\n    () => import("./Migrations/004_AVeryLongUpstreamMigrationNameThatWillNotFitOnOneLineAnyMore.ts"),\n  ],',
      ),
    );
    NodeAssert.ok(
      registry.includes('[4, "HbotsOther", () => import("./Migrations/004_HbotsOther.ts")],'),
    );
    NodeAssert.doesNotMatch(registry, /^import Migration/m);
    NodeAssert.match(repo.read(MAP_TS), /"003_Short": 5,/);
  } finally {
    repo.cleanup();
  }
});

test("lazy registry: still stops on upstream's own registry edits", () => {
  const repo = lazyRepo({ upstreamExtra: "const LONG_MIGRATION_IDS = new Set([3]);\n" });
  try {
    const { code, out } = repo.resolve();
    NodeAssert.equal(code, 2);
    NodeAssert.match(out.diff, /LONG_MIGRATION_IDS/);
    // The new entries, one line or five, are not reported as edits.
    NodeAssert.doesNotMatch(out.diff, /003_Short|AVeryLong|^\+\s*\[$|^\+\s*\],$/m);
  } finally {
    repo.cleanup();
  }
});
