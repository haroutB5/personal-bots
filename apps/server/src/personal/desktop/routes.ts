/**
 * The live view socket of the user's PC (the app's Computer > Desktop). It
 * authenticates like the browser viewport (session cookie or a short-lived
 * `wsTicket`) and needs operate scope: the whole screen shows more than the
 * bots' browser does, so it asks for the same scope as Stop.
 *
 * Watching is view only. Mouse and keyboard input is acted on only after the
 * socket takes remote control (`Control {on: true}`), which makes the owner
 * the PC's holder until they hand it back, the socket closes, or the session
 * ends on the server's side. Input is validated (the contract's schema, then
 * the frame and key allowlist in desktopRemote.ts) and rate-limited per
 * socket; nothing typed is ever logged.
 */
// @effect-diagnostics globalDate:off - refusal throttling uses a plain millisecond clock.
// @effect-diagnostics globalTimers:off - focus checks follow callback-based input a beat later.
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  PERSONAL_DESKTOP_STREAM_PATH,
  PersonalDesktopViewInput,
  PersonalDesktopViewMessage,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { serveUntilSessionRevoked } from "../auth/sessionRevocationClose.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import { authenticatePersonalRoute, personalRouteAuthResponses } from "../browser/routes.ts";
import type { LiveViewer } from "./DesktopLiveView.ts";
import {
  InputRateLimiter,
  isDroppableInput,
  isRemoteDesktopInput,
  movesFocus,
  REMOTE_INPUT_RATE,
  remoteBacklogVerdict,
  remoteInputLane,
  type RemoteFocus,
  type RemoteInputLane,
} from "./desktopRemote.ts";
import {
  PersonalDesktop,
  PersonalDesktopActionError,
  type PersonalDesktopShape,
  type RemoteControlSession,
} from "./PersonalDesktop.ts";

const decodeInput = Schema.decodeUnknownOption(Schema.fromJsonString(PersonalDesktopViewInput));
const encodeMessage = Schema.encodeSync(Schema.fromJsonString(PersonalDesktopViewMessage));

/** Said when a session that is not the owner's phone asks for Control. */
export const CONTROL_OWNER_ONLY_DETAIL = "Only the owner's phone can take control of the PC.";
/** Said when an input finds its queue to the PC full. */
export const INPUT_BACKLOG_DETAIL = "The PC is behind on inputs, so that one was skipped.";

/** The subject MCP client tokens carry (EnvironmentAuth's and the reboot route's). */
const MCP_CLIENT_SUBJECT = "mcp-client";

/**
 * Whether a session may take remote control: the owner's own sign-in only.
 * Watching needs operate scope, which an owner-approved MCP client can hold;
 * driving the mouse and keyboard needs `environment:maintain`, which only the
 * owner's pairing grants and MCP clients never get (the reboot route's rule).
 */
export const sessionMayControlDesktop = (session: {
  readonly subject: string;
  readonly scopes: ReadonlyArray<string>;
}): boolean =>
  session.subject !== MCP_CLIENT_SUBJECT && session.scopes.includes(AuthEnvironmentMaintainScope);

/** At most one refusal message per this long, so a flood never crowds out frames. */
const REFUSAL_SPACING_MS = 1_000;
/**
 * After an input that may move focus: a first look once the app has had a
 * moment, and, when that finds no text field, a second look (an app that
 * focuses its box a beat late, like Windows search opening).
 */
export const FOCUS_CHECK_MS = { first: 60, again: 300 } as const;

export interface DesktopSocketHandlerOptions {
  readonly viewer: LiveViewer;
  readonly desktop: Pick<PersonalDesktopShape, "takeControl">;
  /** The socket's session is the owner's (see {@link sessionMayControlDesktop}); otherwise Control is refused. */
  readonly canControl: boolean;
  readonly send: (message: PersonalDesktopViewMessage) => void;
  readonly now?: () => number;
  readonly focusCheckMs?: { readonly first: number; readonly again: number };
}

export interface DesktopSocketHandler {
  readonly handle: (raw: string) => void;
  /** The socket closed: any control it held is handed back. */
  readonly close: () => void;
}

/**
 * One socket's message handling: frames acks and the viewport box always;
 * remote control only once taken. Input calls are not awaited here, so an
 * ack never waits behind a slow click or a long text.
 */
