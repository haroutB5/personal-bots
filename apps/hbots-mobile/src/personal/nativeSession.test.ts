import * as NodeZlib from "node:zlib";

import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { deflateSocketFrame } from "@t3tools/shared/socketFrameDeflate";
import { splitSocketFrame } from "@t3tools/shared/socketFrameParts";

import { classifyFailure } from "../failure";
import { resetPerfOffForTest, setPerfOff } from "../perfFlags";
import type { StoredSession } from "../session";
import { connectNativeSession, withFrameParts } from "./nativeSession";

const steps = vi.hoisted(() => ({
  log: [] as Array<string>,
  warm: async () => {},
}));

vi.mock("../pairing", () => ({
  openSocketUrl: async () => {
    steps.log.push("ticket");
    return "wss://hbots.example.test/ws?wsTicket=ticket";
  },
}));

vi.mock("./networkReset", () => ({
  preconnectSocket: (wsBaseUrl: string) => {
    steps.log.push(`preconnect ${wsBaseUrl}`);
    return async () => {
      await steps.warm();
      steps.log.push("warm");
    };
  },
}));

interface SocketEvent {
  readonly code?: number;
  readonly reason?: string;
  readonly data?: string | ArrayBuffer;
}

type Listener = (event: SocketEvent) => void;

class FakeWebSocket {
  static instances: Array<FakeWebSocket> = [];
  readyState = 0;
  readonly sent: Array<string> = [];
  binaryType = "arraybuffer";
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(readonly url: string) {
    steps.log.push("socket");
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => this.emit("open", {}));
  }

  addEventListener(type: string, listener: Listener) {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3;
  }

  emit(type: string, event: SocketEvent) {
    if (type === "open") this.readyState = 1;
    if (type === "close") this.readyState = 3;
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const stored: StoredSession = {
  environmentId: "environment-1",
  label: "Laptop",
  httpBaseUrl: "https://hbots.example.test",
  wsBaseUrl: "wss://hbots.example.test",
  accessToken: "token",
  scope: "orchestration:read",
  expiresAt: 1_800_000_000_000,
  pairedAt: 1_700_000_000_000,
};

const closeWith = async (code: number, reason: string) => {
  const native = await connectNativeSession(stored, "1.67.6", () => undefined);
  await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  const socket = FakeWebSocket.instances[0];
  if (socket === undefined) throw new Error("no socket was opened");
  // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- @effect/vitest is not a dependency of this package, and closed is the Effect the app awaits.
  const failure = Effect.runPromise(Effect.flip(native.closed));
  await vi.waitFor(() => expect(socket.readyState).toBe(1));
  socket.emit("close", { code, reason });
  const error = await failure;
  await native.dispose();
  return error;
};

describe("connectNativeSession close handling", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports a 4401 close as a revoked session so the app signs out at once", async () => {
    const error = await closeWith(4401, "session_revoked");
    expect(classifyFailure(error)).toEqual({ kind: "authDead", reason: "session-revoked" });
  });

  it("keeps any other close an outage the app retries", async () => {
    const error = await closeWith(1006, "");
    expect(classifyFailure(error)).toEqual({ kind: "unreachable" });
  });
});

interface SentRequest {
  readonly _tag: "Request";
  readonly id: string;
  readonly tag: string;
}

const sentRequests = (socket: FakeWebSocket): ReadonlyArray<SentRequest> =>
  socket.sent
    .map((frame): unknown => JSON.parse(frame))
    .filter((frame): frame is SentRequest => (frame as { _tag?: unknown })._tag === "Request");

describe("connectNativeSession liveness probe", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends server.probe and never fetches the server config", async () => {
    const native = await connectNativeSession(stored, "1.67.6");
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0];
    if (socket === undefined) throw new Error("no socket was opened");
    await vi.waitFor(() => expect(socket.readyState).toBe(1));
    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- @effect/vitest is not a dependency of this package, and probe is the Effect the watchdog awaits.
    const probed = Effect.runPromise(native.session.probe);
    await vi.waitFor(() => expect(sentRequests(socket)).toHaveLength(1));
    const [request] = sentRequests(socket);
    expect(request?.tag).toBe("server.probe");
    socket.emit("message", {
      data: JSON.stringify({
        _tag: "Exit",
        requestId: request?.id,
        exit: { _tag: "Success", value: {} },
      }),
    });
    await expect(probed).resolves.toBeUndefined();
    expect(sentRequests(socket).map((sent) => sent.tag)).not.toContain("server.getConfig");
    await native.dispose();
  });

  // What apps/server/src/socketFrames.ts sends: 0x01, then raw DEFLATE of the UTF-8 text.
  const deflated = (text: string) => {
    const body = NodeZlib.deflateRawSync(Buffer.from(text, "utf8"));
    const frame = new Uint8Array(body.length + 1);
    frame[0] = 1;
    frame.set(body, 1);
    return frame.buffer;
  };

  it.each([
    ["a frame the server deflated (frameDeflate)", deflated],
    // An older server, or one with socket-deflate switched off, keeps sending text.
    ["a large text frame from a server that does not deflate", (text: string) => text],
  ])("reads %s as the text it stands for", async (_label, encode) => {
    const native = await connectNativeSession(stored, "1.67.71");
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0];
    if (socket === undefined) throw new Error("no socket was opened");
    await vi.waitFor(() => expect(socket.readyState).toBe(1));
    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- @effect/vitest is not a dependency of this package, and probe is the Effect the watchdog awaits.
    const probed = Effect.runPromise(native.session.probe);
    await vi.waitFor(() => expect(sentRequests(socket)).toHaveLength(1));
    const [request] = sentRequests(socket);
    const exit = JSON.stringify({
      _tag: "Exit",
      requestId: request?.id,
      exit: { _tag: "Success", value: { padding: "ünïcödé 🚀 ".repeat(200) } },
    });
    socket.emit("message", { data: encode(exit) });
    await expect(probed).resolves.toBeUndefined();
    await native.dispose();
  });
});

