import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";

import { personalSchedulersOff } from "../schedulersSwitch.ts";
import { releaseWaitKind } from "./releaseWaitCommand.ts";
import {
  listActiveReleaseUnits,
  registerReleaseWaiter,
  releaseWaitRefusal,
} from "./releaseWaiters.ts";

export const RELEASE_WAIT_HOOK_MATCHER = "Bash|Monitor";

export interface ReleaseWaitHookInput {
  readonly baseDir: string;
  readonly threadId: string;
}

/**
 * Refuses a command that waits for an armed release and notes the chat for a
 * wake-up instead. Every other command passes after a text check; systemd is
 * asked only about a command that looks like such a wait. Undefined on a test
 * copy with its schedulers off, which would never wake anybody.
 */
export function releaseWaitHook(
  input: ReleaseWaitHookInput,
  activeUnits: typeof listActiveReleaseUnits = listActiveReleaseUnits,
): HookCallback | undefined {
  if (personalSchedulersOff()) return undefined;
  return async (hookInput) => {
    if (hookInput.hook_event_name !== "PreToolUse") return {};
    const command = (hookInput.tool_input as { readonly command?: unknown } | null)?.command;
    if (typeof command !== "string" || releaseWaitKind(command) === null) return {};
    const units = await activeUnits(input.baseDir);
    const unit = units?.[0];
    if (unit === undefined) return {};
    const noted = await registerReleaseWaiter(input.baseDir, {
      threadId: input.threadId,
      by: "hook",
      unit,
    });
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse" as const,
        permissionDecision: "deny" as const,
        permissionDecisionReason: releaseWaitRefusal(noted),
      },
    };
  };
}
