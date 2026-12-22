#!/usr/bin/env node
// Runs from hbots-upstream-sync-failed.service (OnFailure= of the daily job). Posts one notice when
// the job died before its own report: a bad start, a crash, a kill or a timeout. It only writes the
// notice and a small report; it never starts, installs or ships anything.
//   node failed-start.mjs [--state-dir DIR] [--notice-base DIR]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { failedStartNotice, finishedInvocation, queueNotice } from "./lib/notice.mjs";

const HOME = NodeOS.homedir();
const { values: opt } = NodeUtil.parseArgs({
  options: {
    "state-dir": { type: "string", default: `${HOME}/.personal-bots/upstream-sync-linux` },
    "notice-base": { type: "string", default: `${HOME}/.personal-bots/dev` },
    thread: { type: "string", default: "759552c5-0b8c-4680-8cc6-5c7487c8081e" },
  },
});
const stateDir = opt["state-dir"];
const env = process.env;
const unit = env.MONITOR_UNIT ?? "hbots-upstream-sync.service";
const monitor = {
  invocationId: env.MONITOR_INVOCATION_ID,
  result: env.MONITOR_SERVICE_RESULT,
  exitCode: env.MONITOR_EXIT_CODE,
  exitStatus: env.MONITOR_EXIT_STATUS,
};
const now = new Date().toISOString();
const runDir = NodePath.join(
  stateDir,
  "runs",
  `${now.replace(/[-:]/g, "").replace(/\..*/, "Z")}-failed-start`,
);
const reportPath = NodePath.join(runDir, "report.md");
const notice = failedStartNotice({
  monitor,
  finished: finishedInvocation(stateDir),
  threadId: opt.thread,
  reportPath,
  now,
});
if (notice === null) {
  console.log("the job reported its own result; nothing to add");
} else {
  const journal = NodeChildProcess.spawnSync(
    "journalctl",
    ["--user", "--no-pager", "-n", "40", "-u", unit],
    { encoding: "utf8" },
  );
  NodeFS.mkdirSync(runDir, { recursive: true });
  NodeFS.writeFileSync(
    reportPath,
    `# The daily upstream sync did not report\n\n${notice.items.map((i) => `- ${i}`).join("\n")}\n\n\`\`\`\n${(journal.stdout ?? "").trim()}\n\`\`\`\n`,
  );
  console.log(`notice queued: ${queueNotice(opt["notice-base"], notice)}`);
}
