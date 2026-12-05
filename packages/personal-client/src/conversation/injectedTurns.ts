import type {
  OrchestrationMessageContext,
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
} from "@t3tools/contracts";

import { isServerTurnNotice, readChatNotice } from "./chatNotices.ts";
import { readServerTurn } from "./delegationModel.ts";

/**
 * A user-role row the app or the bot's machinery wrote to start the bot's next
 * turn, never words the owner typed. The bot reads it; the chat hides it, since
 * the reply says what happened (Harout: "keep it in the background").
 */
export type InjectedTurnKind =
  | "helper-report"
  | "app-continue"
  | "task-continuation"
  | "release-notice"
  | "server-notice"
  | "stuck-alert";

/** Same prefix as the server's `PERSONAL_TASK_STEER_MESSAGE_ID_PREFIX`. */
const TASK_STEER_MESSAGE_ID_PREFIX = "personal-task-steer-";
/** Same text as the server's `stuckLeadAlertText`. */
const STUCK_ALERT_PREFIX = 'Task runner: task "';
/** The server's `PersonalEngine.continueTurn` message ids. */
const APP_CONTINUE_MESSAGE_ID_PREFIX = "personal-continue:";

export interface InjectedTurnCandidate {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly createdBy?: OrchestrationV2Actor | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly scheduledTaskId?: string | undefined;
}

/**
 * Why a row is a machine-written turn starter, or null for a row the chat
 * shows: anything the owner wrote (attachments too), routines, guests, MCP
 * messages, task briefs and steers.
 */
export function injectedTurnKind(message: InjectedTurnCandidate): InjectedTurnKind | null {
  if (message.role !== "user") return null;
  if (message.createdBy === "user") return null;
  if (message.scheduledTaskId !== undefined) return null;
  if (message.context?.guest !== undefined) return null;
  const notice = readChatNotice(message);
  if (notice !== null) {
    if (!isServerTurnNotice(notice)) return null;
    return notice.notice === "release-landed" ? "release-notice" : "server-notice";
  }
  const turn = readServerTurn(message);
  if (turn !== null) return turn.turn === "continuation" ? "task-continuation" : null;
  if (
    message.id.startsWith(TASK_STEER_MESSAGE_ID_PREFIX) &&
    message.text.trimStart().startsWith(STUCK_ALERT_PREFIX)
  ) {
    return "stuck-alert";
  }
  if (message.id.startsWith(APP_CONTINUE_MESSAGE_ID_PREFIX)) return "app-continue";
  if (message.createdBy === "agent") {
    if (message.creationSource === "provider") return "helper-report";
    if (message.creationSource === "server") return "app-continue";
  }
  return null;
}
