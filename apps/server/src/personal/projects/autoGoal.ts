/**
 * The goal a lead's delegation joins when it names none and its request has
 * none: one goal named after the task, whose one step is the request itself,
 * so it closes when the request and everything it handed out are finished.
 */
import type { PersonalProjectStep } from "@t3tools/contracts";

import { PROJECT_NAME_MAX, PROJECT_STEP_LABEL_MAX } from "./PersonalProjectRepository.ts";

/** `text` on one line within `max` characters, cut at a word where one is near the end. */
export function clipped(text: string, max: number, fallback: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length === 0) return fallback;
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space >= Math.floor(max * 0.6) ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export function autoGoalOf(
  taskTitle: string,
  requestTaskId: string,
): { readonly name: string; readonly steps: ReadonlyArray<PersonalProjectStep> } {
  return {
    name: clipped(taskTitle, PROJECT_NAME_MAX, "Delegated task"),
    steps: [
      {
        label: clipped(taskTitle, PROJECT_STEP_LABEL_MAX, "Delegated task"),
        state: "doing",
        taskId: requestTaskId,
      },
    ],
  };
}
