import type { EnvironmentId } from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { commandFailureMessage } from "@hbots/personal-client/bots/commandFeedback";

export const USAGE_REFRESH_FAILED_MESSAGE = "Couldn't refresh usage";

export interface UsageRefreshRequest {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly limitsOnly: true };
}

/** The refresh command, narrowed to the request and result the sheet uses. */
export type SendUsageRefresh = (
  request: UsageRefreshRequest,
) => Promise<AtomCommandResult<unknown, unknown>>;

/**
 * Ask the server to re-read subscription limits via the fast limits-only path
 * (skipping full provider health checks, PATH/maintenance lookups, and model
 * discovery). Returns the message to show on failure, or null.
 */
export async function sendUsageRefresh(
  send: SendUsageRefresh,
  environmentId: EnvironmentId,
): Promise<string | null> {
  const result = await send({ environmentId, input: { limitsOnly: true } });
  return commandFailureMessage(result, USAGE_REFRESH_FAILED_MESSAGE);
}
