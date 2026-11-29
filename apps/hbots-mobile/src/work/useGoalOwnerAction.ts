import { commandFailureMessage } from "@hbots/personal-client/bots/commandFeedback";
import type { PersonalProjectId, PersonalProjectOwnerAction } from "@t3tools/contracts";
import { useCallback } from "react";

import type { NativePersonal } from "../personal/nativePersonalClient";
import { GOAL_OWNER_ACTION_FAILED, settleGoalOwnerAction } from "./goalOwnerRun";

/**
 * Done, Snooze 1 day or Drop on a goal, naming the waiting step the owner saw
 * (so a repeat changes nothing). Resolves to null once the server took it
 * (the goals list redraws), else the message to show, within 30 s.
 */
export function useGoalOwnerAction(
  native: NativePersonal,
): (
  projectId: string,
  action: PersonalProjectOwnerAction,
  stepLabel: string | undefined,
) => Promise<string | null> {
  const run = native.client.useAtomCommand(native.automation.personalProjectOwnerAction, {
    reportFailure: false,
  });
  const environmentId = native.environmentId;
  return useCallback(
    (projectId, action, stepLabel) =>
      settleGoalOwnerAction(
        run({
          environmentId,
          input: {
            projectId: projectId as PersonalProjectId,
            action,
            ...(stepLabel === undefined ? {} : { stepLabel }),
          },
        }),
        (outcome) => commandFailureMessage(outcome, GOAL_OWNER_ACTION_FAILED),
      ),
    [environmentId, run],
  );
}
