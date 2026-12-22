import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { git, revParse } from "./git.mjs";

const isEmptyOrMissing = (dir) => !NodeFS.existsSync(dir) || NodeFS.readdirSync(dir).length === 0;

/**
 * The job's own worktree, made again when it is gone. A cleanup once removed the folder while the
 * unit still started in it, and every run after that failed before a line of the job ran.
 * Returns true when it was created. Never touches a folder that holds anything.
 */
export function ensureWorktree({ worktree, liveCheckout, baseRef }) {
  if (!isEmptyOrMissing(worktree)) {
    if (NodeFS.existsSync(NodePath.join(worktree, ".git"))) {
      copyBuildEnv(liveCheckout, worktree);
      return false;
    }
    throw new Error(`${worktree} exists but is not a git worktree; move it away by hand`);
  }
  const base = revParse(liveCheckout, baseRef);
  if (base === null) throw new Error(`base ${baseRef} does not resolve in ${liveCheckout}`);
  NodeFS.mkdirSync(NodePath.dirname(worktree), { recursive: true });
  // --force only re-uses the registration a removed folder leaves behind; a folder with files in it
  // is still refused.
  git(liveCheckout, ["worktree", "add", "--quiet", "--force", "--detach", worktree, base]);
  copyBuildEnv(liveCheckout, worktree);
  return true;
}

/** `.env` is untracked and holds the public ids a build bakes in, so a new worktree starts without it. */
function copyBuildEnv(liveCheckout, worktree) {
  const from = NodePath.join(liveCheckout, ".env");
  const to = NodePath.join(worktree, ".env");
  if (NodeFS.existsSync(from) && !NodeFS.existsSync(to)) NodeFS.copyFileSync(from, to);
}
