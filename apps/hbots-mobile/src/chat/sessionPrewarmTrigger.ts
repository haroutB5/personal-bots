/**
 * Typing, not opening, prewarms a chat's session: an unused one holds a provider process
 * until the server stops it two minutes later, and chats are often opened only to read.
 */

/** As long as the server's own debounce; sooner than this it would only refuse. */
const PREWARM_AGAIN_MS = 60_000;

/** Returns whether this text is worth a prewarm, at most once a minute per chat. */
export function createSessionPrewarmTrigger(now: () => number = Date.now) {
  const firedAt = new Map<string, number>();
  return (chat: string, text: string): boolean => {
    if (text.trim().length === 0) return false;
    const at = now();
    const last = firedAt.get(chat);
    if (last !== undefined && at - last < PREWARM_AGAIN_MS) return false;
    firedAt.set(chat, at);
    return true;
  };
}

/** Kept outside the screen, so leaving a chat and coming back does not ask again. */
export const sessionPrewarmDue = createSessionPrewarmTrigger();
