// Upstream sync and dependency updates for the Linux host.
//
// --mode upstream hands over to the daily upstream sync
// (scripts/personal/linux/hbots-upstream-sync/sync.mjs): it merges only upstream
// nightly tags, in its own worktree (_wt/hbots-sync), and stops at "ready to
// ship". It never restarts or deploys; the release runner ships with Harout's OK.
// The old in-place merge of raw upstream/main with a restart is gone.
//
// --mode updates (dependency update) is unchanged: every step is logged, the
// tree must be clean, and a failed release is rolled back to the previous
// binary. The database is never restored automatically.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import { runSmoke } from "./smoke.mjs";
import { stageRelease } from "./build.mjs";
import { activeReleaseName } from "./release.mjs";
import { restartServer } from "./server.mjs";

export const SYNC_WORKTREE = "/home/harout/Claude/AI/_wt/hbots-sync";

/** Runs the daily upstream sync job; returns its exit code. */
export function runDailyUpstreamSync({
  repoRoot,
  nodeExe = process.execPath,
  apply = false,
  worktree = SYNC_WORKTREE,
}) {
  const job = NodePath.join(
    repoRoot,
    "scripts",
    "personal",
    "linux",
    "hbots-upstream-sync",
    "sync.mjs",
  );
  if (!NodeFS.existsSync(job)) throw new Error(`Missing ${job}`);
  if (!NodeFS.existsSync(worktree))
    throw new Error(`The sync worktree ${worktree} does not exist (git worktree add it first).`);
  const result = NodeChildProcess.spawnSync(nodeExe, [job, ...(apply ? ["--run"] : [])], {
    cwd: worktree,
    stdio: "inherit",
  });
  return result.status ?? 1;
}

function git(repoRoot, args, { allowFail = false } = {}) {
  const result = NodeChildProcess.spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" });
  if (result.status !== 0 && !allowFail)
    throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || "").trim()}`);
  return {
    code: result.status ?? 1,
    stdout: (result.stdout || "").trim(),
    stderr: (result.stderr || "").trim(),
  };
}

function vp(repoRoot, args, nodeExe, label, { cwd = repoRoot } = {}) {
  const bin = NodePath.join(repoRoot, "node_modules", ".bin", "vp");
  if (!NodeFS.existsSync(bin)) throw new Error("vite-plus (vp) is not installed in this checkout.");
  const head = (() => {
    try {
      return NodeFS.readFileSync(bin, "utf8").split(/\r?\n/, 1)[0] || "";
    } catch {
      return "";
    }
  })();
  const useNode = head.startsWith("#!") && /node/.test(head);
  const command = useNode ? nodeExe : bin;
  process.stdout.write(`\n== ${label}: vp ${args.join(" ")} (${cwd})\n`);
  const result = NodeChildProcess.spawnSync(command, useNode ? [bin, ...args] : args, {
    cwd,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`${label} failed (exit ${result.status}).`);
}

export function runGate({ repoRoot, nodeExe = process.execPath }) {
  vp(repoRoot, ["test", "run", "src/personal"], nodeExe, "server personal tests", {
    cwd: NodePath.join(repoRoot, "apps", "server"),
  });
  vp(repoRoot, ["exec", "tsc", "--noEmit"], nodeExe, "server typecheck", {
    cwd: NodePath.join(repoRoot, "apps", "server"),
  });
  vp(
    repoRoot,
    ["test", "run", "--project", "unit", "src/features/personal"],
    nodeExe,
    "web personal tests",
    { cwd: NodePath.join(repoRoot, "apps", "web") },
  );
}

export async function upstreamSync({
  repoRoot,
  paths,
  mode = "upstream",
  dryRun = true,
  nodeExe = process.execPath,
  skipGate = false,
  skipSmoke = false,
  keepReleases = 5,
}) {
  if (mode === "upstream") {
    const code = runDailyUpstreamSync({ repoRoot, nodeExe, apply: !dryRun });
    if (code !== 0) throw new Error(`The daily upstream sync exited ${code}.`);
    return { ok: true, dryRun, steps: ["daily upstream sync (see its report)"] };
  }
  const steps = [];
  const log = (line) => {
    steps.push(line);
    process.stdout.write(`${line}\n`);
  };

  const branch = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout;
  const dirty = git(repoRoot, ["status", "--porcelain", "--untracked-files=no"]).stdout;
  if (dirty)
    throw new Error(
      "Refusing to sync: the checkout has uncommitted changes. Commit or discard them first (never by force).",
    );

  log(`mode=${mode} branch=${branch} dryRun=${dryRun}`);
  const rollback = activeReleaseName(paths);
  log(`rollback target: ${rollback ?? "none"}`);

  if (dryRun) {
    log("would: vp i (dependency update; lockfile backed up first)");
    log("would: gate (server personal tests, server tsc, web personal tests)");
    log("would: stage a release with copy-externals");
    log("would: restart, smoke (no tunnel), roll back the binary on failure");
    return { ok: true, dryRun: true, steps };
  }

  const lock = NodePath.join(repoRoot, "pnpm-lock.yaml");
  const lockBackup = `${lock}.pre-update`;
  NodeFS.copyFileSync(lock, lockBackup);
  try {
    vp(repoRoot, ["i"], nodeExe, "dependency install");
  } catch (error) {
    NodeFS.copyFileSync(lockBackup, lock);
    NodeFS.rmSync(lockBackup, { force: true });
    throw error;
  }
  NodeFS.rmSync(lockBackup, { force: true });

  if (!skipGate) runGate({ repoRoot, nodeExe });

  const staged = stageRelease({ repoRoot, paths, copyExternals: true, nodeExe });
  log(`staged ${staged.dir}`);

  await restartServer({ paths, repoRoot, releaseName: staged.name, keepReleases, nodeExe });
  if (!skipSmoke) {
    const smoke = await runSmoke({
      paths,
      expectRelease: staged.name,
      stableSeconds: 120,
      noTunnel: true,
      nodeExe,
      logFromByte: 0,
    });
    for (const line of smoke.lines) log(line);
    if (!smoke.ok) {
      log("smoke failed; rolling back the binary (database untouched)");
      if (rollback) {
        await restartServer({ paths, repoRoot, releaseName: rollback, keepReleases, nodeExe });
        const again = await runSmoke({
          paths,
          expectRelease: rollback,
          stableSeconds: 30,
          noTunnel: true,
          nodeExe,
        });
        for (const line of again.lines) log(line);
        if (!again.ok) throw new Error("Rollback smoke also failed. A human must look now.");
      }
      throw new Error("Smoke failed after sync; rolled back to the previous release.");
    }
  }
  log(`live on ${staged.name}`);
  return { ok: true, steps, release: staged.name, previous: rollback };
}
