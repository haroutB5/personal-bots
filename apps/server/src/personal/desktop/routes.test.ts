// oxlint-disable effecttsgo/global-timers -- The socket handler is callback-based; the tests wait on its promises.
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPhoneClientScopes,
  AuthSessionId,
  mcpClientScopes,
  type AuthEnvironmentScope,
  type PersonalDesktopViewMessage,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { EnvironmentAuth, ServerAuthMissingCredentialError } from "../../auth/EnvironmentAuth.ts";
import { SessionStore } from "../../auth/SessionStore.ts";
import type { LiveViewer } from "./DesktopLiveView.ts";
import {
  PersonalDesktop,
  PersonalDesktopActionError,
  REMOTE_LOCKED_DETAIL,
  type RemoteControlOptions,
  type RemoteControlSession,
} from "./PersonalDesktop.ts";
import { REMOTE_INPUT_BACKLOG, type RemoteFocus } from "./desktopRemote.ts";
import {
  CONTROL_OWNER_ONLY_DETAIL,
  INPUT_BACKLOG_DETAIL,
  makeDesktopSocketHandler,
  personalDesktopStreamRouteLayer,
  sessionMayControlDesktop,
} from "./routes.ts";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const dispose of disposers.splice(0)) await dispose();
});

const fixture = (auth: "missing" | ReadonlyArray<AuthEnvironmentScope>) => {
  const calls = { watch: 0 };
  const { handler, dispose } = HttpRouter.toWebHandler(
    personalDesktopStreamRouteLayer.pipe(
      Layer.provideMerge(
        Layer.succeed(EnvironmentAuth, {
          authenticateWebSocketUpgrade: () =>
            auth === "missing"
              ? Effect.fail(new ServerAuthMissingCredentialError({}))
              : Effect.succeed({
                  sessionId: AuthSessionId.make("session-1"),
                  subject: "test",
                  method: "bearer-access-token",
                  scopes: auth,
                }),
        } as unknown as EnvironmentAuth["Service"]),
      ),
      Layer.provideMerge(
        Layer.succeed(SessionStore, {
          awaitInvalidation: () => Effect.never,
        } as unknown as SessionStore["Service"]),
      ),
      Layer.provideMerge(
        Layer.succeed(PersonalDesktop, {
          watch: () =>
            Effect.sync(() => {
              calls.watch++;
              return null;
            }),
        } as unknown as PersonalDesktop["Service"]),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer)),
    ),
    { disableLogger: true },
  );
  disposers.push(dispose);
  return { handler, calls };
};

const STREAM_URL = "http://t3.test/api/personal/desktop/stream";

describe("who may take control of the PC", () => {
  it("is the owner's own sign-in, never an MCP client or a session without maintain", () => {
    expect(sessionMayControlDesktop({ subject: "owner", scopes: AuthPhoneClientScopes })).toBe(
      true,
    );
    for (const access of ["read-only", "auto", "full-access"] as const) {
      expect(sessionMayControlDesktop({ subject: "owner", scopes: mcpClientScopes(access) })).toBe(
        false,
      );
    }
    expect(sessionMayControlDesktop({ subject: "mcp-client", scopes: AuthPhoneClientScopes })).toBe(
      false,
    );
    expect(
      sessionMayControlDesktop({
        subject: "owner",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      }),
    ).toBe(false);
    expect(
      sessionMayControlDesktop({ subject: "owner", scopes: [AuthEnvironmentMaintainScope] }),
    ).toBe(true);
  });
});

describe("personal desktop live view route", () => {
  it("rejects an unauthenticated upgrade before any capture starts", async () => {
    const { handler, calls } = fixture("missing");
    const response = await handler(new Request(STREAM_URL, { headers: { upgrade: "websocket" } }));
    expect(response.status).toBe(401);
    expect(calls.watch).toBe(0);
  });

  it("needs operate scope: a read-only session cannot watch the PC", async () => {
    const { handler, calls } = fixture([AuthOrchestrationReadScope]);
    const response = await handler(new Request(STREAM_URL, { headers: { upgrade: "websocket" } }));
    expect(response.status).toBe(403);
    expect(calls.watch).toBe(0);
  });

  it("requires a websocket upgrade from an authorised session", async () => {
    const { handler, calls } = fixture([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]);
    const response = await handler(new Request(STREAM_URL));
    expect(response.status).toBe(426);
    expect(calls.watch).toBe(0);
  });
});

const point = { x: 10, y: 10, frameWidth: 1170, frameHeight: 731 };