export function makeDesktopSocketHandler(
  options: DesktopSocketHandlerOptions,
): DesktopSocketHandler {
  const { viewer, desktop, send } = options;
  const now = options.now ?? Date.now;
  const limiter = new InputRateLimiter({ ...REMOTE_INPUT_RATE, now });
  let session: RemoteControlSession | null = null;
  let taking = false;
  /** The epoch the take in flight belongs to: a Cancel since then makes it stale. */
  let takingEpoch = 0;
  /** The app asked again while a cancelled take was still on its way. */
  let retakeWanted = false;
  let controlEpoch = 0;
  let closed = false;
  let lastRefusalAt = Number.NEGATIVE_INFINITY;
  const focusCheckMs = options.focusCheckMs ?? FOCUS_CHECK_MS;
  /** Bumped by every focus-moving input: an older look's answer is dropped. */
  let focusGeneration = 0;
  let focusTimer: ReturnType<typeof setTimeout> | undefined;
  let regionsTimer: ReturnType<typeof setTimeout> | undefined;
  let regionsKey: string | null = null;
  /** Inputs of each kind sent to the PC and not answered yet. */
  const inFlight = new Map<RemoteInputLane, number>();

  // Poll the cheap snapshot, not UIA. Sends only changes, including an empty map
  // as soon as the foreground window changes. Runs even on an unchanged frame.
  const checkRegions = (current: RemoteControlSession) => {
    const probe = current.regions;
    if (probe === undefined) return;
    clearTimeout(regionsTimer);
    const look = () => {
      if (closed || session !== current || !current.active()) return;
      probe()
        .then(
          (rects) => {
            if (closed || session !== current || !current.active()) return;
            const key = JSON.stringify(rects);
            if (key !== regionsKey) {
              regionsKey = key;
              send({ _tag: "EditableRegions", rects });
            }
          },
          () => undefined,
        )
        .finally(() => {
          if (!closed && session === current && current.active())
            regionsTimer = setTimeout(look, 250);
        });
    };
    look();
  };

  const sendFocus = (focus: RemoteFocus, seq: number | undefined) => {
    send({
      _tag: "FocusChanged",
      editable: focus.editable,
      ...(seq === undefined ? {} : { seq }),
      ...(focus.password === true ? { password: true } : {}),
      ...(focus.rect === undefined ? {} : { rect: focus.rect }),
    });
  };

  /**
   * Tells the controlling app whether focus is now in a text field. A look
   * that fails says nothing: the app keeps what it had rather than guess.
   */
  const checkFocus = (current: RemoteControlSession, seq?: number) => {
    const probe = current.focus;
    if (probe === undefined) return;
    const generation = ++focusGeneration;
    clearTimeout(focusTimer);
    const look = (again: boolean) => {
      focusTimer = undefined;
      if (closed || generation !== focusGeneration || !current.active()) return;
      probe().then(
        (focus) => {
          if (closed || generation !== focusGeneration || !current.active()) return;
          if (focus === null) return;
          if (!focus.editable && !again) {
            focusTimer = setTimeout(() => look(true), focusCheckMs.again);
            return;
          }
          sendFocus(focus, seq);
        },
        () => undefined,
      );
    };
    focusTimer = setTimeout(() => look(false), focusCheckMs.first);
  };

  const refuse = (detail: string) => {
    const at = now();
    if (at - lastRefusalAt < REFUSAL_SPACING_MS) return;
    lastRefusalAt = at;
    send({ _tag: "InputRefused", detail });
  };

  const takeControl = () => {
    if (!options.canControl) {
      send({ _tag: "Control", on: false, detail: CONTROL_OWNER_ONLY_DETAIL });
      return;
    }
    if (taking) {
      // A repeat of the take in flight waits for its answer. After a Cancel that take
      // ends without one, so this request starts a new take once it settles.
      if (takingEpoch !== controlEpoch) retakeWanted = true;
      return;
    }
    if (session?.active() === true) {
      send({ _tag: "Control", on: true });
      return;
    }
    taking = true;
    const epoch = ++controlEpoch;
    takingEpoch = epoch;
    const thisSession: { current: RemoteControlSession | null } = { current: null };
    void Effect.runPromiseExit(
      desktop.takeControl({
        onEnded: (_reason, detail) => {
          if (session !== thisSession.current) return;
          session = null;
          viewer.setControl(false);
          if (!closed)
            send({ _tag: "Control", on: false, ...(detail === undefined ? {} : { detail }) });
        },
      }),
    )
      .then(async (exit) => {
        if (Exit.isSuccess(exit)) {
          thisSession.current = exit.value;
          if (closed || epoch !== controlEpoch) {
            exit.value.end("closed");
            return;
          }
          session = exit.value;
          // Grant the interactive surface only after its first map. The first
          // UIA scan runs beside input; a failed provider keeps the pill fallback.
          if (exit.value.regions !== undefined) {
            const rects = await exit.value.regions().catch(() => []);
            if (closed || session !== exit.value || !exit.value.active()) return;
            regionsKey = JSON.stringify(rects);
            send({ _tag: "EditableRegions", rects });
          }
          viewer.setControl(true);
          send({ _tag: "Control", on: true });
          // Focus may already be in a field (an address bar left selected).
          checkFocus(exit.value);
          checkRegions(exit.value);
          return;
        }
        // A cancelled take already heard Control off; its failure is not news.
        if (closed || epoch !== controlEpoch) return;
        const error = Cause.squash(exit.cause);
        send({
          _tag: "Control",
          on: false,
          detail:
            error instanceof PersonalDesktopActionError
              ? error.reason
              : "The PC could not be taken over right now.",
        });
      })
      .finally(() => {
        taking = false;
        if (retakeWanted && !closed) {
          retakeWanted = false;
          takeControl();
        }
      });
  };

  const releaseControl = () => {
    ++controlEpoch;
    retakeWanted = false;
    const current = session;
    session = null;
    clearTimeout(regionsTimer);
    if (current !== null) {
      current.end("released");
      viewer.setControl(false);
    }
    send({ _tag: "Control", on: false });
  };

  return {
    handle: (raw) => {
      const decoded = decodeInput(raw);
      if (Option.isNone(decoded)) {
        // Malformed or out of range: never acted on. Only a controlling
        // socket hears about it, so a watcher's stray message stays silent.
        if (session !== null) refuse("That input wasn't understood, so nothing was done.");
        return;
      }
      const message = decoded.value;
      switch (message._tag) {
        case "Ack":
          viewer.ack();
          return;
        case "Viewport":
          viewer.setViewport(message.width, message.height, message.region);
          return;
        case "Control":
          if (message.on) takeControl();
          else releaseControl();
          return;
      }
      if (!isRemoteDesktopInput(message)) return;
      const current = session;
      if (current === null || !current.active()) {
        refuse("You're not controlling the PC. Turn on Control first.");
        return;
      }
      const droppable = isDroppableInput(message);
      const lane = remoteInputLane(message);
      const backlog = remoteBacklogVerdict(lane, inFlight.get(lane) ?? 0, current.pending());
      if (backlog === "drop") return;
      if (backlog === "refuse") {
        refuse(INPUT_BACKLOG_DETAIL);
        return;
      }
      if (!limiter.take()) {
        if (!droppable) refuse("Too many inputs at once; that one was skipped.");
        return;
      }
      if (movesFocus(message)) {
        ++focusGeneration;
        clearTimeout(focusTimer);
      }
      inFlight.set(lane, (inFlight.get(lane) ?? 0) + 1);
      const settled = () => inFlight.set(lane, Math.max(0, (inFlight.get(lane) ?? 1) - 1));
      current
        .input(message)
        .finally(settled)
        .then(
          () => {
            viewer.nudge();
            if (movesFocus(message)) {
              checkFocus(current, message._tag === "Scroll" ? undefined : message.seq);
            }
          },
          (error: unknown) => {
            if (closed || droppable) return;
            refuse(
              error instanceof PersonalDesktopActionError
                ? error.reason
                : "The PC didn't take that input.",
            );
          },
        );
    },
    close: () => {
      closed = true;
      clearTimeout(focusTimer);
      clearTimeout(regionsTimer);
      const current = session;
      session = null;
      current?.end("closed");
    },
  };
}

