// oxlint-disable effecttsgo/global-date -- plain file helpers; times are host wall clock, as the runner writes them.
/**
 * The chats that were told "not now, a release is armed" and must be woken when
 * it is over. One small file per chat in `<run dir>/release-waiters/`:
 *
 * - `<chat id>.json`          waits for the release to end
 * - `claimed/<chat id>.json`  the release is over, the wake-up is being sent
 * - `done/<chat id>.json`     woken (or dropped); kept so a person can look back
 * - `.server`                 `<pid> <start ticks>` of the server that does the
 *   waking. heavy-job.sh promises a wake-up only while that process is alive,
 *   so an older server, which would never read the folder, is never relied on.
 *
 * heavy-job.sh writes the first kind too (scripts/personal/linux/dev-team-tools);
 * keep the fields in step. A file holds the chat id, a short job label and times.
 * Never a command line: it could carry a secret.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  personalRunDir,
  restartResultVersion,
  restartStatusOf,
} from "../updateStatus/updateStatus.ts";

export const RELEASE_WAITERS_DIR = "release-waiters";
const SERVER_MARKER = ".server";
const REAL_RELEASE_UNITS = "hbots-release-run-*.service";
/** Test-only, and heavy-job.sh reads the same name: a fake unit for a throwaway server. */
const TEST_RELEASE_UNITS_ENV = "HEAVY_JOB_RELEASE_UNITS";
const SYSTEMCTL_TIMEOUT_MS = 4_000;
const WAITER_MAX_BYTES = 4_096;
const RESULT_MAX_BYTES = 1_000_000;
const LABEL_MAX_CHARS = 120;
const SAFE_THREAD_ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;

export const ReleaseWaiter = Schema.Struct({
  schema: Schema.Literal(1),
  threadId: ThreadId,
  /** The heavy job that was refused; empty for a refused or released wait. */
  label: Schema.String,
  at: Schema.String,
  /** heavy-job: a refused job. hook: a refused wait command. wait: a wait that already ran. */
  by: Schema.Literals(["heavy-job", "hook", "wait"]),
  unit: Schema.String,
  /** by "wait" only: the server the command belonged to, which it does not outlive. */
  serverPid: Schema.optional(Schema.Number),
});
export type ReleaseWaiter = typeof ReleaseWaiter.Type;

const decodeWaiter = Schema.decodeUnknownOption(Schema.fromJsonString(ReleaseWaiter));

export const releaseWaitersDir = (baseDir: string) =>
  NodePath.join(personalRunDir(baseDir, NodePath), RELEASE_WAITERS_DIR);

const isLiveBaseDir = (baseDir: string) =>
  ["dev", "prod"].some(
    (name) => NodePath.resolve(baseDir) === NodePath.join(NodeOS.homedir(), ".personal-bots", name),
  );

/**
 * The units that mean "a release is armed", or null when none can be. The live
 * server always watches the real ones, whatever its environment says. A
 * throwaway server watches only a fake unit it was given: the real release is
 * none of its business.
 */
export function releaseUnitPattern(
  baseDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  if (isLiveBaseDir(baseDir)) return REAL_RELEASE_UNITS;
  const fake = env[TEST_RELEASE_UNITS_ENV]?.trim() ?? "";
  return /^\w[\w.*@-]*$/.test(fake) ? fake : null;
}

/** The active release units; null when systemd could not be asked, which proves nothing either way. */
export function listActiveReleaseUnits(
  baseDir: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<ReadonlyArray<string> | null> {
  const pattern = releaseUnitPattern(baseDir, env);
  if (pattern === null) return Promise.resolve([]);
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      "systemctl",
      ["--user", "list-units", "--state=active", "--plain", "--no-legend", pattern],
      { timeout: SYSTEMCTL_TIMEOUT_MS, encoding: "utf8" },
      (error, stdout) =>
        resolve(
          error === null
            ? stdout.split("\n").flatMap((line) => line.trim().split(/\s+/)[0] || [])
            : null,
        ),
    );
  });
}

/** `hbots-release-run-1.68.25.service` -> `1.68.25`. */
export const releaseUnitVersion = (unit: string): string | null =>
  /-(\d+(?:\.\d+)+)\.service$/.exec(unit)?.[1] ?? null;

const missing = (cause: unknown) => (cause as { readonly code?: string }).code === "ENOENT";

const waiterFile = (dir: string, threadId: string) => NodePath.join(dir, `${threadId}.json`);

