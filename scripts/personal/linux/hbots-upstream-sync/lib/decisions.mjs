// Settled and pending owner decisions (scripts/personal/sync/held-upstream.json).
//
// The triage agent names each product decision it finds. Its names are free
// text, so the same upstream change can come back under another id on a later
// run ("usage-page-per-account-revert" one day, "usage-by-account-withdrawn"
// the next). A decision counts as already known when any of these match an
// entry in held-upstream.json:
//   - its id equals the entry's id (held) or key (accepted);
//   - its id is one of the entry's aliases;
//   - one of its upstream commit shas shares a prefix with one of the entry's.
// Accepted entries are settled: ship the change, never hold it, never ask
// again. Held entries stay held and are reported as still pending.

/** Short sha prefixes match when the shorter one is a prefix of the longer. */
function sameSha(a, b) {
  const x = String(a ?? "").toLowerCase();
  const y = String(b ?? "").toLowerCase();
  if (x.length < 7 || y.length < 7) return false;
  return x.length <= y.length ? y.startsWith(x) : x.startsWith(y);
}

function entryNames(entry, idField) {
  return [entry[idField], ...(entry.aliases ?? [])].filter(Boolean);
}

/**
 * Reads the decision log. Missing or malformed fields become empty lists.
 * @returns {{ held: object[], accepted: object[] }}
 */
export function readDecisionLog(text) {
  let parsed = {};
  try {
    parsed = JSON.parse(text ?? "{}") ?? {};
  } catch {
    parsed = {};
  }
  return {
    held: Array.isArray(parsed.held) ? parsed.held : [],
    accepted: Array.isArray(parsed.accepted) ? parsed.accepted : [],
  };
}

/**
 * Finds the log entry a triage decision refers to.
 * @returns {{ status: "accepted" | "held", key: string, by: "id" | "alias" | "sha" } | null}
 */
export function matchDecision(decision, log) {
  const lists = [
    ["accepted", log.accepted, "key"],
    ["held", log.held, "id"],
  ];
  for (const [status, entries, idField] of lists) {
    for (const entry of entries) {
      const key = entry[idField];
      if (decision.id && decision.id === key) return { status, key, by: "id" };
      if (decision.id && entryNames(entry, idField).includes(decision.id))
        return { status, key, by: "alias" };
    }
  }
  for (const [status, entries, idField] of lists) {
    for (const entry of entries) {
      const theirs = entry.shas ?? [];
      if ((decision.shas ?? []).some((s) => theirs.some((t) => sameSha(s, t))))
        return { status, key: entry[idField], by: "sha" };
    }
  }
  return null;
}

/**
 * Splits triage decisions into new ones (hold the run) and known ones.
 * @returns {{ fresh: object[], settled: object[], pending: object[] }}
 *   settled: [{ decision, key, by }] (accepted), pending: same shape (held).
 */
export function sortDecisions(decisions, log) {
  const fresh = [];
  const settled = [];
  const pending = [];
  for (const d of decisions ?? []) {
    const m = matchDecision(d, log);
    if (!m) fresh.push(d);
    else (m.status === "accepted" ? settled : pending).push({ decision: d, key: m.key, by: m.by });
  }
  return { fresh, settled, pending };
}
