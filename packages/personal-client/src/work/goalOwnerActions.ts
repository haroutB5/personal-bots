/**
 * What the goal sheet offers when a step waits on you: Done, Snooze 1 day and
 * Drop, each worded for this goal. Pure, so every label is tested.
 */
import { PERSONAL_PROJECT_SNOOZE_MS, type PersonalProjectOwnerAction } from "@t3tools/contracts";

import type { ProjectCard } from "./projectCards.ts";

export interface GoalOwnerActionOption {
  readonly action: PersonalProjectOwnerAction;
  readonly label: string;
  readonly detail: string;
  readonly danger: boolean;
  /** Asked before it is sent. */
  readonly confirm: { readonly message: string; readonly confirmLabel: string } | null;
}

const quoted = (text: string) => `“${text}”`;

/**
 * The owner's moves on a goal waiting on them, in the order shown; none when
 * no step waits on them. `snoozeUntil` names the snooze's end in the phone's
 * own clock words.
 */
export function goalOwnerActions(
  card: Pick<ProjectCard, "name" | "steps" | "ownerWait" | "activeTaskIds">,
  snoozeUntil: (untilMs: number) => string,
  nowMs: number,
): ReadonlyArray<GoalOwnerActionOption> {
  const wait = card.ownerWait;
  if (wait === null) return [];
  // The server's rule: Done ticks the waiting step and closes the goal when it
  // was the last one not done.
  const left = card.steps.filter((step) => step.state !== "done").length;
  const doneCloses = left <= 1;
  const running = card.activeTaskIds.length;
  return [
    {
      action: "done",
      label: "Done",
      detail: doneCloses
        ? `Marks ${quoted(wait.stepLabel)} done and closes the goal`
        : `Marks ${quoted(wait.stepLabel)} done`,
      danger: false,
      confirm: null,
    },
    {
      action: "snooze",
      label: "Snooze 1 day",
      detail: `No reminder until ${snoozeUntil(nowMs + PERSONAL_PROJECT_SNOOZE_MS)}`,
      danger: false,
      confirm: null,
    },
    {
      action: "drop",
      label: "Drop goal",
      detail: "Stops the goal",
      danger: true,
      confirm: {
        message:
          running === 0
            ? `Drop ${quoted(card.name)}?\nThe goal stops and leaves Work.`
            : `Drop ${quoted(card.name)}?\nThe goal stops and leaves Work. Its ${
                running === 1 ? "running task keeps" : `${running} running tasks keep`
              } going; stop ${running === 1 ? "it" : "them"} from Work.`,
        confirmLabel: "Drop goal",
      },
    },
  ];
}
