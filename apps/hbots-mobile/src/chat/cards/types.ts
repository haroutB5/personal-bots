import type { EnvironmentId, PersonalBot, ServerProvider } from "@t3tools/contracts";
import type { SecretAccessChoice } from "@hbots/personal-client/settings/secretAccess";

import type { ChatEnvironment } from "../chatEnvironment";
import type { NativePersonal } from "../../personal/nativePersonalClient";

/**
 * What every card in the feed may use. Cards own their own request state and
 * commands, so the chat screen only has to say who the chat's bot is and how to
 * open another chat.
 */
export interface CardContext {
  readonly native: NativePersonal;
  readonly chat: ChatEnvironment;
  readonly environmentId: EnvironmentId | null;
  /** The chat the cards are in, for the question card's commands. */
  readonly threadId: string;
  readonly nowMs: number;
  /** The chat shows a saved copy (offline, or not caught up yet), so no card may look live. */
  readonly stale?: boolean;
  /** The bot whose chat this is, as every card's aria label names it. */
  readonly botName: string;
  readonly botNameOf: (botId: string) => string | undefined;
  readonly findBot: (botId: string) => PersonalBot | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** What a task parked on another bot is waiting on, by that bot's thread. */
  readonly waitingLabelFor: (threadId: string | null) => string | null;
  readonly onOpenChat: (botId: string, threadId: string) => void;
  /** Starts a call in this chat, or null when this bot cannot take calls. */
  readonly onStartCall: (() => void) | null;
  /** Brings a feed row into view, used when a card's form takes keyboard focus. */
  readonly revealCard?: (itemId: string) => void;
  /**
   * The tallest a focused card row may grow while the keyboard is up, so its
   * bottom stays above the composer. Null when the keyboard is closed.
   */
  readonly cardMaxHeight?: number | null;
  readonly secrets: {
    readonly respondingIds: ReadonlySet<string>;
    readonly errorsById: ReadonlyMap<string, string>;
    readonly onProvide: (
      requestId: string,
      value: string,
      shared: boolean,
      access: SecretAccessChoice,
    ) => void;
    readonly onDecline: (requestId: string) => void;
    readonly onClearError: (requestId: string) => void;
  };
  readonly connectionApprovals: {
    readonly respondingIds: ReadonlySet<string>;
    readonly onDecide: (approvalId: string, decision: "approved" | "denied") => void;
  };
}
