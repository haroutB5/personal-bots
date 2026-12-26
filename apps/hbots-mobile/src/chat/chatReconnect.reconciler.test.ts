/**
 * A chat left open while the laptop goes away and comes back, through the real connection loop
 * (createNativePersonal), the real thread sync and the hooks the chat screen uses. Only the
 * socket is fake. On 26 Dec 2026 an open chat's saved copy looked live during a server crash.
 */
import { setDisplayTimeZone } from "@hbots/personal-client/time/displayTimeZone";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  v2Projection,
  v2ThreadId,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";

vi.hoisted(() => {
  (globalThis as { __DEV__?: boolean }).__DEV__ = false;
});

interface FakeSocket {
  readonly close: () => void;
  readonly frame: () => void;
  /** Every `orchestration.subscribeThread` on this socket: its resume point. */
  readonly subscribes: Array<number | undefined>;
  readonly send: (item: unknown) => void;
}

const laptop = {
  sockets: [] as FakeSocket[],
  down: false,
  /** The socket is dead but nobody was told: it never closes and probes get no answer. */
  silent: false,
};

vi.mock("../personal/nativeSession", () => ({
  environmentIdOf: (stored: { environmentId: string }) => stored.environmentId,
  connectNativeSession: async (
    _stored: unknown,
    _appVersion: string,
    _onProviders: unknown,
    _signal: unknown,
    onFrame?: () => void,
  ) => {
    if (laptop.down) throw new Error("laptop away");
    let inbound: Queue.Queue<never> | null = null;
    let close = () => {};
    const closed = new Promise<void>((resolve) => {
      close = resolve;
    });
    const socket: FakeSocket = {
      close,
      frame: () => onFrame?.(),
      subscribes: [],
      send: (item) => {
        onFrame?.();
        if (inbound !== null) Queue.offerUnsafe(inbound, item as never);
      },
    };
    laptop.sockets.push(socket);
    const probe = Effect.suspend(() => (laptop.silent ? Effect.never : Effect.void));
    return {
      session: {
        client: {
          [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: { afterSequence?: number }) => {
            socket.subscribes.push(input.afterSequence);
            return Stream.unwrap(
              Queue.unbounded<never>().pipe(
                Effect.map((queue) => {
                  inbound = queue;
                  return Stream.fromQueue(queue);
                }),
              ),
            );
          },
        },
        initialConfig: Effect.succeed({}),
        ready: Effect.void,
        probe,
        inboundFrames: Effect.succeed(0),
        awaitingReply: Effect.succeed(false),
        closed: Effect.never,
      },
      closed: Effect.promise(() => closed),
      frames: null,
      dispose: async () => undefined,
    };
  },
}));
vi.mock("../personal/networkReset", () => ({
  phoneHasInternet: async () => true,
  resetNetworkClient: async () => undefined,
  preconnectSocket: () => async () => undefined,
}));
vi.mock("../personal/nativeCache", () => ({
  createNativeEnvironmentCache: () => ({
    loadThread: () => Effect.succeed(Option.none()),
    saveThread: () => Effect.void,
    saveThreadIfNewer: () => Effect.succeed(false),
    removeThread: () => Effect.void,
  }),
}));
vi.mock("../personal/threadSnapshotLoader", () => ({
  threadSnapshotLoader: () => ({ load: () => Effect.succeed({ _tag: "unavailable" }) }),
}));
vi.mock("../platform/nativePorts", () => ({
  createNativePorts: () => ({
    kv: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  }),
}));
vi.mock("./replySetting", () => ({
  loadReplySetting: async () => true,
  replyDeliveryService: { settledTextOnly: Effect.succeed(true), changes: Stream.empty },
}));
vi.mock("./composerSendModel", () => ({ wipeOutgoingThread: () => [] }));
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

const { createNativePersonal } = await import("../personal/nativePersonalClient");
const { createChatEnvironment, useThreadDetailView, useThreadRef } =
  await import("./chatEnvironment");
const { headerForFreshness } = await import("./linkFreshness");
const { useChatSyncedAt } = await import("./useChatSyncedAt");
const { useLinkFreshness } = await import("./useLinkFreshness");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const stored = {
  environmentId: "env-1",
  label: "Laptop",
  httpBaseUrl: "https://laptop.example",
  wsBaseUrl: "wss://laptop.example",
  accessToken: "token",
  expiresAt: 4_102_444_800_000,
  scope: "",
} as never;

/** What the chat last said while its bot ran a command. */
const WORKING = {
  botName: "Opusito",
  chatTitle: "Speed",
  muted: false,
  muteLabel: null,
  contextBadge: null,
  state: "working",
  stateLabel: "Working",
  modelLabel: "Opus 5.6 · H",
  thinking: false,
  workingInBackground: false,
  queuePaused: false,
  liveLine: "Running a command",
} as const;

type Native = ReturnType<typeof createNativePersonal>;
let native: Native | null = null;
let tree: ReactTestRenderer | null = null;
/** Every header line the open chat showed, in order, without repeats. */
let shown: string[] = [];

