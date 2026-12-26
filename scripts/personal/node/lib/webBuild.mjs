// Reuses the web client of an earlier staged release when nothing that goes into it changed.
// The web build is most of a stage, and a release is often staged again for a server or notes change.
// Safe by default: every tracked file counts as an input unless it is under NOT_INPUTS, and anything
// uncommitted, unreadable or unknown means a normal build.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";

export const WEB_BUILD_FILE = "web-build.json";
const SCHEMA = 1;
/** Written into the client by the stage step itself, after the build. */
const STAGE_FILES = new Set(["version.txt"]);

/** Checked against the source maps of a real build: the web client takes nothing from these. */
export const NOT_INPUTS = [
  "apps/desktop/",
  "apps/docs/",
  "apps/hbots-mobile/",
  "apps/marketing/",
  "apps/mobile/",
  "apps/mobile-nitro/",
  "apps/server/",
  "docs/",
  "evals/",
  "infra/",
  "packaging/",
  "qa/",
  "scripts/personal/",
];
/** Under those folders, but the web build or this step does read them. */
const STILL_INPUTS = new Set([
  "apps/desktop/package.json",
  "apps/server/package.json",
  "scripts/personal/node/lib/build.mjs",
  "scripts/personal/node/lib/webBuild.mjs",
]);
/** The files that read build variables; every name they mention is part of the key. */
const ENV_READERS = [
  "apps/web/vite.config.ts",
  "apps/web/vite",
  "scripts/lib",
  "vite.config.ts",
  "packages/shared/src/testing/workerLimit.ts",
];

export const isWebInput = (file) =>
  STILL_INPUTS.has(file) || !NOT_INPUTS.some((folder) => file.startsWith(folder));

const sha256 = (data) => NodeCrypto.createHash("sha256").update(data).digest("hex");

function git(repoRoot, args) {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed`);
  return result.stdout;
}

const readOr = (file, fallback) => {
  try {
    return NodeFS.readFileSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
};

function envNames(repoRoot, env) {
  const names = new Set(["NODE_ENV", ...Object.keys(env).filter((name) => /^VITE_/.test(name))]);
  const files = git(repoRoot, ["ls-files", "-z", "--", ...ENV_READERS])
    .split("\0")
    .filter(Boolean);
  for (const file of files) {
    const text = NodeFS.readFileSync(NodePath.join(repoRoot, file), "utf8");
    for (const [, name] of text.matchAll(/env(?:\.|\[["'])([A-Z][A-Z0-9_]+)/g)) names.add(name);
    for (const [, name] of text.matchAll(/["']((?:T3CODE|VITE|EXPO_PUBLIC)_[A-Z0-9_]+)["']/g))
      names.add(name);
  }
  // It holds the worktree's own path. What it leads to is in the key already: node and the packages.
  names.delete("PATH");
  return [...names].sort();
}

/** { key } of everything the web client is built from, or { reason } when that cannot be known. */
export function webBuildKey({ repoRoot, env, nodeVersion = process.version }) {
  try {
    const changed = git(repoRoot, ["status", "--porcelain", "-z", "--untracked-files=all"])
      .split("\0")
      .filter(Boolean)
      // "XY path", and the bare old path that follows a rename.
      .map((line) => (/^[ MADRCUT?!]{2} /.test(line) ? line.slice(3) : line))
      .filter(isWebInput);
    if (changed.length) return { reason: `uncommitted: ${changed[0]}` };
    const installed = readOr(NodePath.join(repoRoot, "node_modules", ".pnpm", "lock.yaml"), null);
    if (installed === null) return { reason: "no record of the installed packages" };
    const tree = git(repoRoot, ["ls-tree", "-r", "-z", "HEAD"])
      .split("\0")
      .filter((line) => line && isWebInput(line.slice(line.indexOf("\t") + 1)));
    const envFiles = [".env", ".env.local"].flatMap((name) => [name, `apps/web/${name}`]);
    envFiles.push("apps/web/.env.production", "apps/web/.env.production.local");
    const parts = [
      `schema ${SCHEMA}`,
      `node ${nodeVersion}`,
      // A stable tag on the commit becomes the version the client shows.
      `tags ${git(repoRoot, ["tag", "--points-at", "HEAD"]).split("\n").sort().join(" ")}`,
      `packages ${sha256(installed)}`,
      ...envFiles.map((name) => `${name} ${sha256(readOr(NodePath.join(repoRoot, name), ""))}`),
      ...envNames(repoRoot, env).map((name) => `env ${name}=${JSON.stringify(env[name] ?? null)}`),
      ...tree,
    ];
    return { key: sha256(parts.join("\0")) };
  } catch (error) {
    return { reason: error instanceof Error ? error.message : String(error) };
  }
}

/** One hash over names and contents, so a client that was changed or damaged later is not reused. */
export function hashClient(directory) {
  const files = NodeFS.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => NodePath.relative(directory, NodePath.join(entry.parentPath, entry.name)))
    .filter((name) => !STAGE_FILES.has(name))
    .sort();
  const hash = NodeCrypto.createHash("sha256");
  for (const name of files)
    hash.update(`${name}\0${sha256(NodeFS.readFileSync(NodePath.join(directory, name)))}\n`);
  return { files: files.length, sha256: hash.digest("hex") };
}

/** The newest staged release with the same key and an unchanged client, or null. */
export function findReusableClient({ releasesDir, key }) {
  if (!key || !NodeFS.existsSync(releasesDir)) return null;
  const candidates = [];
  for (const name of NodeFS.readdirSync(releasesDir)) {
    try {
      const record = JSON.parse(
        NodeFS.readFileSync(NodePath.join(releasesDir, name, WEB_BUILD_FILE), "utf8"),
      );
      if (record.schema === SCHEMA && record.key === key) candidates.push({ name, record });
    } catch {} // an older release has no record
  }
  candidates.sort((a, b) => String(b.record.stagedAt).localeCompare(String(a.record.stagedAt)));
  for (const { name, record } of candidates) {
    const client = NodePath.join(releasesDir, name, "dist", "client");
    try {
      if (hashClient(client).sha256 === record.client.sha256)
        return { release: name, client, builtBy: record.builtBy ?? name };
    } catch {} // removed or damaged: try the next one
  }
  return null;
}

/** Puts a reused client where the web build would have written it. */
export function placeClient({ repoRoot, client }) {
  const target = NodePath.join(repoRoot, "apps", "web", "dist");
  NodeFS.rmSync(target, { recursive: true, force: true });
  NodeFS.cpSync(client, target, {
    recursive: true,
    mode: NodeFS.constants.COPYFILE_FICLONE,
    filter: (source) => !STAGE_FILES.has(NodePath.relative(client, source)),
  });
}

export function recordClient({ releaseDir, key, builtBy, stagedAt }) {
  const record = {
    schema: SCHEMA,
    key,
    builtBy,
    stagedAt,
    client: hashClient(NodePath.join(releaseDir, "dist", "client")),
  };
  NodeFS.writeFileSync(
    NodePath.join(releaseDir, WEB_BUILD_FILE),
    `${JSON.stringify(record, null, 2)}\n`,
  );
}
