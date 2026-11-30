import type { PersonalMemoryRulesUsage } from "@t3tools/contracts";
import type { KeyValueStore } from "@hbots/personal-client/ports/keyValueStore";

/** The one line a chat shows when rules are left out; "near" stays on the Memory screen. */
export interface ChatRulesNotice {
  /** The left-out rule ids, sorted: a dismiss holds until this set changes. */
  readonly key: string;
  readonly text: string;
}

export function chatRulesNotice(
  usage: PersonalMemoryRulesUsage | null,
  dismissedKey: string | null,
): ChatRulesNotice | null {
  if (usage === null || usage.level !== "over") return null;
  const ids = [...new Set(usage.rows.flatMap((row) => row.leftOut.map((rule) => rule.memoryId)))];
  if (ids.length === 0) return null;
  const key = ids.toSorted().join(",");
  if (key === dismissedKey) return null;
  // The usage covers every bot at once, as if every app were active: "some chats", not this one.
  const count = ids.length === 1 ? "1 rule is" : `${ids.length} rules are`;
  return { key, text: `${count} over the limit, left out of some chats` };
}

const dismissedKeyFor = (threadId: string) => `hbots.rulesNotice.dismissed.${threadId}`;

export function readRulesNoticeDismissed(kv: KeyValueStore, threadId: string): string | null {
  return kv.getItem(dismissedKeyFor(threadId));
}

export function writeRulesNoticeDismissed(kv: KeyValueStore, threadId: string, key: string): void {
  kv.setItem(dismissedKeyFor(threadId), key);
}
