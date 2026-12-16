// oxlint-disable effecttsgo/node-builtin-import -- the Claude SDK spawns through a node:child_process-shaped hook, so this adapter boundary uses it directly
/**
 * Spawns the Claude Code CLI and records its PID, because the SDK does not
 * expose the process and its shell children would outlive it. The CLI's stderr
 * tail is logged on an abnormal exit. `PERSONAL_CLAUDE_SDK_SPAWN=1` turns it off.
 * @module provider/Layers/claudeProcessSpawner
 */
import * as NodeChildProcess from "node:child_process";

import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";

import { lowerBotProcessPriority } from "@t3tools/provider-core/server/personal/botProcessPriority";
import { forgetBotProviderProcess, registerBotProviderProcess } from "../botProviderProcesses.ts";

const STDERR_TAIL_CHARS = 8_192;

export interface ClaudeProcessHandle {
  /** The CLI process, once spawned. A session that resumes spawns again. */
  child: NodeChildProcess.ChildProcess | undefined;
  stderrTail: string;
  /** The session asked for this stop (an archive, a delete, a restart): the exit that follows is not a fault. */
  stopRequested: boolean;
}

export const makeClaudeProcessHandle = (): ClaudeProcessHandle => ({
  child: undefined,
  stderrTail: "",
  stopRequested: false,
});

/** The CLI's PID while it is still running, else undefined (a PID may be reused after exit). */
export function liveClaudeProcessPid(handle: ClaudeProcessHandle | undefined): number | undefined {
  const child = handle?.child;
  if (child === undefined || child.pid === undefined) return undefined;
  if (child.exitCode !== null || child.signalCode !== null) return undefined;
  return child.pid;
}

export function claudeSdkSpawnDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PERSONAL_CLAUDE_SDK_SPAWN === "1";
}

/** The chat this CLI belongs to, so the Performance tab can group its tree. */
export interface ClaudeProcessOwner {
  readonly threadId: string;
  readonly provider: string;
}

export function makeRecordingClaudeSpawner(
  handle: ClaudeProcessHandle,
  onAbnormalExit?: (detail: {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly stderrTail: string;
    /** The session stopped the CLI on purpose, so this is an ordinary end, not a crash. */
    readonly requested: boolean;
  }) => void,
  lowerPriority: (pid: number | undefined) => void = (pid) => void lowerBotProcessPriority(pid),
  owner?: ClaudeProcessOwner,
): (options: SpawnOptions) => SpawnedProcess {
  return (options) => {
    const child = NodeChildProcess.spawn(options.command, options.args, {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      env: options.env,
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    // Every shell command and build this CLI runs inherits its priority class.
    lowerPriority(child.pid);
    const pid = child.pid;
    if (owner !== undefined && pid !== undefined) {
      registerBotProviderProcess({ threadId: owner.threadId, provider: owner.provider, pid });
    }
    handle.child = child;
    handle.stderrTail = "";
    // A resumed session spawns again: that process has not been asked to stop.
    handle.stopRequested = false;
    // Unread, a full stderr pipe would stall the CLI.
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      const next = handle.stderrTail + chunk;
      handle.stderrTail =
        next.length > STDERR_TAIL_CHARS ? next.slice(next.length - STDERR_TAIL_CHARS) : next;
    });
    child.stderr.on("error", () => undefined);
    child.once("exit", (code, signal) => {
      if (owner !== undefined && pid !== undefined) {
        forgetBotProviderProcess(owner.threadId, pid);
      }
      // An abort (session stop) ends the CLI on purpose and says nothing; a stop the session
      // asked for through the SDK (SIGTERM, then SIGKILL) is reported as such, and only an exit
      // nobody asked for is a fault.
      if (options.signal.aborted || code === 0) return;
      onAbnormalExit?.({
        code,
        signal,
        stderrTail: handle.stderrTail,
        requested: handle.stopRequested,
      });
    });
    return child as unknown as SpawnedProcess;
  };
}
