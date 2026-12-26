import type { KeyValueStore } from "@hbots/personal-client/ports/keyValueStore";

/** One key for the whole phone, so a sign-out can remove it. Holds chat ids and times, no text. */
export const CHAT_SYNC_TIMES_KEY = "t3.personal.chatSyncTimes.v1";

/** Chats whose saved copy keeps its time over a restart, newest first. */
export const MAX_SAVED_CHATS = 60;
/** Sequence steps remembered per chat in this run: a save can trail the screen by a few events. */
const MAX_STEPS = 200;

/** The chat matched the laptop at server sequence `sequence`, last at `at` (epoch ms). */
interface SyncStep {
  readonly sequence: number;
  readonly at: number;
}

export interface ChatSyncTimes {
  /** The chat is up to date with the laptop right now, at this sequence. */
  readonly synced: (threadId: string, sequence: number, at: number) => void;
  /** The copy at this sequence was written to the phone. `connected`: it came from the laptop just now. */
  readonly saved: (threadId: string, sequence: number, connected: boolean, at: number) => void;
  /** When the copy at this sequence last matched the laptop, or null when nobody noted it. */
  readonly lastSynced: (threadId: string, sequence: number) => number | null;
  /** Writes what changed to the phone, so the next start knows it. */
  readonly flush: () => void;
}

function parseSaved(raw: string | null): Map<string, SyncStep> {
  if (raw === null) return new Map();
  try {
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows)) return new Map();
    return new Map(
      rows.flatMap((row: unknown) => {
        if (!Array.isArray(row)) return [];
        const [threadId, sequence, at] = row as ReadonlyArray<unknown>;
        return typeof threadId === "string" && Number.isFinite(sequence) && Number.isFinite(at)
          ? [[threadId, { sequence: sequence as number, at: at as number }] as const]
          : [];
      }),
    );
  } catch {
    return new Map();
  }
}

/**
 * When each chat last matched the laptop, so an offline chat can say how old its copy is.
 * Not the last message's time: a quiet chat that synced a minute ago is a minute old.
 */
export function createChatSyncTimes(kv: KeyValueStore): ChatSyncTimes {
  const steps = new Map<string, SyncStep[]>();
  let saved: Map<string, SyncStep> | null = null;
  let changed = false;
  const savedTimes = () => (saved ??= parseSaved(kv.getItem(CHAT_SYNC_TIMES_KEY)));

  const synced = (threadId: string, sequence: number, at: number) => {
    const known = steps.get(threadId) ?? [];
    // Same sequence: the time moves on. A lower one is a chat that was loaded afresh.
    while ((known.at(-1)?.sequence ?? -1) >= sequence) known.pop();
    known.push({ sequence, at });
    if (known.length > MAX_STEPS) known.shift();
    steps.set(threadId, known);
  };
  /** The newest moment this run knows for a copy at `sequence`. */
  const stepAt = (threadId: string, sequence: number) =>
    steps.get(threadId)?.findLast((step) => step.sequence <= sequence)?.at ?? null;

  const put = (threadId: string, step: SyncStep) => {
    const times = savedTimes();
    const old = times.get(threadId);
    if (old !== undefined && old.sequence === step.sequence && old.at === step.at) return;
    times.set(threadId, step);
    changed = true;
  };

  const flush = () => {
    // Only a time moves here, so the entry is replaced in place while the map is walked.
    for (const [threadId, { sequence, at }] of savedTimes()) {
      const newer = stepAt(threadId, sequence);
      if (newer === null || newer <= at) continue;
      savedTimes().set(threadId, { sequence, at: newer });
      changed = true;
    }
    if (!changed) return;
    changed = false;
    const rows = [...savedTimes()].toSorted((left, right) => right[1].at - left[1].at);
    saved = new Map(rows.slice(0, MAX_SAVED_CHATS));
    kv.setItem(
      CHAT_SYNC_TIMES_KEY,
      JSON.stringify([...saved].map(([threadId, step]) => [threadId, step.sequence, step.at])),
    );
  };

  return {
    synced,
    saved: (threadId, sequence, connected, at) => {
      const newest = steps.get(threadId)?.at(-1);
      const isNew = newest === undefined || newest.sequence < sequence;
      // Writing the copy that was already saved again says nothing about its age.
      if (connected && isNew && savedTimes().get(threadId)?.sequence !== sequence) {
        synced(threadId, sequence, at);
      }
      const known = stepAt(threadId, sequence);
      if (known === null) return;
      put(threadId, { sequence, at: known });
      flush();
    },
    lastSynced: (threadId, sequence) => {
      const known = stepAt(threadId, sequence);
      if (known !== null) return known;
      const copy = savedTimes().get(threadId);
      return copy !== undefined && copy.sequence === sequence ? copy.at : null;
    },
    flush,
  };
}
