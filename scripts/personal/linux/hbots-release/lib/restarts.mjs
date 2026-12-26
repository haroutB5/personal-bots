// Tells a server that stayed up from one that crashed and was started again by systemd.
// hbots.service comes back 5 s after a crash (80-fast-recovery.conf), which is quick enough for a
// smoke test to miss the crash and check the second process. It also never reaches systemd's own
// start limit (5 starts in 10 s), so a crash loop runs for ever unless something here counts it.
import { liveState } from "./proc.mjs";
import { run } from "./util.mjs";

/** The unit's own words, or null when systemctl cannot be asked. */
export function unitState(unit) {
  const r = run(
    "systemctl",
    [
      "--user",
      "show",
      unit,
      "-p",
      "NRestarts",
      "-p",
      "ActiveState",
      "-p",
      "SubState",
      "-p",
      "Result",
    ],
    { timeout: 15_000 },
  );
  if (r.code !== 0) return null;
  const fields = Object.fromEntries(
    r.out.split("\n").map((line) => {
      const eq = line.indexOf("=");
      return [line.slice(0, eq), line.slice(eq + 1)];
    }),
  );
  const restarts = Number(fields.NRestarts);
  if (!fields.ActiveState || !Number.isInteger(restarts)) return null;
  return {
    restarts,
    active: fields.ActiveState,
    sub: fields.SubState ?? "",
    result: fields.Result ?? "",
  };
}

/**
 * Pure: why the unit counts as crashed, or null. `base` is the restart count read right after our own
 * start; `allowed` is how many automatic restarts are still fine (0 for a new release).
 */
export function crashReason(base, now, allowed = 0) {
  if (!now) return null;
  // Nobody asked it to stop, so "deactivating" is a dead server whose helpers have not quit yet.
  const waiting = now.sub.startsWith("auto-restart") || now.active === "deactivating";
  const restarts = Math.max(0, now.restarts - (base?.restarts ?? 0)) + (waiting ? 1 : 0);
  if (restarts > allowed)
    return `the server crashed after the start and systemd brought it back (${restarts} automatic restart${restarts === 1 ? "" : "s"}, last result ${now.result || "unknown"})`;
  if (now.active === "failed") return `the unit failed (result ${now.result || "unknown"})`;
  if (now.active === "inactive") return "the unit stopped by itself";
  return null;
}

/**
 * Watches one start. Make it right after systemctl returned: an automatic restart is only counted when
 * RestartSec is over, so the first reading cannot already include one. `pin(state)` fixes the server
 * process that was checked; from then on another pid or start time is a crash as well.
 */
export function watchStart(cfg, { allowed = 0 } = {}) {
  const base = unitState(cfg.unit);
  let pinned = null;
  const watch = {
    base,
    restarts: 0,
    pin(state) {
      pinned = { pid: Number(state.pid), startedAt: String(state.startedAt ?? "") };
    },
    /** Why the start failed, or null. */
    check() {
      const now = unitState(cfg.unit);
      if (now) watch.restarts = Math.max(0, now.restarts - (base?.restarts ?? 0));
      const crashed = crashReason(base, now, allowed);
      if (crashed || !pinned) return crashed;
      const state = liveState(cfg);
      if (!state) return `the server (pid ${pinned.pid}) is gone`;
      if (Number(state.pid) !== pinned.pid || String(state.startedAt ?? "") !== pinned.startedAt)
        return `the server was replaced: pid ${pinned.pid} became ${state.pid}`;
      return null;
    },
  };
  return watch;
}
