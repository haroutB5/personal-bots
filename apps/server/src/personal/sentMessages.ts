/**
 * What a personal bot says with `send_to_user` while its turn goes on.
 *
 * The phone holds a live turn's text back until the turn ends, and Claude returns text written
 * before a tool call only as a summary, so an answer to a message sent mid-turn reached nobody.
 * The tool's text is stored as an assistant message with no turn: the chat, unread marks,
 * previews, search and calls then treat it as any other reply, whatever provider runs the bot.
 */
import * as NodeCrypto from "node:crypto";

import { MessageId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { PersonalEngineShape } from "./engine/PersonalEngine.ts";

export const SENT_MESSAGE_ID_PREFIX = "personal-sent-";

/** The same words in the same turn are one message, so a repeated call adds nothing. */
export const sentMessageId = (input: {
  readonly threadId: ThreadId;
  readonly turnId: string | null;
  readonly text: string;
}): MessageId =>
  MessageId.make(
    SENT_MESSAGE_ID_PREFIX +
      NodeCrypto.createHash("sha256")
        .update(`${input.threadId}\n${input.turnId ?? ""}\n${input.text.trim()}`)
        .digest("hex")
        .slice(0, 32),
  );

export const isSentMessageId = (messageId: string): boolean =>
  messageId.startsWith(SENT_MESSAGE_ID_PREFIX);

/** Puts the text in the chat. `text` is already masked: McpSecretGuard masks every tool payload. */
export const postSentMessage = (
  engine: Pick<PersonalEngineShape, "postNotice">,
  input: { readonly threadId: ThreadId; readonly turnId: string | null; readonly text: string },
) => {
  const messageId = sentMessageId(input);
  return engine
    .postNotice({ threadId: input.threadId, messageId, text: input.text })
    .pipe(Effect.as(messageId));
};
