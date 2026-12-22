// node --test scripts/personal/linux/hbots-upstream-sync/tests/start.test.mjs
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { git, gitText } from "../lib/git.mjs";
import { failedStartNotice, markFinished } from "../lib/notice.mjs";
import { ensureWorktree } from "../lib/worktree.mjs";

const here = NodePath.dirname(new URL(import.meta.url).pathname);

function tempDir(t) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hbots-sync-start-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function checkout(dir) {
  const repo = NodePath.join(dir, "live");
  NodeFS.mkdirSync(repo);
  git(repo, ["init", "--quiet", "-b", "main"]);
  NodeFS.writeFileSync(NodePath.join(repo, "a.txt"), "a\n");
  git(repo, ["add", "a.txt"]);
  git(repo, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "one"]);
  return repo;
}

NodeTest.test(
  "a removed sync worktree is made again on the base, and a healthy one is kept",
  (t) => {
    const dir = tempDir(t);
    const liveCheckout = checkout(dir);
    const worktree = NodePath.join(dir, "_wt", "hbots-sync");
    const input = { worktree, liveCheckout, baseRef: "main" };
    NodeFS.writeFileSync(NodePath.join(liveCheckout, ".env"), "PUBLIC_ID=1\n");

    NodeAssert.equal(ensureWorktree(input), true);
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(worktree, ".env"), "utf8"), "PUBLIC_ID=1\n");
    NodeAssert.equal(
      gitText(worktree, ["rev-parse", "HEAD"]),
      gitText(liveCheckout, ["rev-parse", "main"]),
    );
    NodeAssert.equal(gitText(worktree, ["branch", "--show-current"]), "");

    NodeFS.writeFileSync(NodePath.join(worktree, "kept.txt"), "work\n");
    NodeAssert.equal(ensureWorktree(input), false);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(worktree, "kept.txt")), true);

    // What broke the job: the folder is deleted, git still lists the worktree.
    NodeFS.rmSync(worktree, { recursive: true });
    NodeAssert.equal(ensureWorktree(input), true);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(worktree, "a.txt")), true);
    NodeAssert.equal(gitText(liveCheckout, ["branch", "--show-current"]), "main");
  },
);

NodeTest.test("a folder that holds something else is never taken over", (t) => {
  const dir = tempDir(t);
  const liveCheckout = checkout(dir);
  const worktree = NodePath.join(dir, "hbots-sync");
  NodeFS.mkdirSync(worktree);
  NodeFS.writeFileSync(NodePath.join(worktree, "notes.txt"), "mine\n");
  NodeAssert.throws(
    () => ensureWorktree({ worktree, liveCheckout, baseRef: "main" }),
    /not a git worktree/,
  );
  NodeAssert.equal(NodeFS.readFileSync(NodePath.join(worktree, "notes.txt"), "utf8"), "mine\n");
});

NodeTest.test("only a run that did not report itself gets the failure notice", () => {
  const input = {
    monitor: { invocationId: "b", result: "exit-code", exitCode: "exited", exitStatus: "200" },
    threadId: "t",
    reportPath: "/r.md",
    now: "2026-12-22T05:32:40.000Z",
  };
  NodeAssert.equal(
    failedStartNotice({ ...input, finished: { invocationId: "b", outcome: "error" } }),
    null,
  );
  for (const finished of [null, { invocationId: "a", outcome: "held" }]) {
    const notice = failedStartNotice({ ...input, finished });
    NodeAssert.equal(notice.kind, "upstream_sync");
    NodeAssert.equal(notice.outcome, "error");
    NodeAssert.match(notice.items[0], /exit-code, exited, 200/);
  }
});

NodeTest.test("the failure script queues one notice, and none after a finished run", (t) => {
  const dir = tempDir(t);
  const state = NodePath.join(dir, "state");
  const base = NodePath.join(dir, "base");
  NodeFS.mkdirSync(state);
  const run = (invocation) =>
    NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(here, "..", "failed-start.mjs"), "--state-dir", state, "--notice-base", base],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          MONITOR_UNIT: "hbots-sync-test-no-such-unit.service",
          MONITOR_INVOCATION_ID: invocation,
          MONITOR_SERVICE_RESULT: "exit-code",
          MONITOR_EXIT_CODE: "exited",
          MONITOR_EXIT_STATUS: "200",
        },
      },
    );
  const inbox = NodePath.join(base, "personal", "release-notices");

  markFinished(state, "done", "held");
  NodeAssert.equal(run("done").status, 0);
  NodeAssert.equal(NodeFS.existsSync(inbox), false);

  NodeAssert.equal(run("died").status, 0);
  const files = NodeFS.readdirSync(inbox);
  NodeAssert.equal(files.length, 1);
  const notice = JSON.parse(NodeFS.readFileSync(NodePath.join(inbox, files[0]), "utf8"));
  NodeAssert.equal(notice.nightly, "none");
  NodeAssert.match(notice.headline, /failed before it could report/);
  NodeAssert.equal(NodeFS.existsSync(notice.reportPath), true);
});