describe("connectNativeSession warm connection", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    steps.log = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });

  afterEach(() => {
    steps.warm = async () => {};
    vi.unstubAllGlobals();
  });

  it("warms the socket's host before the ticket, and opens the socket only once it is warm", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    steps.warm = () => held;
    const connecting = connectNativeSession(stored, "1.67.71");
    await vi.waitFor(() =>
      expect(steps.log).toEqual(["preconnect wss://hbots.example.test", "ticket"]),
    );
    expect(FakeWebSocket.instances).toHaveLength(0);
    release();
    const native = await connecting;
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    expect(steps.log).toEqual(["preconnect wss://hbots.example.test", "ticket", "warm", "socket"]);
    await native.dispose();
  });
});

// What apps/server/src/socketFrames.ts sends a client that asks for both: the frame split into
// 48 KB parts first, then each part deflated on its own.
const serverFrames = (text: string): Array<string | ArrayBuffer> =>
  splitSocketFrame(text).map((part) => {
    const packed = deflateSocketFrame(part, (body) =>
      NodeZlib.deflateRawSync(Buffer.from(body, "utf8")),
    );
    return typeof packed === "string" ? packed : packed.slice().buffer;
  });

const openSocket = async (version: string) => {
  const native = await connectNativeSession(stored, version);
  await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  const socket = FakeWebSocket.instances[0];
  if (socket === undefined) throw new Error("no socket was opened");
  await vi.waitFor(() => expect(socket.readyState).toBe(1));
  return { native, socket };
};

describe("connectNativeSession frame parts", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });

  afterEach(() => {
    resetPerfOffForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("adds frameParts to the ticketed URL and keeps the rest", () => {
    const url = new URL(withFrameParts("wss://hbots.example.test/ws?wsTicket=t&frameDeflate=1"));
    expect(url.searchParams.get("frameParts")).toBe("1");
    expect(url.searchParams.get("wsTicket")).toBe("t");
    expect(url.searchParams.get("frameDeflate")).toBe("1");
  });

  it("asks for parts, inflates each one, joins them, and counts every frame", async () => {
    const { native, socket } = await openSocket("1.67.72");
    expect(new URL(socket.url).searchParams.get("frameParts")).toBe("1");
    expect(native.frames).not.toBeNull();
    const before = native.frames?.count() ?? 0;
    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- @effect/vitest is not a dependency of this package, and probe is the Effect the watchdog awaits.
    const probed = Effect.runPromise(native.session.probe);
    await vi.waitFor(() => expect(sentRequests(socket)).toHaveLength(1));
    const [request] = sentRequests(socket);
    // A reply as big as the 3G proof's: about 200 KB, with characters of every UTF-8 width.
    const exit = JSON.stringify({
      _tag: "Exit",
      requestId: request?.id,
      exit: { _tag: "Success", value: { padding: "ünïcödé 🚀 log-0123456789 ".repeat(8_000) } },
    });
    const frames = serverFrames(exit);
    expect(frames.length).toBeGreaterThan(3);
    for (const data of frames) socket.emit("message", { data });
    await expect(probed).resolves.toBeUndefined();
    expect((native.frames?.count() ?? 0) - before).toBe(frames.length);
    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- @effect/vitest is not a dependency of this package, and inboundFrames is what the session reports.
    expect(Effect.runSync(native.session.inboundFrames)).toBe(native.frames?.count());
    await native.dispose();
  });

  it("with android-socket-frame-parts off asks for whole frames and gives the watchdog no counts", async () => {
    setPerfOff(["android-socket-frame-parts"]);
    const { native, socket } = await openSocket("1.67.72");
    expect(new URL(socket.url).searchParams.has("frameParts")).toBe(false);
    expect(native.frames).toBeNull();
    await native.dispose();
  });

  // The RPC ping counts any decoded frame (each part reads as one) and allows 15 s of silence on
  // a socket with parts, 5 s (the ping interval) on one without, as in 1.67.71.
  it.each([
    { parts: "on", off: [] as Array<string>, deadBy11s: false },
    { parts: "off", off: ["android-socket-frame-parts"], deadBy11s: true },
  ])(
    "with frame parts $parts, a socket silent for 11 s is dead: $deadBy11s",
    async ({ off, deadBy11s }) => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
      });
      setPerfOff(off);
      const { native } = await openSocket("1.67.72");
      let closed = false;
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- @effect/vitest is not a dependency of this package, and closed is the Effect the app awaits.
      void Effect.runPromise(Effect.flip(native.closed)).then(() => {
        closed = true;
      });
      await vi.advanceTimersByTimeAsync(11_000);
      expect(closed).toBe(deadBy11s);
      if (!deadBy11s) {
        await vi.advanceTimersByTimeAsync(10_000);
        expect(closed).toBe(true);
      }
      vi.useRealTimers();
      await native.dispose();
    },
  );
});
