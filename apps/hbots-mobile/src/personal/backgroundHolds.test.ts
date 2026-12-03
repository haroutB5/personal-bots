import type { OutboxEntry, OutboxSnapshot } from "@hbots/personal-client/composer/outbox";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  backgroundHoldAt,
  outboxNeedsSocket,
  resetBackgroundHoldsForTest,
  setVoiceCallActive,
  VOICE_CALL_TAIL_MS,
  withSendHold,
} from "./backgroundHolds";

afterEach(resetBackgroundHoldsForTest);

const entry = (id: string, status: OutboxEntry["status"]): OutboxEntry =>
  ({ id, status }) as unknown as OutboxEntry;

const outbox = (
  entries: ReadonlyArray<OutboxEntry>,
  sending: ReadonlyArray<string> = [],
): OutboxSnapshot => ({ entries, sending: new Set(sending) });

const empty = () => outbox([]);

describe("background holds", () => {
  it("hold nothing when no call runs and the outbox is empty", () => {
    expect(backgroundHoldAt(0, empty)).toBe(null);
  });

  it("hold the socket for a voice call, and for a short tail after it hangs up", () => {
    setVoiceCallActive(true, 1_000);
    expect(backgroundHoldAt(500_000, empty)).toBe("voice-call");
    setVoiceCallActive(false, 600_000);
    expect(backgroundHoldAt(600_000 + VOICE_CALL_TAIL_MS - 1, empty)).toBe("voice-call");
    expect(backgroundHoldAt(600_000 + VOICE_CALL_TAIL_MS, empty)).toBe(null);
  });

  it("a provider that never had a call holds nothing when it unmounts", () => {
    setVoiceCallActive(false, 1_000);
    expect(backgroundHoldAt(1_001, empty)).toBe(null);
  });

  it("hold the socket for a message waiting to send or being sent", () => {
    expect(outboxNeedsSocket(outbox([entry("a", "waiting")]))).toBe(true);
    expect(outboxNeedsSocket(outbox([entry("a", "failed")], ["a"]))).toBe(true);
    expect(backgroundHoldAt(0, () => outbox([entry("a", "waiting")]))).toBe("outbox");
  });

  it("hold the socket while a send from the chat box runs (its uploads and ack need it)", async () => {
    let finish: (sent: boolean) => void = () => undefined;
    const sending = withSendHold(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    expect(backgroundHoldAt(0, empty)).toBe("send");
    finish(true);
    await expect(sending).resolves.toBe(true);
    expect(backgroundHoldAt(0, empty)).toBe(null);
  });

  it("release the send hold when the send fails, and count sends that overlap", async () => {
    let fail: (cause: Error) => void = () => undefined;
    let finish: () => void = () => undefined;
    const first = withSendHold(
      () =>
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
    );
    const second = withSendHold(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    fail(new Error("upload refused"));
    await expect(first).rejects.toThrow("upload refused");
    expect(backgroundHoldAt(0, empty)).toBe("send");
    finish();
    await second;
    expect(backgroundHoldAt(0, empty)).toBe(null);
  });

  it("let a failed message wait for the owner without holding the socket", () => {
    expect(outboxNeedsSocket(outbox([entry("a", "failed"), entry("b", "failed")]))).toBe(false);
    expect(backgroundHoldAt(0, () => outbox([entry("a", "failed")]))).toBe(null);
  });
});
