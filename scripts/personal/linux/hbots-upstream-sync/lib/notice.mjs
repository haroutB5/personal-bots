import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Hands an upstream_sync notice to the live server's inbox; it posts the chat message. */
export function queueNotice(noticeBase, notice) {
  const inbox = NodePath.join(noticeBase, "personal", "release-notices");
  NodeFS.mkdirSync(inbox, { recursive: true });
  const name = `${Date.now()}-upstream-sync-${notice.nightly.replace(/[^0-9.]/g, "")}-${notice.outcome}.json`;
  const tmp = NodePath.join(inbox, `.${name}.tmp`);
  // Write then rename: the server only picks up *.json, so it never reads half a file.
  NodeFS.writeFileSync(tmp, JSON.stringify(notice));
  NodeFS.renameSync(tmp, NodePath.join(inbox, name));
  return NodePath.join(inbox, name);
}

const FINISHED_FILE = "last-finished.json";

/** Marks this systemd invocation as finished, so the failure unit knows the job spoke for itself. */
export function markFinished(stateDir, invocationId, outcome) {
  if (!invocationId) return;
  NodeFS.writeFileSync(
    NodePath.join(stateDir, FINISHED_FILE),
    JSON.stringify({ invocationId, outcome, at: new Date().toISOString() }),
  );
}

export function finishedInvocation(stateDir) {
  try {
    return JSON.parse(NodeFS.readFileSync(NodePath.join(stateDir, FINISHED_FILE), "utf8"));
  } catch {
    return null;
  }
}

/**
 * The notice for a run that failed without reporting itself: systemd could not start it, or it was
 * killed or timed out. Null when the job got to its own report and notice. Pure.
 */
export function failedStartNotice({ monitor, finished, threadId, reportPath, now }) {
  if (monitor.invocationId && finished?.invocationId === monitor.invocationId) return null;
  const how = [monitor.result, monitor.exitCode, monitor.exitStatus].filter(Boolean).join(", ");
  return {
    kind: "upstream_sync",
    threadId,
    nightly: "none",
    outcome: "error",
    headline: "Upstream sync: the daily job failed before it could report, so nothing was checked.",
    items: [
      `systemd says: ${how || "no reason given"}`,
      "It tries again at the next daily run. The report has the last log lines.",
    ],
    reportPath,
    writtenAt: now,
  };
}
