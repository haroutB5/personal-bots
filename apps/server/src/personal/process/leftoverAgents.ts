/**
 * personal-bots fork: when the server may stop agents a previous server left
 * running. Stopping the whole agent slice from a test or a dev process would
 * kill every live bot, so only the real hbots.service does it. Called from
 * agentScope's stopLeftoverAgents, kept here so upstream's edits there merge
 * without ours in the way.
 */
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

const LIVE_STATE_DIR = NodePath.join(NodeOS.homedir(), ".personal-bots", "dev");

export type LeftoverStopDecision =
  | { readonly stop: true }
  | { readonly stop: false; readonly reason: string };

/** Stopping the whole slice from a test or a dev process kills every live bot. */
export function leftoverStopDecision(
  stateDir: string,
  environment: NodeJS.ProcessEnv,
  cgroup: string,
): LeftoverStopDecision {
  const testing = Boolean(environment.VITEST) || environment.NODE_ENV === "test";
  if (testing && NodePath.resolve(stateDir) === NodePath.resolve(LIVE_STATE_DIR)) {
    return { stop: false, reason: "test process on the live state dir" };
  }
  // The cgroup alone: systemd's INVOCATION_ID is inherited by every process a
  // bot launches, so it cannot tell the real service from its children.
  const underService = /(?:^|\/)hbots\.service(?:\/|$)/m.test(cgroup);
  if (!underService) return { stop: false, reason: "not running under hbots.service" };
  return { stop: true };
}

/** Reads this process's cgroup and says whether leftover agents may be stopped. */
export const mayStopLeftoverAgents = Effect.fn("personal.mayStopLeftoverAgents")(function* (
  fileSystem: FileSystem.FileSystem,
  stateDir: string,
  environment: NodeJS.ProcessEnv,
  slice: string,
) {
  const cgroup = yield* fileSystem
    .readFileString("/proc/self/cgroup")
    .pipe(Effect.orElseSucceed(() => ""));
  const decision = leftoverStopDecision(stateDir, environment, cgroup);
  if (!decision.stop) {
    yield* Effect.logDebug("Not stopping agents left by a previous server", {
      slice,
      reason: decision.reason,
    });
  }
  return decision.stop;
});