/** Notes a chat for a wake-up. A later refusal of the same chat replaces the earlier one. */
export async function registerReleaseWaiter(
  baseDir: string,
  input: {
    readonly threadId: string;
    readonly by: ReleaseWaiter["by"];
    readonly unit: string;
    readonly label?: string;
  },
): Promise<boolean> {
  if (!SAFE_THREAD_ID.test(input.threadId)) return false;
  const dir = releaseWaitersDir(baseDir);
  const waiter: ReleaseWaiter = {
    schema: 1,
    threadId: ThreadId.make(input.threadId),
    label: cleanLabel(input.label ?? ""),
    at: new Date().toISOString(),
    by: input.by,
    unit: input.unit,
    ...(input.by === "wait" ? { serverPid: process.pid } : {}),
  };
  const partial = NodePath.join(dir, `.${input.threadId}.${process.pid}.tmp`);
  try {
    await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
    await NodeFSP.writeFile(partial, `${JSON.stringify(waiter)}\n`, { mode: 0o600 });
    await NodeFSP.rename(partial, waiterFile(dir, input.threadId));
    return true;
  } catch {
    return false;
  }
}

const cleanLabel = (label: string) =>
  label
    .replace(/[^A-Za-z0-9 ._:/+-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, LABEL_MAX_CHARS);

export type WaiterStage = "waiting" | "claimed" | "done";
const stageDir = (baseDir: string, stage: WaiterStage) =>
  stage === "waiting"
    ? releaseWaitersDir(baseDir)
    : NodePath.join(releaseWaitersDir(baseDir), stage);

/** Every readable registration in one stage, oldest first. An unreadable file is moved aside. */
export async function listReleaseWaiters(
  baseDir: string,
  stage: "waiting" | "claimed",
): Promise<ReadonlyArray<ReleaseWaiter>> {
  const dir = stageDir(baseDir, stage);
  const names = await NodeFSP.readdir(dir).catch(() => [] as Array<string>);
  const waiters: Array<ReleaseWaiter> = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    const path = NodePath.join(dir, name);
    try {
      const stat = await NodeFSP.lstat(path);
      const waiter =
        stat.isFile() && stat.size <= WAITER_MAX_BYTES
          ? decodeWaiter(await NodeFSP.readFile(path, "utf8"))
          : Option.none();
      if (
        Option.isSome(waiter) &&
        `${waiter.value.threadId}.json` === name &&
        Number.isFinite(Date.parse(waiter.value.at))
      ) {
        waiters.push({ ...waiter.value, label: cleanLabel(waiter.value.label) });
      } else {
        await NodeFSP.rename(path, `${path}.bad`);
      }
    } catch {
      // Replaced or moved between the listing and the read; the next look has it.
    }
  }
  return waiters.toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** Moves a chat's registration to the next stage; false when it could not. */
export async function moveReleaseWaiter(
  baseDir: string,
  threadId: string,
  from: "waiting" | "claimed",
  to: "claimed" | "done",
): Promise<boolean> {
  try {
    await NodeFSP.mkdir(stageDir(baseDir, to), { recursive: true, mode: 0o700 });
    await NodeFSP.rename(
      waiterFile(stageDir(baseDir, from), threadId),
      waiterFile(stageDir(baseDir, to), threadId),
    );
    return true;
  } catch (cause) {
    return missing(cause);
  }
}

/** Says "this server wakes the chats in this folder" for as long as the process lives. */
export async function announceReleaseWaker(baseDir: string): Promise<void> {
  const dir = releaseWaitersDir(baseDir);
  // Field 22 of /proc/<pid>/stat; the name in field 2 may hold spaces, so count from its bracket.
  const stat = await NodeFSP.readFile(`/proc/${process.pid}/stat`, "utf8");
  const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
  const partial = NodePath.join(dir, `${SERVER_MARKER}.${process.pid}.tmp`);
  await NodeFSP.writeFile(partial, `${process.pid} ${startTicks}\n`, { mode: 0o600 });
  await NodeFSP.rename(partial, NodePath.join(dir, SERVER_MARKER));
}

export interface ReleaseOutcome {
  readonly version: string | null;
  readonly how: "live" | "rolled_back" | "rollback_failed" | "stopped" | "unknown";
}

/**
 * How the release a chat waited for ended: the newest real run that wrote its
 * result after the refusal, else the run the unit was named after. A result
 * that never reached an end (the runner died, the machine rebooted) means it
 * stopped without going live.
 */
export async function readReleaseOutcome(
  baseDir: string,
  waiter: Pick<ReleaseWaiter, "at" | "unit">,
): Promise<ReleaseOutcome> {
  const dir = personalRunDir(baseDir, NodePath);
  const unitVersion = releaseUnitVersion(waiter.unit);
  const names = await NodeFSP.readdir(dir).catch(() => [] as Array<string>);
  let best: { readonly rank: number; readonly outcome: ReleaseOutcome } | null = null;
  for (const name of names) {
    const version = restartResultVersion(name);
    if (version === null) continue;
    try {
      const path = NodePath.join(dir, name);
      const stat = await NodeFSP.stat(path);
      const after = stat.mtimeMs >= Date.parse(waiter.at);
      if (stat.size > RESULT_MAX_BYTES || (!after && version !== unitVersion)) continue;
      const result = JSON.parse((await NodeFSP.readFile(path, "utf8")).replace(/^\uFEFF/, "")) as {
        readonly mode?: unknown;
        readonly status?: unknown;
      } | null;
      if (result === null || (result.mode !== undefined && result.mode !== "run")) continue;
      const status = restartStatusOf(result.status);
      const how =
        status === "live_verified" || status === "live_verified_doc_update_failed"
          ? "live"
          : status === "rolled_back" || status === "rollback_failed"
            ? status
            : "stopped";
      const rank = after ? stat.mtimeMs : 0;
      if (best === null || rank > best.rank) best = { rank, outcome: { version, how } };
    } catch {
      // A result being rewritten; another file or "unknown" answers instead.
    }
  }
  return best?.outcome ?? { version: unitVersion, how: "unknown" };
}

/** The first sentence of the wake-up. Starts with "Release " because the chat row shows that line. */
export function releaseOutcomeLine(outcome: ReleaseOutcome): string {
  const name = outcome.version === null ? "the hbots release" : `hbots ${outcome.version}`;
  switch (outcome.how) {
    case "live":
      return `Release over: ${name} is live.`;
    case "rolled_back":
      return `Release over: ${name} failed its checks and was rolled back. The previous version runs again.`;
    case "rollback_failed":
      return `Release over: ${name} failed and its rollback failed too. The server may be on the wrong version.`;
    case "stopped":
      return `Release over: ${name} stopped without going live. The previous version still runs.`;
    case "unknown":
      return `Release over: ${name} is no longer armed. No result file says how it ended.`;
  }
}

/** One chat's share of a wake-up: its own refused work, or a task that ran below it. */
export interface ReleaseWakeItem {
  readonly label: string;
  readonly task: { readonly taskId: string; readonly title: string } | null;
}

export function releaseWakeLines(items: ReadonlyArray<ReleaseWakeItem>): ReadonlyArray<string> {
  const seen = new Set<string>();
  return items.flatMap((item) => {
    const line =
      item.task === null
        ? item.label === ""
          ? "You wanted to wait for this release. Carry on with the work that needed it."
          : `Your heavy job "${item.label}" was refused while the release was armed and never started. Run the same command again and carry on.`
        : `Task "${item.task.title}" (${item.task.taskId}) ${item.label === "" ? "had to stop waiting for the release" : `had its heavy job "${item.label}" refused because of the release`}. If its work is not finished, steer_task continues it.`;
    if (seen.has(line)) return [];
    seen.add(line);
    return [line];
  });
}

export const RELEASE_WAKE_QUEUE_LINE = "The build queue takes jobs again.";

export function releaseWakeText(
  outcome: ReleaseOutcome,
  items: ReadonlyArray<ReleaseWakeItem>,
): string {
  return [
    "Release notice from the app's release waiter (the user did not type this).",
    releaseOutcomeLine(outcome),
    RELEASE_WAKE_QUEUE_LINE,
    ...releaseWakeLines(items),
  ].join("\n");
}

/** What a refused wait command is answered with. */
export const releaseWaitRefusal = (noted: boolean) =>
  [
    "An hbots release is armed and waits for every bot to go quiet. Waiting for it here holds it up for as long as the wait runs, so this command was not started.",
    noted
      ? "This chat is noted and is woken automatically when the release is live, rolled back or stopped (for a delegated task, the chat that gave out the task is woken)."
      : "The release notice says when it is live or rolled back.",
    "End your turn now, or carry on with work that needs no release and no heavy job. Do not start a wait loop, a Monitor or a retry routine. A single look at the release's status is fine.",
  ].join("\n");
