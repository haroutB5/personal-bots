import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  reset: vi.fn(),
  evictPool: vi.fn(),
  preconnectSocket: vi.fn<(url: string) => Promise<boolean>>(),
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({
    reset: native.reset,
    evictPool: native.evictPool,
    preconnectSocket: native.preconnectSocket,
    isOnline: () => true,
    canReachNetwork: async () => true,
  }),
}));

import { resetPerfOffForTest, setPerfOff } from "../perfFlags";
import { evictConnectionPool, preconnectSocket, resetNetworkClient } from "./networkReset";

afterEach(() => {
  vi.useRealTimers();
  resetPerfOffForTest();
  native.reset.mockReset();
  native.evictPool.mockReset();
  native.preconnectSocket.mockReset();
});

describe("evictConnectionPool", () => {
  it("evicts the pool without cancelling calls in flight", async () => {
    native.evictPool.mockResolvedValue(true);
    await expect(evictConnectionPool()).resolves.toBeUndefined();
    expect(native.evictPool).toHaveBeenCalledTimes(1);
    expect(native.reset).not.toHaveBeenCalled();
  });
});

describe("resetNetworkClient", () => {
  it("stops waiting when the native reset never settles", async () => {
    vi.useFakeTimers();
    native.reset.mockReturnValue(new Promise<boolean>(() => {}));
    const done = resetNetworkClient();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(done).resolves.toBeUndefined();
  });

  it("waits for a reset that does settle", async () => {
    native.reset.mockResolvedValue(true);
    await expect(resetNetworkClient()).resolves.toBeUndefined();
    expect(native.reset).toHaveBeenCalledTimes(1);
  });
});

describe("preconnectSocket", () => {
  it("warms the socket's own host over https, on the tiny descriptor route", async () => {
    native.preconnectSocket.mockResolvedValue(true);
    await preconnectSocket("wss://relay.example.test/")();
    expect(native.preconnectSocket).toHaveBeenCalledWith(
      "https://relay.example.test/.well-known/t3/environment",
    );
  });

  it("keeps a plain ws base on http and its port", async () => {
    native.preconnectSocket.mockResolvedValue(true);
    await preconnectSocket("ws://10.0.2.2:3773")();
    expect(native.preconnectSocket).toHaveBeenCalledWith(
      "http://10.0.2.2:3773/.well-known/t3/environment",
    );
  });

  it("starts at once and waits until the warm connection is back in the pool", async () => {
    let finish = (_warmed: boolean) => {};
    native.preconnectSocket.mockReturnValue(
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
    );
    const wait = preconnectSocket("wss://relay.example.test/");
    expect(native.preconnectSocket).toHaveBeenCalledTimes(1);
    let done = false;
    const waited = wait().then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    finish(true);
    await waited;
    expect(done).toBe(true);
  });

  it("stops waiting after 3 s for a preconnect that never settles", async () => {
    vi.useFakeTimers();
    native.preconnectSocket.mockReturnValue(new Promise<boolean>(() => {}));
    let done = false;
    const waited = preconnectSocket("wss://relay.example.test/")().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waited;
    expect(done).toBe(true);
  });

  it("never rejects when the native preconnect does", async () => {
    native.preconnectSocket.mockRejectedValue(new Error("bridge gone"));
    await expect(preconnectSocket("wss://relay.example.test/")()).resolves.toBeUndefined();
  });

  it("does nothing for a base it cannot read", async () => {
    await expect(preconnectSocket("not a url")()).resolves.toBeUndefined();
    expect(native.preconnectSocket).not.toHaveBeenCalled();
  });

  it("with android-socket-preconnect off, opens nothing and does not wait", async () => {
    setPerfOff(["android-socket-preconnect"]);
    await expect(preconnectSocket("wss://relay.example.test/")()).resolves.toBeUndefined();
    expect(native.preconnectSocket).not.toHaveBeenCalled();
  });
});
