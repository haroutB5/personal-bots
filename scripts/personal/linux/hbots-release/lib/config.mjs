// Paths, constants and the test overrides of the Linux release runner.
// Overrides exist only with HBOTS_RELEASE_TEST=1 plus HBOTS_RELEASE_TEST_*; the launcher never sets them and a
// run that used them says so in its result.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const PINNED_NODE = "/home/harout/.local/share/mise/installs/node/24.22.3/bin/node";
export const DEFAULT_HOME = "/home/harout/.personal-bots";
export const DEFAULT_TOOLS = "/home/harout/Claude/AI/dev-team/tools";
export const DEFAULT_APP_SHEET = "/home/harout/Claude/AI/dev-team/apps/personal-bots.md";
export const DEFAULT_APP_HISTORY = "/home/harout/Claude/AI/dev-team/apps/personal-bots-history.md";
export const DEFAULT_REPO = "/home/harout/Claude/AI/personal-bots";
export const HEAVY_LOCK = "/home/harout/.personal-bots/run/omarchy-heavy.lock";
export const UNIT = "hbots.service";
/** Runner units are <prefix>-<mode>-<version>.service. heavy-job.sh holds new jobs while hbots-release-run-* is active. */
export const RUNNER_UNIT_PREFIX = "hbots-release";
export const PORT = 38472;

/**
 * Omarchy's own notifier, by absolute path because the runner starts from a
 * systemd unit with a minimal PATH. It is the one route past Do Not Disturb
 * for a critical alert: the shell only lets `omarchy-action` through, and this
 * tool sends as exactly that. Plain notify-send stays as the fallback.
 */
const DEFAULT_NOTIFIER = "/usr/bin/omarchy-notification-send";
const notifier = () => (NodeFS.existsSync(DEFAULT_NOTIFIER) ? DEFAULT_NOTIFIER : "notify-send");

export const STANDING_COLUMNS = [
  "personal_bot_threads.pinned_at",
  "personal_bot_threads.snoozed_until",
  "personal_bot_threads.marked_unread_at",
  "personal_groups.pinned_at",
  "personal_groups.snoozed_until",
  "personal_bots.fallback_enabled",
  "personal_bots.fallback_model_json",
  "personal_bot_fallbacks.bot_id",
  "personal_bot_fallbacks.reset_at",
  "personal_chat_resumes.fallback",
  "personal_secret_requests.mode",
  "personal_secret_requests.origins_json",
  "personal_secret_requests.placement_json",
  "personal_memory.temporal_kind",
  "personal_memory.observed_at",
  "personal_memory.verified_at",
  "personal_memory.evidence_json",
  "personal_memory.origin_thread_id",
  "personal_memory.origin_message_id",
  "personal_memory.conflict",
];

export function loadConfig(env = process.env) {
  const test = env.HBOTS_RELEASE_TEST === "1";
  const t = (key, fallback) =>
    test && env[`HBOTS_RELEASE_TEST_${key}`] ? env[`HBOTS_RELEASE_TEST_${key}`] : fallback;
  const n = (key, fallback) => Number(t(key, fallback));
  const home = t("HOME", DEFAULT_HOME);
  const here = new URL(".", import.meta.url).pathname.replace(/\/lib\/$/, "");
  return {
    test,
    here,
    home,
    run: NodePath.join(home, "run"),
    releases: NodePath.join(home, "releases"),
    backups: NodePath.join(home, "backups"),
    logs: NodePath.join(home, "logs"),
    baseDir: NodePath.join(home, "dev"),
    stateDir: NodePath.join(home, "dev", "userdata"),
    providerLogs: NodePath.join(home, "dev", "userdata", "logs", "provider"),
    runtimeDir: NodePath.join(home, "dev", "runtime"),
    serverJson: NodePath.join(home, "run", "server.json"),
    currentTxt: NodePath.join(home, "releases", "current.txt"),
    node: t("NODE", PINNED_NODE),
    unit: t("UNIT", UNIT),
    /** Tests name their throwaway runners apart, so nothing takes one for an armed release. */
    runnerUnitPrefix: t("RUNNER_UNIT_PREFIX", RUNNER_UNIT_PREFIX),
    heavyLock: t("LOCK", HEAVY_LOCK),
    toolsDir: t("TOOLS", DEFAULT_TOOLS),
    cli: t("CLI", ""),
    port: n("PORT", PORT),
    lookMs: n("LOOK_MS", 15_000),
    quietLooks: n("QUIET_LOOKS", 4),
    /** Length of the last idle look, right before the restart. */
    quickCheckMs: n("QUICK_CHECK_MS", 3000),
    eventsQuietMs: n("EVENTS_QUIET_MS", 90_000),
    // The server's own idle report (lib/activity.mjs): fewer looks, because it knows when its last turn ended.
    reportLookMs: n("REPORT_LOOK_MS", 5000),
    reportLooks: n("REPORT_LOOKS", 2),
    reportQuietMs: n("REPORT_QUIET_MS", 15_000),
    reportMaxAgeMs: n("REPORT_MAX_AGE_MS", 25_000),
    cpuBudgetS: Number(t("CPU_BUDGET_S", 0.3)),
    marathonMs: n("MARATHON_MS", 4 * 60 * 60_000),
    // Minutes after the idle wait starts at which the desktop and chat alerts fire once each.
    waitingAlertMinutes: String(t("WAITING_ALERT_MINUTES", "20,60"))
      .split(",")
      .map((value) => Number(value.trim()))
      .filter((value) => Number.isFinite(value) && value >= 0),
    staleLeftoverMs: n("STALE_LEFTOVER_MS", 30 * 60_000),
    stableSeconds: n("STABLE_SECONDS", 120),
    startTimeoutMs: n("START_TIMEOUT_MS", 180_000),
    /** --compact-db: hard limit for the VACUUM child, and a test-only free-space override. */
    compactTimeoutMs: n("COMPACT_TIMEOUT_MS", 15 * 60_000),
    compactFreeBytes: n("COMPACT_FREE_BYTES", 0),
    pinsFile: t("PINS", NodePath.join(here, "PINS.json")),
    scope: t("CGROUP", ""),
    /** Desktop notifier. Tests point this at a recorder so they never toast the owner. */
    notifySend: t("NOTIFY_SEND", notifier()),
  };
}

/** Requested run mode from the flags. */
export function modeOf(a) {
  if (a.prepare) return "prepare";
  if (a["guards-only"]) return "guards";
  if (a["dry-run"]) return "dryrun";
  return "run";
}

export function artifactNames(cfg, a) {
  const mode = modeOf(a);
  const suffix = { run: "", dryrun: "-dryrun", prepare: "-prepare", guards: "-guards" }[mode];
  return {
    mode,
    log: NodePath.join(cfg.logs, `restart-${a.version}${suffix}.log`),
    result: NodePath.join(cfg.run, `restart-${a.version}${suffix}-result.json`),
    pid: NodePath.join(cfg.run, `restart-${a.version}${suffix}.pid`),
    seal: NodePath.join(cfg.run, `hbots-${a.version}-seal.json`),
    tools: NodePath.join(cfg.run, `release-tools-${a.version}`),
  };
}
