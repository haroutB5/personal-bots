// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- a one-shot sync script run with plain node mid-merge (no Effect runtime); it shells out to git and prints one JSON line.
// Deterministic Migrations.ts resolution for the weekly upstream sync.
//
// Run from the repo root in the middle of `git merge --no-commit upstream/main`.
// Takes OUR Migrations.ts (HEAD) and appends every migration upstream added
// since the merge-base at our next free id, keeping upstream's file name. A
// static registry imports it as MigrationUpstreamNNNN; the lazy registry (6347
// on: `[id, "Name", () => import("./Migrations/NNN_Name.ts")]`, one line when it
// fits in 100 columns, else one value per line) loads it. Records each renumbering in
// apps/server/src/persistence/upstreamMigrationIds.ts and stages both files.
// The migrator only runs ids above the latest applied one, so an upstream
// migration left at its upstream number would be skipped on the live DB.
//
// Exit codes: 0 resolved (or nothing to do), 1 error, 2 needs a human:
//   - upstream modified, renamed or deleted an existing migration file;
//   - a new upstream migration is non-additive (DROP / RENAME / DELETE FROM),
//     which would make a binary-only rollback unsafe;
//   - upstream changed Migrations.ts beyond adding migrations (6303 added
//     LONG_MIGRATION_IDS, a progress step and a checkDatabaseFile option).
//     Writing OUR registry would silently drop those edits, so the run stops
//     and prints them. --carry-registry-edits 3-way merges them into ours
//     instead (exit 0 when clean, 2 with conflict markers left unstaged); any
//     migration id in them is still an UPSTREAM id and needs mapping by hand
//     (see upstreamMigrationIds.ts).
// Prints one JSON line with the outcome.
//
// Usage: node scripts/personal/sync/resolve-migrations.ts [--base <sha>] [--upstream <ref>] [--hold 063,064] [--allow-modified] [--allow-non-additive] [--carry-registry-edits]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const MIGRATIONS_TS = "apps/server/src/persistence/Migrations.ts";
const MIGRATIONS_DIR = "apps/server/src/persistence/Migrations/";
const MAP_TS = "apps/server/src/persistence/upstreamMigrationIds.ts";
const LINE_WIDTH = 100;

// One registry entry, static (`[1, "Name", Migration0001],`) or lazy
// (`[1, "Name", () => import("./Migrations/001_Name.ts")],`, on one line or split
// one value per line by the formatter).
const ENTRY_SOURCE =
  /^[ \t]*\[\s*(\d+),\s*"[^"]+",\s*(?:\w+|\(\) => import\("\.\/Migrations\/[^"]+"\)),?\s*\],[ \t]*$/
    .source;
