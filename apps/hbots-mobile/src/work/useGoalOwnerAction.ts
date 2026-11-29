import { commandFailureMessage } from "@hbots/personal-client/bots/commandFeedback";
import type { PersonalProjectId, PersonalProjectOwnerAction } from "@t3tools/contracts";
import { useCallback } from "react";

import type { NativePersonal } from "../personal/nativePersonalClient";

export const GOAL_OWNER_ACTION_FAILED = "Couldn't update the goal. Try again.";

/**
 * Done, Snooze 1 day or Drop on a goal. Resolves to null once the server took
 * it (the goals list redraws), else the message to show.
 */
export function useGoalOwnerAction(
  native: NativePersonal,
): (projectId: string, action: PersonalProjectOwnerAction) => Promise<string | null> {
  const run = native.client.useAtomCommand(native.automation.personalProjectOwnerAction, {
    reportFailure: false,
  });
  const environmentId = native.environmentId;
  return useCallback(
    async (projectId, action) => {
      const outcome = await run({
        environmentId,
        input: { projectId: projectId as PersonalProjectId, action },
      });
      return commandFailureMessage(outcome, GOAL_OWNER_ACTION_FAILED);
    },
    [environmentId, run],
  );
}
