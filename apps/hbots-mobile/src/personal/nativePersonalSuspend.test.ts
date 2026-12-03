import * as Effect from "effect/Effect";
import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

/**
 * The real connection loop (createNativePersonal) with a fake socket: what suspendConnection and
 * resumeConnection do to it (android-background-suspend, backgroundSuspend.ts).
 */

interface FakeSocket {
  readonly id: number;
  disposed: boolean;
  readonly frame: () => void;
}

vi.hoisted(() => {
  (globalThis as { __DEV__?: boolean }).__DEV__ = false;
});

const sockets: Array<FakeSocket> = [];
let connectError: Error | null = null;

vi.mock("./nativeSession", () => ({
  environmentIdOf: (stored: { environmentId: string }) => stored.environmentId,
  connectNativeSession: async (
    _stored: unknown,
    _appVersion: string,
    _onProviders: unknown,
    _signal: unknown,
    onFrame?: () => void,
  ) => {
    if (connectError !== null) throw connectError;
    const socket: FakeSocket = {
      id: sockets.length + 1,
      disposed: false,
      frame: () => onFrame?.(),
    };
    sockets.push(socket);
    return {
      session: { probe: Effect.void },
      closed: Effect.never,
      frames: null,
      dispose: async () => {
        socket.disposed = true;
      },
    };
  },
}));
vi.mock("./networkReset", () => ({
  phoneHasInternet: async () => true,
  resetNetworkClient: vi.fn(async () => undefined),
  preconnectSocket: () => async () => undefined,
}));
vi.mock("./nativeCache", () => ({ createNativeEnvironmentCache: () => ({}) }));
vi.mock("./threadSnapshotLoader", () => ({ threadSnapshotLoader: () => ({}) }));
vi.mock("../platform/nativePorts", () => ({
  createNativePorts: () => ({
    kv: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  }),
}));
vi.mock("../chat/replySetting", () => ({
  loadReplySetting: async () => true,
  replyDeliveryService: {},
}));
vi.mock("../chat/composerSendModel", () => ({ wipeOutgoingThread: () => [] }));
vi.mock("../settings/rescueRebootStore", () => ({
  loadRescueReboot: async () => null,
  saveRescueReboot: async () => undefined,
}));
vi.mock("../authorizedRequest", () => ({
  authorizationHeaders: async () => ({}),
  authorizedFetch: async () => new Response("{}", { status: 404 }),
  bearerTokenFetch: async () => new Response("{}", { status: 404 }),
}));
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
  Platform: {
    OS: "android",
    select: (choices: { android?: unknown; default?: unknown }) =>
      choices.android ?? choices.default,
  },
  NativeModules: {},
}));
vi.mock("../computer/liveViewAccess", () => ({ liveViewURLs: async () => ({}) }));
vi.mock("expo-secure-store", () => ({}));
vi.mock("expo-crypto", () => ({ getRandomBytes: (size: number) => new Uint8Array(size) }));
vi.mock("expo/fetch", () => ({ fetch: globalThis.fetch }));
vi.mock("@hbots/personal-client/composer/outboxBlobs", () => ({
  deleteOutboxBlobs: async () => undefined,
}));

const { createNativePersonal } = await import("./nativePersonalClient");
const { resetNetworkClient } = await import("./networkReset");

const stored = {
  environmentId: "env-1",
  label: "Laptop",
  httpBaseUrl: "https://laptop.example",
  wsBaseUrl: "wss://laptop.example",
  accessToken: "token",
  // 2100-01-01: a token that never expires during the test.
  expiresAt: 4_102_444_800_000,
  scope: "",
} as never;

type Native = ReturnType<typeof createNativePersonal>;

let native: Native | null = null;

/** Lets promise chains and zero-delay timers run, without moving the clock. */
const flush = async (rounds = 20) => {
  for (let i = 0; i < rounds; i += 1) await vi.advanceTimersByTimeAsync(0);
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Every phase the screens' connection hook (useConnectionState) renders, in order. */
function renderPhases(target: Native): {
  readonly seen: Array<string>;
  readonly unmount: () => void;
} {
  const seen: Array<string> = [];
  function Probe() {
    const phase = target.useConnectionState().phase;
    if (seen.at(-1) !== phase) seen.push(phase);
    return null;
  }
  let tree: ReactTestRenderer | null = null;
  act(() => {
    tree = create(createElement(Probe));
  });
  return { seen, unmount: () => act(() => tree?.unmount()) };
}

const settle = async () => {
  await act(async () => {
    await flush();
  });
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  sockets.length = 0;
  connectError = null;
  vi.mocked(resetNetworkClient).mockClear();
});