function socketFixture(
  options: {
    takeFails?: PersonalDesktopActionError;
    focus?: () => Promise<RemoteFocus | null>;
    regions?: RemoteControlSession["regions"];
    onSend?: (message: PersonalDesktopViewMessage) => void;
    /** Each take waits for the next of these, so a test can act while it is on its way. */
    takeGates?: Array<Promise<void>>;
    /** The socket's session is the owner's (default yes). */
    canControl?: boolean;
  } = {},
) {
  const seen: string[] = [];
  const sent: PersonalDesktopViewMessage[] = [];
  const inputs: unknown[] = [];
  const ends: string[] = [];
  let clock = 0;
  let controlOptions: RemoteControlOptions | null = null;
  let active = false;
  let pending = 0;
  let takes = 0;
  const viewer: LiveViewer = {
    ack: () => seen.push("ack"),
    setViewport: (width, height) => seen.push(`viewport ${width}x${height}`),
    setControl: (on) => seen.push(`control ${on}`),
    nudge: () => seen.push("nudge"),
    detach: () => seen.push("detach"),
    stats: () => ({
      frames: 0,
      bytes: 0,
      captures: 0,
      unchanged: 0,
      locked: 0,
      captureMsTotal: 0,
      startedAt: 0,
    }),
  };
  const session = {
    input: (input: unknown): Promise<void> => {
      inputs.push(input);
      return Promise.resolve();
    },
    end: (reason: "released" | "closed") => {
      active = false;
      ends.push(reason);
    },
    active: () => active,
    pending: () => pending,
  };
  const handler = makeDesktopSocketHandler({
    viewer,
    canControl: options.canControl ?? true,
    desktop: {
      takeControl: (takeOptions) => {
        takes++;
        controlOptions = takeOptions;
        const gate = options.takeGates?.shift() ?? Promise.resolve();
        return Effect.promise(() => gate).pipe(
          Effect.flatMap(() => {
            if (options.takeFails !== undefined) return Effect.fail(options.takeFails);
            active = true;
            return Effect.succeed({
              input: (input) => session.input(input),
              end: (reason) => session.end(reason),
              active: () => session.active(),
              pending: () => session.pending(),
              ...(options.focus === undefined ? {} : { focus: options.focus }),
              ...(options.regions === undefined ? {} : { regions: options.regions }),
            } satisfies RemoteControlSession);
          }),
        );
      },
    },
    send: (message) => {
      sent.push(message);
      options.onSend?.(message);
    },
    now: () => clock,
    focusCheckMs: { first: 1, again: 10 },
  });
  const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
  return {
    handler,
    seen,
    sent,
    inputs,
    ends,
    flush,
    session,
    setClock: (value: number) => {
      clock = value;
    },
    setPending: (value: number) => {
      pending = value;
    },
    takes: () => takes,
    endFromServer: (detail: string) => {
      active = false;
      controlOptions?.onEnded("idle", detail);
    },
  };
}

const json = (value: unknown) => JSON.stringify(value);

