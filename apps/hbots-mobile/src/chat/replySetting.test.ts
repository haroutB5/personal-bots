import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const store = vi.hoisted(() => ({ value: null as string | null, fail: false }));
vi.mock("expo-secure-store", () => ({
  getItemAsync: async () => {
    if (store.fail) throw new Error("keystore");
    return store.value;
  },
  setItemAsync: async (_key: string, value: string) => {
    store.value = value;
  },
  deleteItemAsync: async () => {
    store.value = null;
  },
}));

import {
  loadReplySetting,
  replyDeliveryService,
  repliesStreamed,
  resetReplySettingForTests,
  saveReplySetting,
} from "./replySetting";

// oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- @effect/vitest is not a dependency of this package; the setting under test is plain promises over a store.
const settledTextOnly = () => Effect.runSync(replyDeliveryService.settledTextOnly);

/** Starts listening, then resolves with the first `count` changes heard. */
const listen = async (count: number) => {
  // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- see settledTextOnly.
  const fiber = Effect.runFork(
    replyDeliveryService.changes.pipe(Stream.take(count), Stream.runCollect),
  );
  // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- see settledTextOnly.
  await Effect.runPromise(Effect.yieldNow);
  // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- see settledTextOnly.
  return () => Effect.runPromise(Fiber.join(fiber)).then((heard) => Array.from(heard));
};

describe('"Show replies as they\'re written" (1.67.73)', () => {
  beforeEach(() => {
    resetReplySettingForTests();
    store.value = null;
    store.fail = false;
  });

  it("is off by default: replies arrive in one go and subscriptions ask for settled text", async () => {
    expect(repliesStreamed()).toBe(false);
    expect(await loadReplySetting()).toBe(false);
    expect(settledTextOnly()).toBe(true);
  });

  it("keeps the choice on this phone and reads it back", async () => {
    await saveReplySetting(true);
    expect(store.value).toBe("streamed");
    resetReplySettingForTests();
    expect(await loadReplySetting()).toBe(true);
    expect(settledTextOnly()).toBe(false);
    await saveReplySetting(false);
    expect(store.value).toBeNull();
  });

  it("a damaged store keeps the default", async () => {
    store.fail = true;
    expect(await loadReplySetting()).toBe(false);
  });

  it("tells open chats each change, once, so they resubscribe", async () => {
    const heard = await listen(2);
    await saveReplySetting(true);
    await saveReplySetting(true);
    await saveReplySetting(false);
    // Each value is the new "settled text only": false once streamed, true once back.
    expect(await heard()).toEqual([false, true]);
  });
});
