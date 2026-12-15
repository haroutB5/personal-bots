// What a red gate run tells the repair agent, and how a re-run is judged.
//
// gate-evidence.mjs keeps one log per gate (and per server lane) under
// <release>/gate-evidence-logs/. The repair agent cannot read outside the
// worktree, so the job hands it the failing lines itself.

/** Gate ids marked FAIL in the gates summary lines ("server-tests: FAIL (...)"). */
export function failedGates(summaryLines) {
  const ids = new Set();
  for (const line of summaryLines ?? []) {
    const m = /^([a-z0-9-]+): FAIL\b/.exec(line);
    if (m) ids.add(m[1]);
  }
  return [...ids];
}

const FAILURE_LINE =
  /(^|\s)(FAIL|×|✗)\s|AssertionError|^\s*Error:|Tests\s+\d+ failed|Test Files\s+\d+ failed|exit code [1-9]/;

/**
 * The failing lines of one gate log, each with a few lines of context, with
 * ANSI colours removed, capped at `maxLines`.
 */
export function failureExcerpt(logText, { context = 6, maxLines = 80 } = {}) {
  const lines = String(logText ?? "")
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split("\n");
  const keep = new Set();
  lines.forEach((line, i) => {
    if (FAILURE_LINE.test(line))
      for (let j = i; j <= Math.min(lines.length - 1, i + context); j++) keep.add(j);
  });
  const out = [];
  let last = -2;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (i !== last + 1 && out.length) out.push("...");
    out.push(lines[i]);
    last = i;
    if (out.length >= maxLines) {
      out.push("... (cut)");
      break;
    }
  }
  return out.join("\n");
}

/**
 * The verdict of the newest run in a verify.sh log (the log is appended to).
 * "setup" is not an app verdict: the rig, link or tunnel failed (exit 2).
 * @returns {{ kind: "pass" | "fail" | "setup" | "none", line: string }}
 */
export function emulatorVerdict(logText, exitCode) {
  const results = String(logText ?? "")
    .split("\n")
    .filter((l) => /^RESULT /.test(l));
  const line = results.at(-1) ?? "";
  if (/^RESULT SETUP-FAIL/.test(line) || (exitCode === 2 && !/^RESULT (PASS|FAIL)/.test(line)))
    return { kind: "setup", line };
  if (exitCode === 0 && /^RESULT PASS/.test(line)) return { kind: "pass", line };
  if (exitCode === 0 && !line) return { kind: "none", line };
  return { kind: "fail", line };
}

/**
 * The error lines of a refused commit (pre-commit hook output), short enough
 * for a report: lines with "error" or a cross, ANSI stripped, at most 5.
 */
export function hookErrors(output) {
  const lines = String(output ?? "")
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter(
      (l) => /(?<![-\w])error\b|✖/i.test(l) && !/^✖ (Failed to run tasks|node scripts)/.test(l),
    );
  return (lines.length ? lines.slice(0, 5).join(" | ") : "no error lines in the hook output").slice(
    0,
    800,
  );
}