function OpenChat({
  target,
  chat,
}: {
  readonly target: Native;
  readonly chat: ReturnType<typeof createChatEnvironment>;
}) {
  const connection = target.useConnectionState();
  const view = useThreadDetailView(chat, useThreadRef(target.environmentId, v2ThreadId));
  const synced = connection.phase === "connected" && view.status === "live";
  const freshness = useLinkFreshness(target, {
    subject: v2ThreadId,
    synced,
    unconfirmedWork: true,
  });
  const syncedAtMs = useChatSyncedAt(target, v2ThreadId, {
    synced,
    sequence: view.state.sequence,
  });
  const header = headerForFreshness(WORKING, freshness, {
    syncedAtMs,
    nowMs: NOW,
    timeZone: "Europe/Kyiv",
  });
  const detail = header.liveLine ?? header.modelLabel;
  const line = detail === null ? header.stateLabel : `${header.stateLabel} · ${detail}`;
  if (shown.at(-1) !== line) shown.push(line);
  return null;
}

const pass = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let round = 0; round < 20; round += 1) await vi.advanceTimersByTimeAsync(0);
  });

/** 19:35:10 on the phone. */
const NOW = Date.UTC(2026, 11, 26, 17, 35, 10);

const LIVE = "Working · Running a command";

/** Opens the chat on a running server, synced at sequence 7. */
async function openLiveChat(): Promise<void> {
  native = createNativePersonal(stored, "1.67.99");
  const target = native;
  const chat = createChatEnvironment(target);
  await pass(0);
  act(() => {
    tree = create(createElement(OpenChat, { target, chat }));
  });
  await pass(0);
  expect(laptop.sockets).toHaveLength(1);
  expect(laptop.sockets[0]!.subscribes).toHaveLength(1);
  laptop.sockets[0]!.send({ kind: "snapshot", snapshotSequence: 7, projection: v2Projection });
  laptop.sockets[0]!.send({ kind: "synchronized" });
  await pass(100);
  expect(shown.at(-1)).toBe(LIVE);
  shown = [LIVE];
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    now: NOW,
  });
  setDisplayTimeZone("Europe/Kyiv");
  laptop.sockets.length = 0;
  laptop.down = false;
  laptop.silent = false;
  shown = [];
});

afterEach(async () => {
  act(() => tree?.unmount());
  tree = null;
  await native?.dispose();
  native = null;
  vi.useRealTimers();
});

describe("a chat left open over a server restart", () => {
  it("says offline with its age, then updating, then goes on live, and resubscribes at once", async () => {
    await openLiveChat();

    laptop.down = true;
    laptop.sockets[0]!.close();
    // `act` draws at its end, so the drop is drawn before the clock moves.
    await pass(0);
    await pass(1_900);
    expect(shown).toEqual([LIVE]);
    await pass(200);
    expect(shown).toEqual([LIVE, "Offline · last updated 19:35"]);

    // Forty seconds of failed retries: the line stands still.
    await pass(40_000);
    expect(shown).toEqual([LIVE, "Offline · last updated 19:35"]);

    laptop.down = false;
    while (laptop.sockets.length < 2) await pass(250);
    // No timer has moved since the new socket opened, and the chat already asked for its news.
    expect(laptop.sockets[1]!.subscribes).toEqual([7]);
    expect(shown.at(-1)).toBe("Updating…");

    laptop.sockets[1]!.send({ kind: "synchronized" });
    await pass(100);
    expect(shown).toEqual([LIVE, "Offline · last updated 19:35", "Updating…", LIVE]);
  });

  it("shows nothing at all for a drop that is over within two seconds", async () => {
    await openLiveChat();
    laptop.sockets[0]!.close();
    await pass(0);
    while (laptop.sockets.length < 2) await pass(100);
    laptop.sockets[1]!.send({ kind: "synchronized" });
    await pass(5_000);
    expect(shown).toEqual([LIVE]);
  });

  it("notices a socket that died without a word within 13 seconds, and resubscribes", async () => {
    await openLiveChat();
    laptop.silent = true;
    for (let waited = 0; waited < 13_000; waited += 250) await pass(250);
    expect(laptop.sockets).toHaveLength(2);
    laptop.silent = false;
    expect(laptop.sockets[1]!.subscribes).toEqual([7]);
  });

  it("resubscribes after every one of ten restarts", async () => {
    await openLiveChat();
    for (let restart = 1; restart <= 10; restart += 1) {
      laptop.down = true;
      laptop.sockets.at(-1)!.close();
      await pass(5_000);
      laptop.down = false;
      while (laptop.sockets.length < restart + 1) await pass(250);
      expect(laptop.sockets.at(-1)!.subscribes).toEqual([7]);
      laptop.sockets.at(-1)!.send({ kind: "synchronized" });
      await pass(100);
      expect(shown.at(-1)).toBe(LIVE);
    }
  });
});
