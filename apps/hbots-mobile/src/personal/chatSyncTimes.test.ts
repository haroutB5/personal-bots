import { describe, expect, it } from "vite-plus/test";

import { CHAT_SYNC_TIMES_KEY, MAX_SAVED_CHATS, createChatSyncTimes } from "./chatSyncTimes";

function memoryStore() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
    subscribe: () => () => undefined,
  };
}

const T = 1_766_770_000_000;

describe("chat sync times", () => {
  it("is the last moment the chat matched the laptop, not when it last changed", () => {
    const times = createChatSyncTimes(memoryStore());
    times.synced("a", 7, T);
    times.synced("a", 7, T + 60_000);
    expect(times.lastSynced("a", 7)).toBe(T + 60_000);
    expect(times.lastSynced("b", 7)).toBeNull();
  });

  it("knows the age of the saved copy after a restart, also of one that trails the screen", () => {
    const kv = memoryStore();
    const run = createChatSyncTimes(kv);
    run.synced("a", 7, T);
    run.synced("a", 9, T + 5_000);
    // The write that lands now holds the chat as it was at 7.
    run.saved("a", 7, true, T + 6_000);
    run.synced("a", 9, T + 90_000);
    run.flush();

    const next = createChatSyncTimes(kv);
    expect(next.lastSynced("a", 7)).toBe(T);
    expect(next.lastSynced("a", 9)).toBeNull();
  });

  it("moves the saved time on while an unchanged chat stays in sync", () => {
    const kv = memoryStore();
    const run = createChatSyncTimes(kv);
    run.synced("a", 7, T);
    run.saved("a", 7, true, T);
    run.synced("a", 7, T + 600_000);
    run.flush();
    expect(createChatSyncTimes(kv).lastSynced("a", 7)).toBe(T + 600_000);
  });

  it("does not make a copy younger by saving it again, online or offline", () => {
    const kv = memoryStore();
    const run = createChatSyncTimes(kv);
    run.synced("a", 7, T);
    run.saved("a", 7, false, T + 60_000);
    expect(createChatSyncTimes(kv).lastSynced("a", 7)).toBe(T);

    const next = createChatSyncTimes(kv);
    next.saved("a", 7, true, T + 900_000);
    expect(next.lastSynced("a", 7)).toBe(T);
  });

  it("dates a chat fetched for later (never opened) by its fetch, and nothing while offline", () => {
    const kv = memoryStore();
    const run = createChatSyncTimes(kv);
    run.saved("a", 7, true, T);
    run.saved("b", 7, false, T);
    const next = createChatSyncTimes(kv);
    expect(next.lastSynced("a", 7)).toBe(T);
    expect(next.lastSynced("b", 7)).toBeNull();
  });

  it("keeps the newest chats only, and survives a damaged entry", () => {
    const kv = memoryStore();
    const run = createChatSyncTimes(kv);
    for (let index = 0; index <= MAX_SAVED_CHATS; index += 1) {
      run.saved(`chat-${index}`, 1, true, T + index);
    }
    const next = createChatSyncTimes(kv);
    expect(next.lastSynced("chat-0", 1)).toBeNull();
    expect(next.lastSynced(`chat-${MAX_SAVED_CHATS}`, 1)).toBe(T + MAX_SAVED_CHATS);

    kv.setItem(CHAT_SYNC_TIMES_KEY, "{not json");
    expect(createChatSyncTimes(kv).lastSynced("chat-1", 1)).toBeNull();
  });
});