describe("personal desktop live view socket", () => {
  it("delivers the initial map before granting interactive control, even after repeated requests", async () => {
    const requested = Promise.withResolvers<void>();
    const map =
      Promise.withResolvers<Awaited<ReturnType<NonNullable<RemoteControlSession["regions"]>>>>();
    const granted = Promise.withResolvers<void>();
    const socket = socketFixture({
      regions: () => {
        requested.resolve();
        return map.promise;
      },
      onSend: (message) => {
        if (message._tag === "Control" && message.on) granted.resolve();
      },
    });
    socket.handler.handle(json({ _tag: "Control", on: true }));
    await requested.promise;
    socket.handler.handle(json({ _tag: "Control", on: true }));
    expect(socket.sent).toEqual([]);
    const rects = [{ rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 } }];
    map.resolve(rects);
    await granted.promise;
    expect(socket.sent).toEqual([
      { _tag: "EditableRegions", rects },
      { _tag: "Control", on: true },
    ]);
    socket.handler.close();
  });

  it("while watching, acts on acks and the viewport box and refuses input without doing anything", async () => {
    const socket = socketFixture();
    socket.handler.handle(json({ _tag: "Ack" }));
    socket.handler.handle(json({ _tag: "Viewport", width: 1170, height: 731 }));
    socket.handler.handle(json({ _tag: "Pointer", action: "click", ...point }));
    socket.handler.handle(json({ _tag: "Text", text: "hi" }));
    socket.handler.handle("not json");
    socket.handler.handle(json({ _tag: "Pointer", action: "tap", x: 5, y: 5 }));
    await socket.flush();
    expect(socket.seen).toEqual(["ack", "viewport 1170x731"]);
    expect(socket.inputs).toEqual([]);
    // One refusal (they are spaced out), and silence for malformed messages.
    expect(socket.sent).toEqual([
      { _tag: "InputRefused", detail: "You're not controlling the PC. Turn on Control first." },
    ]);
  });

  it("takes control, forwards input, asks for a fresh frame after each, and hands back", async () => {
    const socket = socketFixture();
    socket.handler.handle(json({ _tag: "Control", on: true }));
    await socket.flush();
    expect(socket.sent).toEqual([{ _tag: "Control", on: true }]);
    expect(socket.seen).toEqual(["control true"]);

    socket.handler.handle(json({ _tag: "Pointer", action: "click", ...point, count: 2 }));
    socket.handler.handle(json({ _tag: "Keys", keys: "ctrl+c" }));
    await socket.flush();
    expect(socket.inputs).toHaveLength(2);
    expect(socket.seen.filter((entry) => entry === "nudge")).toHaveLength(2);

    socket.handler.handle(json({ _tag: "Control", on: false }));
    expect(socket.ends).toEqual(["released"]);
    expect(socket.sent.at(-1)).toEqual({ _tag: "Control", on: false });
    expect(socket.seen.at(-1)).toBe("control false");
  });

  it("takes control again when the app asks after cancelling a take still on its way", async () => {
    const first = Promise.withResolvers<void>();
    const socket = socketFixture({ takeGates: [first.promise] });
    socket.handler.handle(json({ _tag: "Control", on: true }));
    socket.handler.handle(json({ _tag: "Control", on: false }));
    socket.handler.handle(json({ _tag: "Control", on: true }));
    first.resolve();
    await socket.flush();
    expect(socket.ends).toEqual(["closed"]);
    expect(socket.sent).toEqual([
      { _tag: "Control", on: false },
      { _tag: "Control", on: true },
    ]);
    expect(socket.seen).toEqual(["control true"]);
  });

  it("stays off after a Cancel when the app does not ask again", async () => {
    const first = Promise.withResolvers<void>();
    const socket = socketFixture({ takeGates: [first.promise] });
    socket.handler.handle(json({ _tag: "Control", on: true }));
    socket.handler.handle(json({ _tag: "Control", on: false }));
    first.resolve();
    await socket.flush();
    expect(socket.ends).toEqual(["closed"]);
    expect(socket.sent).toEqual([{ _tag: "Control", on: false }]);
    expect(socket.seen).toEqual([]);

    const refused = Promise.withResolvers<void>();
    const failing = socketFixture({
      takeGates: [refused.promise],
      takeFails: new PersonalDesktopActionError({ kind: "locked", reason: REMOTE_LOCKED_DETAIL }),
    });
    failing.handler.handle(json({ _tag: "Control", on: true }));
    failing.handler.handle(json({ _tag: "Control", on: false }));
    refused.resolve();
    await failing.flush();
    // The Cancel already said Control off; the late refusal says nothing more.
    expect(failing.sent).toEqual([{ _tag: "Control", on: false }]);
  });

  it("hands control back when the socket closes", async () => {
    const socket = socketFixture();
    socket.handler.handle(json({ _tag: "Control", on: true }));
    await socket.flush();
    socket.handler.close();
    expect(socket.ends).toEqual(["closed"]);
  });

  it("says why when control is refused or ends on the server's side", async () => {
    const refused = socketFixture({
      takeFails: new PersonalDesktopActionError({ kind: "locked", reason: REMOTE_LOCKED_DETAIL }),
    });
    refused.handler.handle(json({ _tag: "Control", on: true }));
    await refused.flush();
    expect(refused.sent).toEqual([{ _tag: "Control", on: false, detail: REMOTE_LOCKED_DETAIL }]);

    const ended = socketFixture();
    ended.handler.handle(json({ _tag: "Control", on: true }));
    await ended.flush();
    ended.endFromServer("Remote control ended after 2 minutes without input.");
    expect(ended.sent.at(-1)).toEqual({
      _tag: "Control",
      on: false,
      detail: "Remote control ended after 2 minutes without input.",
    });
    expect(ended.seen.at(-1)).toBe("control false");
  });

  it("rate-limits input: a flood of clicks is cut off, and moves past a backlog are dropped", async () => {
    const socket = socketFixture();
    socket.handler.handle(json({ _tag: "Control", on: true }));
    await socket.flush();
    // Batches the PC answers at once, so only the rate limit (not a full queue) cuts in.
    for (let batch = 0; batch < 10; batch++) {
      for (let index = 0; index < 10; index++) {
        socket.handler.handle(json({ _tag: "Pointer", action: "click", ...point }));
      }
      await socket.flush();
    }
    expect(socket.inputs).toHaveLength(60);
    expect(socket.sent.filter((message) => message._tag === "InputRefused")).toEqual([
      { _tag: "InputRefused", detail: "Too many inputs at once; that one was skipped." },
    ]);
    // A second later the bucket has refilled; a move behind a backlog is still dropped.
    socket.setClock(1_000);
    socket.setPending(10);
    socket.handler.handle(json({ _tag: "Pointer", action: "move", ...point }));
    socket.handler.handle(json({ _tag: "Pointer", action: "up", ...point }));
    await socket.flush();
    expect(socket.inputs).toHaveLength(61);
    expect((socket.inputs.at(-1) as { action: string }).action).toBe("up");
  });

  it("refuses Control to a session that is not the owner's, and its inputs do nothing", async () => {
    const socket = socketFixture({ canControl: false });
    socket.handler.handle(json({ _tag: "Control", on: true }));
    await socket.flush();
    expect(socket.takes()).toBe(0);
    expect(socket.sent).toEqual([
      { _tag: "Control", on: false, detail: CONTROL_OWNER_ONLY_DETAIL },
    ]);
    socket.setClock(5_000);
    socket.handler.handle(json({ _tag: "Pointer", action: "click", ...point }));
    socket.handler.handle(json({ _tag: "Keys", keys: "win" }));
    await socket.flush();
    expect(socket.inputs).toEqual([]);
    expect(socket.sent.at(-1)).toEqual({
      _tag: "InputRefused",
      detail: "You're not controlling the PC. Turn on Control first.",
    });
    // Watching still works.
    socket.handler.handle(json({ _tag: "Ack" }));
    expect(socket.seen).toEqual(["ack"]);
    socket.handler.close();
  });

  it("caps the queue for every input kind while the PC is slow to answer", async () => {
    const socket = socketFixture();
    socket.handler.handle(json({ _tag: "Control", on: true }));
    await socket.flush();
    const waiting: Array<() => void> = [];
    socket.session.input = (input: unknown) => {
      socket.inputs.push(input);
      return new Promise<void>((resolve) => waiting.push(resolve));
    };
    const refusals = () =>
      socket.sent.filter((message) => message._tag === "InputRefused").map((m) => m.detail);
    // Text: a few at most, then refused (not silently lost).
    for (let index = 0; index < REMOTE_INPUT_BACKLOG.text + 2; index++) {
      socket.handler.handle(json({ _tag: "Text", text: `word ${index}` }));
    }
    expect(socket.inputs).toHaveLength(REMOTE_INPUT_BACKLOG.text);
    expect(refusals()).toEqual([INPUT_BACKLOG_DETAIL]);
    // Scrolls fill their own lane, then are dropped without a word.
    socket.setClock(2_000);
    for (let index = 0; index < REMOTE_INPUT_BACKLOG.scroll + 3; index++) {
      socket.handler.handle(json({ _tag: "Scroll", deltaX: 0, deltaY: 120, ...point }));
    }
    expect(socket.inputs).toHaveLength(REMOTE_INPUT_BACKLOG.text + REMOTE_INPUT_BACKLOG.scroll);
    expect(refusals()).toEqual([INPUT_BACKLOG_DETAIL]);
    // Presses past their cap are refused; releases still go through.
    socket.setClock(4_000);
    for (let index = 0; index < REMOTE_INPUT_BACKLOG.press + 1; index++) {
      socket.handler.handle(json({ _tag: "Pointer", action: "down", ...point }));
    }
    expect(refusals()).toEqual([INPUT_BACKLOG_DETAIL, INPUT_BACKLOG_DETAIL]);
    socket.handler.handle(json({ _tag: "Pointer", action: "up", ...point }));
    expect((socket.inputs.at(-1) as { action: string }).action).toBe("up");
    const sentSoFar = socket.inputs.length;
    // Once the PC answers, that lane has room again.
    for (const resolve of waiting.splice(0)) resolve();
    await socket.flush();
    socket.setClock(6_000);
    socket.handler.handle(json({ _tag: "Text", text: "again" }));
    expect(socket.inputs).toHaveLength(sentSoFar + 1);
    for (const resolve of waiting.splice(0)) resolve();
    socket.handler.close();
  });

  it("passes on why an input was refused", async () => {
    const socket = socketFixture();
    socket.handler.handle(json({ _tag: "Control", on: true }));
    await socket.flush();
    socket.session.input = () =>
      Promise.reject(
        new PersonalDesktopActionError({
          kind: "invalid",
          reason: "That point is outside the picture of your PC.",
        }),
      );
    socket.handler.handle(json({ _tag: "Pointer", action: "click", ...point }));
    await socket.flush();
    expect(socket.sent.at(-1)).toEqual({
      _tag: "InputRefused",
      detail: "That point is outside the picture of your PC.",
    });
  });

  it("says whether focus is in a text field after taking control and after a click", async () => {
    let focus: RemoteFocus | null = {
      editable: true,
      rect: { x: 0.1, y: 0.05, width: 0.8, height: 0.02 },
    };
    let looks = 0;
    const socket = socketFixture({
      focus: () => {
        looks++;
        return Promise.resolve(focus);
      },
    });
    // The look timers run on a fake clock: under gate load a real 40 ms sleep
    // could end before the 10 ms second look, so the test advanced exactly.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    socket.handler.handle(json({ _tag: "Control", on: true }));
    await wait(20);
    expect(socket.sent).toEqual([
      { _tag: "Control", on: true },
      {
        _tag: "FocusChanged",
        editable: true,
        rect: { x: 0.1, y: 0.05, width: 0.8, height: 0.02 },
      },
    ]);

    // A password field says so (and nothing else about it).
    focus = { editable: true, password: true };
    socket.handler.handle(json({ _tag: "Pointer", action: "click", ...point }));
    await wait(20);
    expect(socket.sent.at(-1)).toEqual({ _tag: "FocusChanged", editable: true, password: true });

    // "Not a field" is only said after a second look.
    focus = { editable: false };
    looks = 0;
    socket.handler.handle(json({ _tag: "Pointer", action: "click", ...point }));
    await wait(40);
    expect(looks).toBe(2);
    expect(socket.sent.at(-1)).toEqual({ _tag: "FocusChanged", editable: false });

    // Scrolls and plain moves never ask; a failed or superseded look says nothing.
    const before = socket.sent.length;
    looks = 0;
    socket.handler.handle(json({ _tag: "Scroll", ...point, deltaX: 0, deltaY: 120 }));
    socket.handler.handle(json({ _tag: "Pointer", action: "move", ...point }));
    await wait(20);
    expect(looks).toBe(0);
    focus = null;
    socket.handler.handle(json({ _tag: "Keys", keys: "tab" }));
    await wait(40);
    expect(looks).toBe(1);
    expect(socket.sent).toHaveLength(before);
  });

  it("answers a click with the number it carried, so the app can tell which one", async () => {
    const socket = socketFixture({ focus: () => Promise.resolve({ editable: false }) });
    // The look timers run on a fake clock: under gate load a real 40 ms sleep
    // could end before the 10 ms second look, so the test advanced exactly.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    socket.handler.handle(json({ _tag: "Control", on: true }));
    await wait(20);
    const before = socket.sent.length;
    socket.handler.handle(json({ _tag: "Pointer", action: "click", ...point, seq: 7 }));
    await wait(40);
    expect(socket.sent.slice(before)).toEqual([{ _tag: "FocusChanged", editable: false, seq: 7 }]);
    // A client that numbers nothing is answered as before.
    socket.handler.handle(json({ _tag: "Keys", keys: "tab" }));
    await wait(40);
    expect(socket.sent.at(-1)).toEqual({ _tag: "FocusChanged", editable: false });
  });

  it("drops an older look's answer when a newer click asks again", async () => {
    const answers: Array<(focus: RemoteFocus) => void> = [];
    const socket = socketFixture({
      focus: () => new Promise((resolve) => answers.push(resolve)),
    });
    // The look timers run on a fake clock: under gate load a real 40 ms sleep
    // could end before the 10 ms second look, so the test advanced exactly.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    socket.handler.handle(json({ _tag: "Control", on: true }));
    await wait(10);
    socket.handler.handle(json({ _tag: "Pointer", action: "click", ...point }));
    await wait(10);
    answers[0]!({ editable: true });
    answers[1]!({ editable: true, password: true });
    await wait(5);
    expect(socket.sent.filter((message) => message._tag === "FocusChanged")).toEqual([
      { _tag: "FocusChanged", editable: true, password: true },
    ]);
  });
});