const serveDesktopStream = (desktop: PersonalDesktop["Service"], canControl: boolean) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const socket = yield* request.upgrade;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { write } = yield* socket.writer;
        // Sliding: with one frame in flight it holds at most a frame and a
        // few control lines (refusals are spaced out), and a stuck socket
        // drops rather than grows.
        const outbox = yield* Queue.sliding<Uint8Array | string>(16);
        const sendMessage = (message: PersonalDesktopViewMessage) => {
          Queue.offerUnsafe(outbox, encodeMessage(message));
        };
        const viewer = yield* desktop.watch({
          frame: (bytes) => {
            Queue.offerUnsafe(outbox, bytes);
          },
          state: (state, detail) => {
            sendMessage({ _tag: "ViewState", state, ...(detail === undefined ? {} : { detail }) });
          },
        });
        if (viewer === null) {
          yield* write(
            encodeMessage({
              _tag: "ViewState",
              state: "unavailable",
              detail:
                "The live view is not available on this server (Windows only, until the Hyprland version lands).",
            }),
          );
          return;
        }
        const handler = makeDesktopSocketHandler({
          viewer,
          desktop,
          canControl,
          send: sendMessage,
        });
        // Whatever ends the socket hands back any control it held.
        yield* Effect.addFinalizer(() => Effect.sync(() => handler.close()));
        const outbound = Stream.fromQueue(outbox).pipe(Stream.runForEach(write));
        const inbound = Effect.gen(function* () {
          const { pull } = yield* socket.reader;
          while (true) {
            for (const data of yield* pull) {
              if (typeof data === "string") handler.handle(data);
            }
          }
        });
        // Whichever side ends first tears the other down; the scope detaches
        // the viewer, which stops its captures.
        yield* Effect.raceFirst(outbound, inbound);
      }),
    ).pipe(Effect.ignoreCause);
    return HttpServerResponse.empty();
  });

export const personalDesktopStreamRouteLayer = HttpRouter.add(
  "GET",
  PERSONAL_DESKTOP_STREAM_PATH,
  Effect.gen(function* () {
    // Authenticate before anything else so an anonymous probe learns nothing.
    const session = yield* authenticatePersonalRoute(AuthOrchestrationOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.headers.upgrade?.toLowerCase() !== "websocket") {
      return HttpServerResponse.text("Upgrade Required", { status: 426 });
    }
    const desktop = yield* PersonalDesktop;
    const sessions = yield* SessionStore.SessionStore;
    return yield* serveUntilSessionRevoked({
      sessionId: session.sessionId,
      until: sessions.awaitInvalidation(session.sessionId, session.proofKeyThumbprint),
      serve: serveDesktopStream(desktop, sessionMayControlDesktop(session)),
    });
  }).pipe(Effect.catchTags(personalRouteAuthResponses)),
);
