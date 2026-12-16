/**
 * A run lost with its provider server, not stopped by anyone, continues through the same effect a
 * server restart uses. `RunExecutionService` spreads this into a settled run's finalization.
 *
 * @module personal/providerHooks/serverLostContinuation
 */
import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts";
import { PROVIDER_SERVER_LOST_REASON } from "@t3tools/shared/orchestrationV2Timeline";

export const serverLostContinuation = (input: {
  readonly run: { readonly id: RunId; readonly threadId: ThreadId };
  readonly status: string;
  readonly reason: string | null | undefined;
}) =>
  input.status === "interrupted" && input.reason === PROVIDER_SERVER_LOST_REASON
    ? [
        {
          id: `effect:restart-continuation:${input.run.id}`,
          commandId: CommandId.make(`command:provider-server-lost:${input.run.id}`),
          threadId: input.run.threadId,
          request: {
            type: "provider-runtime.continue" as const,
            sourceRunId: input.run.id,
          },
        },
      ]
    : [];