afterEach(async () => {
  await native?.dispose();
  native = null;
  vi.useRealTimers();
});

/** Ten minutes of timers (watchdog probes, backoff waits, the network watch) going off. */
const tenMinutesPass = () => vi.advanceTimersByTimeAsync(10 * 60_000);

describe("background suspension in the connection loop", () => {
  it("closes the open socket and opens no other while suspended", async () => {
    native = createNativePersonal(stored, "1.67.83");
    await flush();
    expect(sockets).toHaveLength(1);
    expect(native.readConnection().connected).toBe(true);

    native.suspendConnection();
    await flush();
    expect(sockets[0]?.disposed).toBe(true);
    expect(native.readConnection().connected).toBe(false);
    // No reconnect, however long it stays suspended.
    await tenMinutesPass();
    await flush();
    expect(sockets).toHaveLength(1);
    // A closed-for-background socket is not an outage: the network client is not reset.
    expect(resetNetworkClient).not.toHaveBeenCalled();
  });

  it("shows connecting, never offline, from suspend to resume (no offline banner)", async () => {
    native = createNativePersonal(stored, "1.67.83");
    await flush();
    const phases = renderPhases(native);
    await settle();
    native.suspendConnection();
    await settle();
    native.resumeConnection();
    await settle();
    phases.unmount();
    expect(phases.seen).toEqual(["connected", "connecting", "connected"]);
  });

  it("reopens at once on resume, with no backoff wait", async () => {
    native = createNativePersonal(stored, "1.67.83");
    await flush();
    native.suspendConnection();
    await flush();
    native.resumeConnection();
    // No timer moves: a reconnect that waited for a backoff would not have happened yet.
    await flush();
    expect(sockets).toHaveLength(2);
    expect(sockets[1]?.disposed).toBe(false);
    expect(native.readConnection().connected).toBe(true);
  });

  it("reconnects at once when the app comes back while the socket is still closing", async () => {
    native = createNativePersonal(stored, "1.67.83");
    await flush();
    native.suspendConnection();
    native.resumeConnection();
    await flush();
    expect(sockets[0]?.disposed).toBe(true);
    expect(sockets).toHaveLength(2);
    expect(native.readConnection().connected).toBe(true);
  });

  it("suspends and resumes again and again", async () => {
    native = createNativePersonal(stored, "1.67.83");
    await flush();
    for (let round = 1; round <= 3; round += 1) {
      native.suspendConnection();
      await flush();
      expect(sockets.filter((socket) => !socket.disposed)).toHaveLength(0);
      native.resumeConnection();
      await flush();
      expect(sockets).toHaveLength(round + 1);
      expect(sockets.filter((socket) => !socket.disposed)).toHaveLength(1);
    }
  });

  it("stays down while suspended during a failed connect's backoff, then reconnects on resume", async () => {
    connectError = new Error("laptop away");
    native = createNativePersonal(stored, "1.67.83");
    await flush();
    expect(sockets).toHaveLength(0);
    native.suspendConnection();
    connectError = null;
    await tenMinutesPass();
    await flush();
    expect(sockets).toHaveLength(0);
    native.resumeConnection();
    await flush();
    expect(sockets).toHaveLength(1);
    expect(native.readConnection().connected).toBe(true);
  });

  it("passes every inbound frame to the frame listeners until they stop", async () => {
    native = createNativePersonal(stored, "1.67.83");
    await flush();
    let frames = 0;
    const stop = native.subscribeFrames(() => {
      frames += 1;
    });
    sockets[0]?.frame();
    sockets[0]?.frame();
    stop();
    sockets[0]?.frame();
    expect(frames).toBe(2);
  });

  it("resume without a suspension changes nothing", async () => {
    native = createNativePersonal(stored, "1.67.83");
    await flush();
    native.resumeConnection();
    await flush();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.disposed).toBe(false);
  });

  it("a dispose while suspended ends the loop", async () => {
    native = createNativePersonal(stored, "1.67.83");
    await flush();
    native.suspendConnection();
    await flush();
    await native.dispose();
    native.resumeConnection();
    await flush();
    expect(sockets).toHaveLength(1);
    native = null;
  });
});