const entryPattern = () => new RegExp(ENTRY_SOURCE, "gm");
const STATIC_IMPORT = /^import Migration\w+ from "\.\/Migrations\/\d{3}_\w+\.ts";$/gm;
const isLazyRegistry = (text: string) => /\(\) => import\("\.\/Migrations\//.test(text);

function lazyEntry(id: number, name: string, file: string): string {
  const load = `() => import("./Migrations/${file}.ts")`;
  const line = `  [${id}, "${name}", ${load}],`;
  return line.length <= LINE_WIDTH ? line : `  [\n    ${id},\n    "${name}",\n    ${load},\n  ],`;
}

function git(...args: string[]): string {
  return NodeChildProcess.execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function finish(code: number, outcome: Record<string, unknown>): never {
  console.log(JSON.stringify(outcome));
  process.exit(code);
}

const upstream = arg("--upstream") ?? "MERGE_HEAD";
const base = arg("--base") ?? git("merge-base", "HEAD", upstream);

const changes = git("diff", "--name-status", "--no-renames", base, upstream, "--", MIGRATIONS_DIR)
  .split("\n")
  .filter((line) => line.length > 0)
  .map((line) => {
    const [status, path] = line.split("\t");
    return { status: status!, path: path! };
  })
  .filter(({ path }) => /\/\d{3}_\w+\.ts$/.test(path) && !path.endsWith(".test.ts"));

const modified = changes.filter(({ status }) => status !== "A").map(({ path }) => path);
// The B1 port allows upstream's edits to its own old migrations: the live DB
// already applied the fork's ids, and the edits only affect a fresh database.
if (modified.length > 0 && !process.argv.includes("--allow-modified")) {
  finish(2, {
    status: "needs_judgment",
    reason: "upstream modified or removed existing migration files",
    files: modified,
  });
}

const added = changes
  .filter(({ status }) => status === "A")
  .map(({ path }) => path.slice(MIGRATIONS_DIR.length, -".ts".length))
  .toSorted();

const held = new Set(
  (arg("--hold") ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .map((value) => value.padStart(3, "0")),
);
const heldFiles = added.filter((file) => held.has(file.slice(0, 3)));
const appendedFiles = added.filter((file) => !held.has(file.slice(0, 3)));

const nonAdditive = appendedFiles.filter((file) =>
  /\b(DROP|RENAME|DELETE\s+FROM)\b/i.test(git("show", `${upstream}:${MIGRATIONS_DIR}${file}.ts`)),
);
if (nonAdditive.length > 0 && !process.argv.includes("--allow-non-additive")) {
  finish(2, {
    status: "needs_judgment",
    reason: "non-additive upstream migration (DROP/RENAME/DELETE FROM): no auto-deploy",
    files: nonAdditive,
  });
}

let mapSource = NodeFS.readFileSync(MAP_TS, "utf8");
const mapped = new Map(
  [...mapSource.matchAll(/"(\d{3}_\w+)":\s*(\d+)/g)].map((match) => [match[1]!, Number(match[2])]),
);

// Ours: HEAD's registry, never the conflicted working copy.
let registry = git("show", `HEAD:${MIGRATIONS_TS}`) + "\n";
const lazy = isLazyRegistry(registry);
const ids = [...registry.matchAll(entryPattern())].map((match) => Number(match[1]));
if (ids.length === 0) finish(1, { status: "error", reason: "no migration entries found in HEAD" });
let nextId = Math.max(...ids) + 1;

const appended: Array<{ file: string; id: number }> = [];
for (const file of appendedFiles) {
  if (mapped.has(file)) {
    // Already renumbered by an earlier sync; HEAD must register it.
    if (!registry.includes(`"./Migrations/${file}.ts"`)) {
      finish(1, { status: "error", reason: `${file} is mapped but not registered in HEAD` });
    }
    continue;
  }
  const alias = `MigrationUpstream${file.slice(0, 3).padStart(4, "0")}`;
  const name = file.slice(4);
  const id = nextId++;
  if (!lazy) {
    const imports = [...registry.matchAll(STATIC_IMPORT)];
    const lastImport = imports.at(-1)!;
    const importEnd = lastImport.index! + lastImport[0].length;
    registry = `${registry.slice(0, importEnd)}\nimport ${alias} from "./Migrations/${file}.ts";${registry.slice(importEnd)}`;
  }
  const entries = [...registry.matchAll(entryPattern())];
  const lastEntry = entries.at(-1)!;
  const entryEnd = lastEntry.index! + lastEntry[0].length;
  const entry = lazy ? lazyEntry(id, name, file) : `  [${id}, "${name}", ${alias}],`;
  registry = `${registry.slice(0, entryEnd)}\n  // Upstream ${file}, renumbered (see upstreamMigrationIds.ts).\n${entry}${registry.slice(entryEnd)}`;
  const mapEnd = mapSource.indexOf("\n};", mapSource.indexOf("UPSTREAM_MIGRATION_IDS"));
  if (!mapSource.includes("UPSTREAM_MIGRATION_IDS") || mapEnd < 0) {
    finish(1, { status: "error", reason: `no UPSTREAM_MIGRATION_IDS object in ${MAP_TS}` });
  }
  mapSource = `${mapSource.slice(0, mapEnd)}\n  "${file}": ${id},${mapSource.slice(mapEnd)}`;
  appended.push({ file, id });
}

if (
  appended.length === 0 &&
  !git("diff", "--name-only", "--diff-filter=U").split("\n").includes(MIGRATIONS_TS)
) {
  finish(0, { status: "resolved", appended, held: heldFiles, note: "no new upstream migrations" });
}

// Upstream's own edits to Migrations.ts (anything but its new migration imports
// and entries). The file written below starts from OURS, so without this they
// would vanish from the merge with no conflict and no error. A lazy entry spans
// up to five lines, so whole entries are dropped, not single lines.
const baseRegistry = git("show", `${base}:${MIGRATIONS_TS}`) + "\n";
const baseLines = new Set(baseRegistry.split("\n"));
const DROPPED = "\u0000dropped";
const upstreamEdits = (git("show", `${upstream}:${MIGRATIONS_TS}`) + "\n")
  .replace(STATIC_IMPORT, (line) => (baseLines.has(line) ? line : DROPPED))
  .replace(entryPattern(), (entry) => (baseRegistry.includes(entry) ? entry : DROPPED))
  .split("\n")
  .filter((line) => line !== DROPPED)
  .join("\n");

let carryConflicts = 0;
if (upstreamEdits !== baseRegistry) {
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "resolve-migrations-"));
  try {
    const file = (name: string, text: string) => {
      const path = NodePath.join(tmp, name);
      NodeFS.writeFileSync(path, text);
      return path;
    };
    const ours = file("ours.ts", registry);
    const baseFile = file("base.ts", baseRegistry);
    const theirs = file("upstream.ts", upstreamEdits);
    const diff = NodeChildProcess.spawnSync(
      "git",
      ["diff", "--no-index", "--no-color", "-U1", baseFile, theirs],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    const hunks = diff.stdout.split("\n").slice(4).join("\n");
    if (!process.argv.includes("--carry-registry-edits")) {
      finish(2, {
        status: "needs_judgment",
        reason:
          "upstream changed Migrations.ts beyond adding migrations; taking ours would silently drop these edits",
        hint: "carry them by hand, or rerun with --carry-registry-edits (3-way merge into ours); either way map any upstream migration id in them to its hbots id (upstreamMigrationIds.ts)",
        appended,
        diff: hunks.length > 6000 ? `${hunks.slice(0, 6000)}\n... (truncated)` : hunks,
      });
    }
    const merged = NodeChildProcess.spawnSync(
      "git",
      ["merge-file", "-p", "-L", "ours", "-L", "base", "-L", "upstream", ours, baseFile, theirs],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    if (merged.status === null || merged.status > 127) {
      finish(1, { status: "error", reason: `git merge-file failed: ${merged.stderr.trim()}` });
    }
    registry = merged.stdout;
    carryConflicts = merged.status;
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
}

NodeFS.writeFileSync(MIGRATIONS_TS, registry.replace(/\n+$/, "\n"));
NodeFS.writeFileSync(MAP_TS, mapSource);
if (carryConflicts > 0) {
  git("add", MAP_TS);
  finish(2, {
    status: "needs_judgment",
    reason: `carrying upstream's Migrations.ts edits left ${carryConflicts} conflict(s); markers are in ${MIGRATIONS_TS} (not staged)`,
    appended,
    held: heldFiles,
    maxId: nextId - 1,
  });
}
git("add", MIGRATIONS_TS, MAP_TS);
finish(0, {
  status: "resolved",
  appended,
  held: heldFiles,
  maxId: nextId - 1,
  ...(upstreamEdits === baseRegistry
    ? {}
    : {
        carried: true,
        note: "upstream's Migrations.ts edits were merged in; map any upstream migration id in them to its hbots id",
      }),
});
