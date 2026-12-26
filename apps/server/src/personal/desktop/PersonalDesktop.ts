/**
 * The user's real Windows desktop, shared by every bot one at a time.
 *
 * A bot's first desktop action claims the PC; it keeps it until its turn
 * ends, it calls `computer_release`, it goes {@link DESKTOP_IDLE_TIMEOUT_MS}
 * without an action, or the user stops it (Esc, or the
 * app's Stop button). Other bots wait in line inside their tool call.
 *
 * Approval is deliberately off (the owner's decision); the rails are the
 * always-visible overlay while a bot holds the PC, the stop hotkey, and the
 * helper refusing to inject input while the user's own mouse or keyboard is
 * active.
 */
// @effect-diagnostics nodeBuiltinImport:off - the helper's directory is a plain path join, and activity ids are UUIDs.
// @effect-diagnostics globalTimers:off - queue waits bridge a promise-based driver.
// @effect-diagnostics globalDate:off - status timestamps are plain ISO strings.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import {
  PERSONAL_DESKTOP_STOP_HOTKEY,
  type PersonalDesktopActivityEvent,
  type PersonalDesktopActivityKind,
  type PersonalDesktopFocusedWindow,
  type PersonalDesktopStatus,
  type PersonalDesktopStop,
  type PersonalDesktopStopReason,
  type PersonalDesktopStreamItem,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { PersonalBrowser } from "../browser/PersonalBrowser.ts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as PersonalEngine from "../engine/PersonalEngine.ts";
import * as PersonalLoginRepository from "../secrets/PersonalLoginRepository.ts";
import { type DesktopDriver, DesktopHelperError, WindowsDesktopDriver } from "./DesktopHelper.ts";
import { createLinuxDesktopDriver } from "./linux/driver.ts";
import { stopChordEnabled } from "./linux/stopChord.ts";
import {
  type DesktopClaimant,
  type DesktopHolderState,
  DESKTOP_IDLE_TIMEOUT_MS,
  DesktopLockCore,
  type HandOver,
} from "./DesktopLock.ts";
import { DesktopLiveViewHub, type LiveViewer, type LiveViewSink } from "./DesktopLiveView.ts";
import { DesktopCoordinateError, type DesktopRect, type ScreenFrame } from "./desktopGeometry.ts";
import { DesktopKeyError } from "./desktopKeys.ts";
import {
  focusReport,
  editableRegionsReport,
  planRemoteInput,
  type RemoteDesktopInput,
  type RemoteFocus,
} from "./desktopRemote.ts";

/**
 * How long one tool call waits in line. Claude's MCP client gives up on a
 * tool call after 60 s ("The operation timed out."), so the wait has to end
 * well inside that and hand the bot a sentence it can act on.
 */
export const DESKTOP_QUEUE_WAIT_MS = 45_000;
/**
 * A bot whose wait ran out keeps its place this long, so calling again keeps
 * it in line (and its status says so) instead of starting at the back.
 */
export const DESKTOP_LINE_GRACE_MS = 60_000;
const IDLE_SWEEP_MS = 5_000;
/**
 * A mouse button a bot holds down with computer_mouse_down is let go after
 * this long, even if the bot is still working: a long press or a drag in
 * several steps takes seconds, and nothing legitimate holds a button a minute.
 */
export const DESKTOP_MOUSE_HOLD_MAX_MS = 60_000;
/** How long the helper gets to let go of held input before the service moves on. */
const RELEASE_TIMEOUT_MS = 5_000;
export const HELD_RELEASED_NOTE =
  "The mouse button or key you were holding was let go, so nothing stays pressed.";

export type DesktopActionErrorKind =
  | "unavailable"
  | "stopped"
  | "busy"
  | "user_active"
  /** The window under the point is one the desktop tools must not touch. */
  | "point_blocked"
  /** A denied window or a sensitive-site pause: the bot must ask the user. */
  | "blocked"
  | "locked"
  | "invalid"
  | "failed";

/** `reason` is written for the calling model. */
export class PersonalDesktopActionError extends Data.TaggedError("PersonalDesktopActionError")<{
  readonly kind: DesktopActionErrorKind;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

export const stoppedReasonFor = (hotkey: string): string =>
  `The user took back control of the PC (they pressed ${hotkey} or Stop in the app). Stop using the desktop now: do not retry. Tell the user what you had done so far and ask whether they want you to continue.`;

/** The Windows wording, kept for the tests and any code that names it. */
export const STOPPED_REASON = stoppedReasonFor(PERSONAL_DESKTOP_STOP_HOTKEY);

/** What a bot hears when the owner takes the PC over from the app. */
export const TAKEN_OVER_REASON =
  "The user took control of the PC remotely from the app. Stop using the desktop now: do not retry. Tell the user what you had done so far and ask whether they want you to continue.";

/** What a bot hears when the user takes the PC back in the middle of a hold. */
export const HOLD_TAKEN_OVER_REASON =
  "Stopped: the user took over the PC, so the held key or button was let go at once. Take a fresh screenshot before the next action; if they keep using it, ask them whether you should continue.";

/** The owner, as the PC's holder while they control it remotely. */
export const REMOTE_USER: DesktopClaimant = {
  threadId: "remote-user",
  botId: "",
  botName: "You",
  kind: "user",
};

/** Why remote control ended. */
export type RemoteControlEnd =
  | "released"
  | "closed"
  | "idle"
  | "esc"
  | "replaced"
  | "locked"
  | "stopped";

export const REMOTE_LOCKED_DETAIL = "PC is locked; it can't be unlocked remotely.";

/** What the app shows when control ends by itself; nothing when the user ended it. */
export const REMOTE_CONTROL_END_DETAIL: Readonly<Record<RemoteControlEnd, string | undefined>> = {
  released: undefined,
  closed: undefined,
  idle: "Remote control ended after 2 minutes without input.",
  esc: "Someone at the PC pressed Esc, so remote control ended.",
  replaced: "Another of your devices took control of the PC.",
  locked: REMOTE_LOCKED_DETAIL,
  stopped: "Remote control was stopped from the app.",
};

/** The end detail with the PC's own stop key (Esc on Windows, Super+Shift+F12 on Linux). */
export const remoteControlEndDetail = (
  reason: RemoteControlEnd,
  hotkey = PERSONAL_DESKTOP_STOP_HOTKEY,
): string | undefined =>
  reason === "esc"
    ? `Someone at the PC pressed ${hotkey}, so remote control ended.`
    : REMOTE_CONTROL_END_DETAIL[reason];

/**
 * One remote-control session: the owner holds the PC and drives it from the
 * app. Inputs run one at a time, in the order they were sent.
 */
export interface RemoteControlSession {
  /** Rejects with a user-facing PersonalDesktopActionError; nothing was done. */
  readonly input: (input: RemoteDesktopInput) => Promise<void>;
  /** Hands the PC back (toggle off, or the socket closed). */
  readonly end: (reason: "released" | "closed") => void;
  readonly active: () => boolean;
  /** Inputs queued or running (the socket drops plain moves past a backlog). */
  readonly pending: () => number;
  /**
   * Is keyboard focus on the PC in a text field? Answered beside the input
   * queue (never behind a long text), null when there is nothing to say.
   */
  readonly focus?: () => Promise<RemoteFocus | null>;
  readonly regions?: () => Promise<ReturnType<typeof editableRegionsReport>>;
}

export interface RemoteControlOptions {
  /** Control ended on the server's side (idle, Esc at the PC, another device, locked). */
  readonly onEnded: (reason: RemoteControlEnd, detail: string | undefined) => void;
}

export interface DesktopActionContext {
  readonly driver: DesktopDriver;
  /** The last screenshot this chat took, which its coordinates refer to. */
  readonly frame: ScreenFrame | null;
  readonly setFrame: (frame: ScreenFrame) => void;
  /** False once the user stopped this bot or it lost the PC mid-action. */
  readonly stillHeld: () => boolean;
  /** Mouse buttons this chat holds down right now (computer_mouse_down). */
  readonly heldButtons: () => ReadonlySet<string>;
  /**
   * Records that a button is about to be pressed or was let go. A recorded
   * button is released by the service when the action fails, the hold runs
   * too long, the PC is released or the turn ends.
   */
  readonly markButton: (button: string, down: boolean) => void;
  /** Records that a key hold is running (true) or finished (false). */
  readonly markKeysHeld: (held: boolean) => void;
  /**
   * The thread's sensitive-site taint: `record` remembers windows a screenshot
   * carried, `guard` refuses input while that taint has no approval. Both are
   * no-ops when no browser service is wired (tests).
   */
  readonly exposure: {
    readonly record: (value: string) => Promise<void>;
    readonly guard: () => Promise<void>;
  };
}

export interface PersonalDesktopShape {
  readonly available: boolean;
  /**
   * Runs one desktop action for a bot: waits for the PC if another bot has
   * it, then runs `run` with the PC held. Actions of the holder run one at a
   * time even when the model issues them in parallel.
   */
  readonly act: <A>(
    claimant: DesktopClaimant,
    operation: string,
    run: (context: DesktopActionContext) => Promise<A>,
  ) => Effect.Effect<A, PersonalDesktopActionError>;
  /** The bot is done with the PC. False when it did not hold it. */
  readonly release: (threadId: string) => Effect.Effect<boolean>;
  /** The user took the PC back (hotkey or app). */
  readonly stop: (
    by: Exclude<PersonalDesktopStopReason, "idle">,
  ) => Effect.Effect<PersonalDesktopStatus>;
  /** A chat's turn ended: it lets go of the PC and leaves the line. */
  readonly threadTurnEnded: (threadId: string) => Effect.Effect<void>;
  readonly status: Effect.Effect<PersonalDesktopStatus>;
  readonly changes: Stream.Stream<PersonalDesktopStatus>;
  /** The desktop's activity timeline, for the Computer tab. */
  readonly activity: Stream.Stream<PersonalDesktopStreamItem>;
  /**
   * The owner takes the PC for remote control from the app: a bot holding it
   * is stopped (and told the user took over), bots in line keep waiting
   * behind the owner, and no bot gets it until the session ends. Refused on
   * a locked PC. Only one session at a time: a second device takes over.
   */
  readonly takeControl: (
    options: RemoteControlOptions,
  ) => Effect.Effect<RemoteControlSession, PersonalDesktopActionError>;
  /**
   * A live view for one viewer socket (the app's Desktop view): frames go to
   * `sink` until the scope closes. Null where there is no desktop to show.
   * Watching never touches the bots' action queue (see DesktopLiveView.ts).
   */
  readonly watch: (sink: LiveViewSink) => Effect.Effect<LiveViewer | null, never, Scope.Scope>;
}

export class PersonalDesktop extends Context.Service<PersonalDesktop, PersonalDesktopShape>()(
  "t3/personal/desktop/PersonalDesktop",
) {}

interface Waiter {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: PersonalDesktopActionError) => void;
}

export interface DesktopServiceOptions {
  /** Null where there is no desktop to drive (not Windows). */
  readonly driver: DesktopDriver | null;
  readonly now?: () => number;
  readonly idleTimeoutMs?: number;
  readonly queueWaitMs?: number;
  readonly lineGraceMs?: number;
  /** Longest a bot may keep a mouse button down (default {@link DESKTOP_MOUSE_HOLD_MAX_MS}). */
  readonly mouseHoldMaxMs?: number;
  /** Overlay left visible to screenshots, for evidence captures. */
  readonly overlayCapturable?: boolean;
  /** The app's live view; null or absent where there is no desktop. */
  readonly liveView?: DesktopLiveViewHub | null;
  /** One line per remote-control session (never its keystrokes). */
  readonly log?: (line: string) => void;
  /** Why there is no driver, for the Computer tab's disabled Desktop segment. */
  readonly unavailableReason?: string;
  /** How many recent activity events a new subscriber gets (default 50). */
  readonly recentActivity?: number;
  /**
   * The shared browser's sensitive-exposure store and pause. Absent in tests
   * and on hosts with no browser service, which leaves the desktop untainted.
   */
  readonly exposure?: {
    readonly record: (threadId: string, value: string) => Effect.Effect<void>;
    readonly guard: (threadId: string) => Effect.Effect<void, Error>;
  };
}

const iso = (millis: number) => new Date(millis).toISOString();

const REMOTE_MONITOR_TTL_MS = 10_000;
/** A focus answer later than this is stale; the next click asks again. */
const FOCUS_TIMEOUT_MS = 2_000;

/** The primary monitor's physical rect from the helper's `info` reply. */
function primaryMonitor(info: Record<string, unknown>): DesktopRect {
  const monitors = Array.isArray(info.monitors)
    ? (info.monitors as Array<Record<string, unknown>>)
    : [];
  const primary = monitors.find((entry) => entry.primary === true) ?? monitors[0];
  if (primary === undefined) {
    throw new PersonalDesktopActionError({ kind: "unavailable", reason: "No monitor was found." });
  }
  return {
    x: Number(primary.x),
    y: Number(primary.y),
    width: Number(primary.width),
    height: Number(primary.height),
  };
}

export const overlayText = (botName: string, hotkey = PERSONAL_DESKTOP_STOP_HOTKEY) =>
  `${botName} is using your PC  ·  press ${hotkey} to take it back`;

export const remoteOverlayText = (hotkey = PERSONAL_DESKTOP_STOP_HOTKEY) =>
  `You are controlling this PC remotely  ·  press ${hotkey} here to end it`;

export const REMOTE_OVERLAY_TEXT = remoteOverlayText();

const isUser = (holder: DesktopClaimant | null | undefined) => holder?.kind === "user";

/** What the owner sees when one remote input fails; nothing was done. */
function remoteFailure(error: unknown): PersonalDesktopActionError {
  if (error instanceof PersonalDesktopActionError) return error;
  if (error instanceof DesktopHelperError) {
    switch (error.code) {
      case "locked":
        return new PersonalDesktopActionError({ kind: "locked", reason: REMOTE_LOCKED_DETAIL });
      case "aborted":
        return new PersonalDesktopActionError({
          kind: "stopped",
          reason: "Stopped: Esc was pressed at the PC.",
        });
      case "unavailable":
        return new PersonalDesktopActionError({ kind: "unavailable", reason: error.message });
      default:
        return new PersonalDesktopActionError({
          kind: "failed",
          reason: `The PC didn't take that input: ${error.message}`,
        });
    }
  }
  if (error instanceof DesktopCoordinateError) {
    return new PersonalDesktopActionError({
      kind: "invalid",
      reason: "That point is outside the picture of your PC.",
    });
  }
  if (error instanceof DesktopKeyError) {
    return new PersonalDesktopActionError({ kind: "invalid", reason: error.message });
  }
  return new PersonalDesktopActionError({
    kind: "failed",
    reason: `The PC didn't take that input: ${error instanceof Error ? error.message : String(error)}`,
  });
}

function helperFailure(error: unknown): PersonalDesktopActionError {
  if (error instanceof PersonalDesktopActionError) return error;
  if (error instanceof DesktopHelperError) {
    switch (error.code) {
      case "aborted":
        return new PersonalDesktopActionError({ kind: "stopped", reason: STOPPED_REASON });
      case "user_active":
        return new PersonalDesktopActionError({
          kind: "user_active",
          reason: `${error.message} Nothing more was done. Wait a few seconds, take a fresh screenshot and try again; if the user keeps using the PC, ask them whether you should continue.`,
        });
      case "point_blocked":
        // The point guard refused because of the window under the pointer, not
        // because the person is using the PC (QA's L5).
        return new PersonalDesktopActionError({
          kind: "point_blocked",
          reason: `${error.message} Nothing was clicked or typed. Pick another point or use the other tool.`,
        });
      case "locked":
        return new PersonalDesktopActionError({
          kind: "locked",
          reason: `${error.message} Nothing was clicked or typed. Never try to unlock it or type a password: ask the user to unlock their PC, then try again.`,
        });
      case "unavailable":
        return new PersonalDesktopActionError({ kind: "unavailable", reason: error.message });
      case "taken_over":
        return new PersonalDesktopActionError({ kind: "stopped", reason: HOLD_TAKEN_OVER_REASON });
      case "blocked":
        return new PersonalDesktopActionError({ kind: "blocked", reason: error.message });
      default:
        return new PersonalDesktopActionError({ kind: "failed", reason: error.message });
    }
  }
  if (error instanceof DesktopCoordinateError || error instanceof DesktopKeyError) {
    return new PersonalDesktopActionError({ kind: "invalid", reason: error.message });
  }
  return new PersonalDesktopActionError({
    kind: "failed",
    reason: `The desktop action failed: ${error instanceof Error ? error.message : String(error)}`,
  });
}

/** The service without its runtime wiring, so tests drive it with a fake driver and clock. */
export const makeDesktopService = (options: DesktopServiceOptions) =>
  Effect.gen(function* () {
    const now = options.now ?? Date.now;
    const driver = options.driver;
    // The exposure effects close over the browser service's own context, so
    // this only needs the runtime that `makeDesktopService` was built in.
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const lock = new DesktopLockCore(options.idleTimeoutMs ?? DESKTOP_IDLE_TIMEOUT_MS);

    const queueWaitMs = options.queueWaitMs ?? DESKTOP_QUEUE_WAIT_MS;
    const lineGraceMs = options.lineGraceMs ?? DESKTOP_LINE_GRACE_MS;
    const idleTimeoutMs = options.idleTimeoutMs ?? DESKTOP_IDLE_TIMEOUT_MS;
    /** When a bot whose call stopped waiting loses its place in line. */
    const lineDeadlines = new Map<string, number>();
    /** Tool calls currently waiting in line, per chat. */
    const activeWaits = new Map<string, number>();
    const waiters = new Map<string, Waiter>();
    const frames = new Map<string, ScreenFrame>();
    /** Chats the user stopped, refused until their turn ends, with what they are told. */
    const stopped = new Map<string, string>();
    const hotkey = driver?.stopHotkey ?? PERSONAL_DESKTOP_STOP_HOTKEY;
    const stoppedReason = (threadId: string) => stopped.get(threadId) ?? stoppedReasonFor(hotkey);
    const log = options.log ?? (() => undefined);
    /** The Computer tab's timeline: a small ring, then live events. */
    const activityPubSub = yield* PubSub.unbounded<PersonalDesktopActivityEvent>();
    const recentActivity: PersonalDesktopActivityEvent[] = [];
    const recentLimit = options.recentActivity ?? 50;
    interface FocusedState {
      window: PersonalDesktopFocusedWindow | null;
      at: number;
      inFlight: boolean;
    }
    const focusedState: FocusedState = { window: null, at: 0, inFlight: false };
    interface RemoteState {
      readonly options: RemoteControlOptions;
      readonly since: number;
      inputs: number;
      pending: number;
      readonly buttonsDown: Set<string>;
      monitor: DesktopRect | null;
      monitorAt: number;
    }
    /** The owner's remote-control session, while they hold the PC. */
    let remote: RemoteState | null = null;
    const mouseHoldMaxMs = options.mouseHoldMaxMs ?? DESKTOP_MOUSE_HOLD_MAX_MS;
    interface HeldInput {
      readonly buttons: Set<string>;
      keys: boolean;
      buttonsSince: number;
    }
    /** What each bot's actions left pressed (buttons by name, a key hold running), per chat. */
    const held = new Map<string, HeldInput>();
    /** Releases run in order and the next action waits for them, so a release never lands inside it. */
    let releasing: Promise<unknown> = Promise.resolve();
    let lastStop: PersonalDesktopStop | null = null;
    let overlayShownFor: string | null = null;
    /** One action at a time, whoever holds the PC. */
    let actionChain: Promise<unknown> = Promise.resolve();
    const pubsub = yield* PubSub.unbounded<PersonalDesktopStatus>();

    const refreshFocusedWindow = (force = false): void => {
      if (driver?.currentWindow === undefined || focusedState.inFlight) return;
      if (!force && now() - focusedState.at < 2_000) return;
      focusedState.inFlight = true;
      // Called on the driver: the Linux driver's probe is a class method that needs its `this`.
      driver
        .currentWindow()
        .then((window) => {
          focusedState.window =
            window === null ? null : { title: window.title, windowClass: window.class };
        })
        .catch(() => undefined)
        .finally(() => {
          focusedState.at = now();
          focusedState.inFlight = false;
        });
    };

    const snapshot = (): PersonalDesktopStatus => {
      const holder = lock.holder;
      refreshFocusedWindow();
      return {
        available: driver !== null,
        ...(driver === null && options.unavailableReason !== undefined
          ? { unavailableReason: options.unavailableReason }
          : {}),
        holder:
          holder === null
            ? null
            : {
                threadId: holder.threadId,
                botId: holder.botId,
                botName: holder.botName,
                since: iso(holder.since),
                lastActionAt: iso(holder.lastActionAt),
                kind: holder.kind ?? "bot",
              },
        waiting: lock.waiting.map((entry) => ({ ...entry })),
        lastStop,
        stopHotkey: hotkey,
        focusedWindow: focusedState.window,
      };
    };

    const recordActivity = (input: {
      readonly kind: PersonalDesktopActivityKind;
      readonly summary: string;
      readonly status: PersonalDesktopActivityEvent["status"];
      readonly threadId: string | null;
      readonly botId: string | null;
      readonly botName: string | null;
      readonly x?: number | undefined;
      readonly y?: number | undefined;
      readonly monitor?: number | undefined;
      readonly chars?: number | undefined;
      readonly outcome?: "paused" | "refused" | undefined;
    }) => {
      const event: PersonalDesktopActivityEvent = {
        id: NodeCrypto.randomUUID(),
        kind: input.kind,
        summary: input.summary,
        status: input.status,
        at: iso(now()),
        threadId: input.threadId as PersonalDesktopActivityEvent["threadId"],
        botId: input.botId as PersonalDesktopActivityEvent["botId"],
        botName: input.botName,
        source: "desktop",
        ...(input.x === undefined ? {} : { x: input.x }),
        ...(input.y === undefined ? {} : { y: input.y }),
        ...(input.monitor === undefined ? {} : { monitor: input.monitor }),
        ...(input.chars === undefined ? {} : { chars: input.chars }),
        ...(input.outcome === undefined ? {} : { outcome: input.outcome }),
      };
      recentActivity.push(event);
      if (recentActivity.length > recentLimit) {
        recentActivity.splice(0, recentActivity.length - recentLimit);
      }
      Effect.runSync(PubSub.publish(activityPubSub, event));
    };

    const publish = () => {
      Effect.runSync(PubSub.publish(pubsub, snapshot()));
    };

    /** Shows the overlay for the holder, or hides it; failures only log. */
    const syncOverlay = () => {
      if (driver === null) return;
      const holder = lock.holder;
      const wanted =
        holder === null
          ? null
          : isUser(holder)
            ? remoteOverlayText(hotkey)
            : overlayText(holder.botName, hotkey);
      if (wanted === overlayShownFor) return;
      overlayShownFor = wanted;
      driver
        .request("overlay", {
          show: wanted !== null,
          text: wanted ?? "",
          capturable: options.overlayCapturable === true,
        })
        .catch(() => {
          // The helper may be gone; it restarts (and the overlay with it) on
          // the next action. Forget what was shown so that action re-shows it.
          overlayShownFor = null;
        });
    };

    /** One action at a time on the helper, whoever sends it. */
    const runExclusive = <A>(task: () => Promise<A>): Promise<A> => {
      const result = actionChain.then(task, task);
      actionChain = result.catch(() => undefined);
      return result;
    };

    /**
     * The owner's session is over: it forgets its state and, when the owner
     * did not end it themselves, tells their app why. Buttons still held by a
     * drag are let go. The lock itself is the caller's business.
     */
    const finishRemote = (reason: RemoteControlEnd) => {
      const session = remote;
      if (session === null) return;
      remote = null;
      if (driver !== null) {
        for (const button of session.buttonsDown) {
          void runExclusive(() =>
            driver.request("button", { button, down: false, remote: true }),
          ).catch(() => undefined);
        }
      }
      const seconds = ((now() - session.since) / 1000).toFixed(1);
      if (reason === "released" || reason === "closed") {
        recordActivity({
          kind: "control",
          summary: "handed back control",
          status: "succeeded",
          threadId: null,
          botId: null,
          botName: "You",
        });
      }
      log(`desktop remote control: ended (${reason}) after ${seconds} s, ${session.inputs} inputs`);
      if (reason !== "released" && reason !== "closed") {
        session.options.onEnded(reason, remoteControlEndDetail(reason, hotkey));
      }
    };

    /** Asks the helper to abandon the action it is running (a stopped bot's). */
    const abortHelper = () => {
      driver?.request("abort").catch(() => undefined);
    };

    const heldEntry = (threadId: string): HeldInput => {
      let entry = held.get(threadId);
      if (entry === undefined) {
        entry = { buttons: new Set(), keys: false, buttonsSince: now() };
        held.set(threadId, entry);
      }
      return entry;
    };

    const markButton = (threadId: string, button: string, down: boolean) => {
      const entry = heldEntry(threadId);
      if (down) {
        if (entry.buttons.size === 0) entry.buttonsSince = now();
        entry.buttons.add(button);
      } else {
        entry.buttons.delete(button);
      }
      if (entry.buttons.size === 0 && !entry.keys) held.delete(threadId);
    };

    const markKeysHeld = (threadId: string, keysHeld: boolean) => {
      const entry = heldEntry(threadId);
      entry.keys = keysHeld;
      if (entry.buttons.size === 0 && !entry.keys) held.delete(threadId);
    };

    /**
     * Lets go of every button and key this chat's actions left pressed. The
     * helper does it on its own side too (an action's own cleanup, its exit,
     * the stop key); this is the service's guarantee for every path where the
     * PC stops being the chat's: a failed or timed-out action, the PC handed
     * back, taken over or stopped, the turn ending, a button held too long.
     * Resolves true when something was held.
     */
    const releaseHeld = (
      threadId: string,
      why: string,
      options: { readonly abort?: boolean } = {},
    ): Promise<boolean> => {
      const entry = held.get(threadId);
      held.delete(threadId);
      if (entry === undefined || (entry.buttons.size === 0 && !entry.keys)) {
        return Promise.resolve(false);
      }
      const buttons = [...entry.buttons];
      // The helper is told what the service believes is down, so a restarted helper that
      // remembers nothing still lets go. `abort: false` leaves an action that is running
      // alone (the 60 s cap must not read to the bot as the user's stop).
      const message = { buttons, keys: entry.keys, abort: options.abort ?? true };
      const run = releasing.then(async () => {
        if (driver !== null) {
          const attempt = () => driver.request("releaseAll", message, RELEASE_TIMEOUT_MS);
          await attempt()
            .catch(() => attempt())
            .catch((error: unknown) => {
              log(
                `desktop: could not release held input (${why}): ${error instanceof Error ? error.message : String(error)}`,
              );
            });
        }
        log(
          `desktop: let go of held input (${why}): ${buttons.length} mouse button(s), keys ${entry.keys}`,
        );
        return true;
      });
      releasing = run;
      return run;
    };

    const applyHandOver = (handOver: HandOver, userEnd: RemoteControlEnd = "idle") => {
      if (handOver.previous !== null) frames.delete(handOver.previous.threadId);
      if (handOver.previous !== null && !isUser(handOver.previous)) {
        void releaseHeld(handOver.previous.threadId, "the PC was handed back");
      }
      if (isUser(handOver.previous)) finishRemote(userEnd);
      if (handOver.promoted !== null) {
        const promoted = handOver.promoted.threadId;
        const waiter = waiters.get(promoted);
        waiters.delete(promoted);
        lineDeadlines.delete(promoted);
        waiter?.resolve();
        // Promoted between two of its calls: nobody is there to use the PC
        // yet, so it only keeps it for the grace period, not the full idle
        // timeout, before the next bot gets a turn.
        if ((activeWaits.get(promoted) ?? 0) === 0) {
          lock.touch(promoted, now() - idleTimeoutMs + lineGraceMs);
        }
      }
      if (handOver.previous !== null || handOver.promoted !== null) {
        syncOverlay();
        publish();
      }
    };

    const expireIdle = () => {
      const handOver = lock.expireIdle(now());
      if (handOver.previous !== null && !isUser(handOver.previous)) {
        lastStop = {
          threadId: handOver.previous.threadId,
          botName: handOver.previous.botName,
          by: "idle",
          at: iso(now()),
        };
      }
      applyHandOver(handOver);
    };

    const stopAllNow = (by: PersonalDesktopStopReason) => {
      const { stopped: holder, turnedAway } = lock.stopAll();
      lineDeadlines.clear();
      const error = new PersonalDesktopActionError({
        kind: "stopped",
        reason: stoppedReasonFor(hotkey),
      });
      if (holder !== null && isUser(holder)) {
        finishRemote(by === "hotkey" ? "esc" : "stopped");
      } else if (holder !== null) {
        stopped.set(holder.threadId, stoppedReasonFor(hotkey));
        frames.delete(holder.threadId);
        void releaseHeld(holder.threadId, "stopped by the user");
        lastStop = { threadId: holder.threadId, botName: holder.botName, by, at: iso(now()) };
        recordActivity({
          kind: "stop",
          summary: by === "hotkey" ? "stopped from the PC" : "stopped from the app",
          status: "succeeded",
          threadId: holder.threadId,
          botId: holder.botId,
          botName: holder.botName,
        });
        // The stop key already aborted the helper's action from inside it;
        // the app's Stop has to ask.
        if (by !== "hotkey") abortHelper();
      }
      for (const entry of turnedAway) {
        stopped.set(entry.threadId, stoppedReasonFor(hotkey));
        const waiter = waiters.get(entry.threadId);
        waiters.delete(entry.threadId);
        waiter?.reject(error);
      }
      syncOverlay();
      publish();
    };

    driver?.onKill(() => stopAllNow("hotkey"));

    // A take-back (a workspace or focus change) is not the stop key: the bot
    // keeps its place, the next input waits for a fresh screenshot, and
    // anything it still holds is let go at once. The driver has released the
    // input already; this clears the service's held-button bookkeeping.
    driver?.onTakeBack?.(() => {
      const holder = lock.holder;
      if (holder === null || isUser(holder)) return;
      void releaseHeld(holder.threadId, "the user took over");
    });

    const waitForTurn = (claimant: DesktopClaimant): Promise<void> => {
      let waiter = waiters.get(claimant.threadId);
      if (waiter === undefined) {
        let resolve!: () => void;
        let reject!: (error: PersonalDesktopActionError) => void;
        const promise = new Promise<void>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        // A waiter nobody awaits (its call was interrupted) must not surface
        // as an unhandled rejection when the user later hits stop.
        promise.catch(() => undefined);
        waiter = { promise, resolve, reject };
        waiters.set(claimant.threadId, waiter);
      }
      return waiter.promise;
    };

    const leaveLine = (threadId: string) => {
      const waiter = waiters.get(threadId);
      waiters.delete(threadId);
      lineDeadlines.delete(threadId);
      if (lock.leaveLine(threadId)) publish();
      return waiter;
    };

    /** Claims the PC for `claimant`, waiting in line when another bot has it. */
    const acquire = (claimant: DesktopClaimant): Effect.Effect<void, PersonalDesktopActionError> =>
      Effect.suspend(() => {
        if (stopped.has(claimant.threadId)) {
          return Effect.fail(
            new PersonalDesktopActionError({
              kind: "stopped",
              reason: stoppedReason(claimant.threadId),
            }),
          );
        }
        expireIdle();
        const claim = lock.claim(claimant, now());
        if (claim.status === "granted") {
          syncOverlay();
          publish();
          return Effect.void;
        }
        lineDeadlines.delete(claimant.threadId);
        publish();
        const threadId = claimant.threadId;
        // Stops waiting without giving up the place in line.
        const keepPlace = () => {
          activeWaits.set(threadId, Math.max(0, (activeWaits.get(threadId) ?? 1) - 1));
          if (lock.waiting.some((entry) => entry.threadId === threadId)) {
            lineDeadlines.set(threadId, now() + lineGraceMs);
          }
        };
        activeWaits.set(threadId, (activeWaits.get(threadId) ?? 0) + 1);
        return Effect.tryPromise({
          try: (signal) =>
            new Promise<void>((resolve, reject) => {
              let settled = false;
              const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                keepPlace();
                const position = lock.waiting.findIndex((entry) => entry.threadId === threadId) + 1;
                const holder = lock.holder ?? claim.holder;
                reject(
                  new PersonalDesktopActionError({
                    kind: "busy",
                    reason: `${isUser(holder) ? "The user is controlling the PC remotely right now" : `${holder.botName} is using the PC`}. Nothing was done. You are number ${Math.max(1, position)} in line and keep that place for the next minute: call the same tool again now to keep waiting, or carry on with other work and tell the user you are waiting for the PC.`,
                  }),
                );
              }, queueWaitMs);
              signal.addEventListener("abort", () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                keepPlace();
              });
              waitForTurn(claimant).then(
                () => {
                  if (settled) return;
                  settled = true;
                  clearTimeout(timer);
                  activeWaits.set(threadId, Math.max(0, (activeWaits.get(threadId) ?? 1) - 1));
                  resolve();
                },
                (error: unknown) => {
                  if (settled) return;
                  settled = true;
                  clearTimeout(timer);
                  activeWaits.set(threadId, Math.max(0, (activeWaits.get(threadId) ?? 1) - 1));
                  reject(error);
                },
              );
            }),
          catch: helperFailure,
        });
      });

    const act: PersonalDesktopShape["act"] = (claimant, operation, run) =>
      Effect.gen(function* () {
        if (driver === null) {
          return yield* new PersonalDesktopActionError({
            kind: "unavailable",
            reason: options.unavailableReason ?? "Desktop control is not available on this server.",
          });
        }
        yield* acquire(claimant);
        // Resolved per action, from the caller's full server context: the
        // desktop layer itself must not depend on the browser (the CLI tests
        // build the server without it), and a sibling in the same layer step
        // would not be visible at construction time.
        const browser = yield* Effect.serviceOption(PersonalBrowser);
        const exposure = Option.isSome(browser)
          ? {
              record: (threadId: string, value: string) =>
                browser.value.recordDesktopExposure({
                  threadId: ThreadId.make(threadId),
                  value,
                }),
              guard: (threadId: string) =>
                browser.value.guardDesktopInput({ threadId: ThreadId.make(threadId) }),
            }
          : options.exposure;
        let releasedHeld = false;
        const result = yield* Effect.tryPromise({
          try: () =>
            runExclusive(async () => {
              // Checked again inside the chain: a stop can land while this
              // action waited behind another one of the same bot.
              if (!lock.isHolder(claimant.threadId)) {
                throw stopped.has(claimant.threadId)
                  ? new PersonalDesktopActionError({
                      kind: "stopped",
                      reason: stoppedReason(claimant.threadId),
                    })
                  : new PersonalDesktopActionError({
                      kind: "busy",
                      reason:
                        "You no longer hold the PC (it was idle too long). Take a fresh screenshot to claim it again.",
                    });
              }
              lock.touch(claimant.threadId, now());
              // A release that was already on its way finishes before this action starts.
              await releasing;
              try {
                return await run({
                  driver,
                  frame: frames.get(claimant.threadId) ?? null,
                  setFrame: (frame) => {
                    frames.set(claimant.threadId, frame);
                  },
                  stillHeld: () => lock.isHolder(claimant.threadId),
                  heldButtons: () => held.get(claimant.threadId)?.buttons ?? new Set<string>(),
                  markButton: (button, down) => markButton(claimant.threadId, button, down),
                  markKeysHeld: (keysHeld) => markKeysHeld(claimant.threadId, keysHeld),
                  exposure: {
                    record: async (value) => {
                      if (exposure === undefined) return;
                      try {
                        await runPromise(exposure.record(claimant.threadId, value));
                      } catch (error) {
                        // The screenshot already exists; the browser's own
                        // store logs a failed record the same way.
                        log(
                          `desktop exposure could not be recorded: ${
                            error instanceof Error ? error.message : String(error)
                          }`,
                        );
                      }
                    },
                    guard: async () => {
                      if (exposure === undefined) return;
                      try {
                        await runPromise(exposure.guard(claimant.threadId));
                      } catch (error) {
                        if (error instanceof PersonalDesktopActionError) throw error;
                        throw new PersonalDesktopActionError({
                          kind: "blocked",
                          reason: error instanceof Error ? error.message : String(error),
                        });
                      }
                    },
                  },
                });
              } catch (error) {
                // Any failure lets go of whatever was held, so a half-done drag or hold cannot stick.
                if (await releaseHeld(claimant.threadId, "an action failed")) releasedHeld = true;
                throw error;
              } finally {
                lock.touch(claimant.threadId, now());
              }
            }),
          catch: (error) => {
            const failure = helperFailure(error);
            // An abort from a takeover reads as the takeover, not the stop key.
            const reported =
              failure.kind === "stopped" && stopped.has(claimant.threadId)
                ? new PersonalDesktopActionError({
                    kind: "stopped",
                    reason: stoppedReason(claimant.threadId),
                  })
                : failure;
            const kind = OPERATION_KIND[operation];
            if (kind !== undefined) {
              // A lock, a take-back, a blocked point or the stop key is the PC
              // saying no, not a broken action: the feed says "refused"
              // (QA's L3). The reason is a short label; the card appends the
              // outcome once, so the word "refused" is not repeated (QA's L5).
              const refused =
                reported.kind === "user_active" ||
                reported.kind === "point_blocked" ||
                reported.kind === "blocked" ||
                reported.kind === "stopped" ||
                reported.kind === "locked";
              const label = FAILURE_LABEL[reported.kind] ?? reported.kind.replace(/_/g, " ");
              recordActivity({
                kind,
                summary: refused
                  ? `${operation.replace(/_/g, " ")} (${label})`
                  : `${operation.replace(/_/g, " ")} failed${label === "failed" ? "" : ` (${label})`}`,
                status: "failed",
                ...(refused ? { outcome: "refused" as const } : {}),
                threadId: claimant.threadId,
                botId: claimant.botId,
                botName: claimant.botName,
              });
            }
            return releasedHeld
              ? new PersonalDesktopActionError({
                  kind: reported.kind,
                  reason: `${reported.reason} ${HELD_RELEASED_NOTE}`,
                })
              : reported;
          },
        }).pipe(Effect.withSpan(`PersonalDesktop.${operation}`));
        const kind = OPERATION_KIND[operation];
        if (kind !== undefined) {
          const activity = (result as { readonly activity?: ActionActivity } | null)?.activity;
          if (activity !== undefined) {
            recordActivity({
              kind,
              summary: activity.summary,
              status: "succeeded",
              threadId: claimant.threadId,
              botId: claimant.botId,
              botName: claimant.botName,
              x: activity.x,
              y: activity.y,
              monitor: activity.monitor,
              chars: activity.chars,
            });
          }
        }
        return result;
      });

    const release: PersonalDesktopShape["release"] = (threadId) =>
      Effect.sync(() => {
        const previous = lock.holder;
        const handOver = lock.release(threadId, now());
        if (handOver.previous !== null && previous !== null) {
          recordActivity({
            kind: "release",
            summary: "released the PC",
            status: "succeeded",
            threadId: previous.threadId,
            botId: previous.botId,
            botName: previous.botName,
          });
        }
        applyHandOver(handOver);
        return handOver.previous !== null;
      });

    const stop: PersonalDesktopShape["stop"] = (by) =>
      Effect.sync(() => {
        stopAllNow(by);
        return snapshot();
      });

    /** The primary monitor's physical rect, re-read every few seconds while controlling. */
    const remoteMonitor = async (session: RemoteState): Promise<DesktopRect> => {
      if (session.monitor !== null && now() - session.monitorAt < REMOTE_MONITOR_TTL_MS) {
        return session.monitor;
      }
      const info = await driver!.request("info");
      session.monitor = primaryMonitor(info);
      session.monitorAt = now();
      return session.monitor;
    };

    const ended = () =>
      new PersonalDesktopActionError({ kind: "stopped", reason: "Remote control has ended." });

    const takeControl: PersonalDesktopShape["takeControl"] = (controlOptions) =>
      Effect.tryPromise({
        try: async () => {
          if (driver === null) {
            throw new PersonalDesktopActionError({
              kind: "unavailable",
              reason:
                options.unavailableReason ?? "Remote control is not available on this server.",
            });
          }
          const info = await driver.request("info");
          if (info.locked === true) {
            throw new PersonalDesktopActionError({ kind: "locked", reason: REMOTE_LOCKED_DETAIL });
          }
          const monitor = primaryMonitor(info);
          // Another device of the owner's had it: that session ends, the PC stays theirs.
          if (remote !== null) finishRemote("replaced");
          const previous = lock.takeOver(REMOTE_USER, now());
          if (previous !== null) {
            stopped.set(previous.threadId, TAKEN_OVER_REASON);
            frames.delete(previous.threadId);
            void releaseHeld(previous.threadId, "the owner took over");
            lastStop = {
              threadId: previous.threadId,
              botName: previous.botName,
              by: "app",
              at: iso(now()),
            };
            abortHelper();
          }
          const session: RemoteState = {
            options: controlOptions,
            since: now(),
            inputs: 0,
            pending: 0,
            buttonsDown: new Set(),
            monitor,
            monitorAt: now(),
          };
          remote = session;
          recordActivity({
            kind: "control",
            summary: previous === null ? "took control" : `took control from ${previous.botName}`,
            status: "succeeded",
            threadId: null,
            botId: null,
            botName: "You",
          });
          log(
            `desktop remote control: started${previous === null ? "" : ` (took the PC from ${previous.botName})`}, ${lock.waiting.length} waiting`,
          );
          syncOverlay();
          publish();
          let firstRegions = true;
          const handle: RemoteControlSession = {
            // The first map is awaited by the socket before it grants Control.
            active: () => remote === session,
            pending: () => session.pending,
            end: (reason) => {
              if (remote !== session) return;
              applyHandOver(lock.release(REMOTE_USER.threadId, now()), reason);
            },
            focus: async () => {
              if (remote !== session) return null;
              const result = await driver.request("focus", {}, FOCUS_TIMEOUT_MS);
              if (remote !== session) return null;
              return focusReport(result, await remoteMonitor(session));
            },
            regions: async () => {
              if (remote !== session) return [];
              const wait = firstRegions;
              firstRegions = false;
              const result = await driver.request("regions", { wait }, FOCUS_TIMEOUT_MS);
              if (remote !== session) return [];
              return editableRegionsReport(result, await remoteMonitor(session));
            },
            input: async (input) => {
              if (remote !== session) throw ended();
              session.pending += 1;
              try {
                lock.touch(REMOTE_USER.threadId, now());
                const command = planRemoteInput(input, await remoteMonitor(session));
                await runExclusive(async () => {
                  if (remote !== session) throw ended();
                  await driver.request(command.cmd, command.params, command.timeoutMs);
                });
                session.inputs += 1;
                const button = command.params.button;
                if (command.cmd === "button" && typeof button === "string") {
                  if (command.params.down === true) session.buttonsDown.add(button);
                  else session.buttonsDown.delete(button);
                }
              } catch (error) {
                const failure = remoteFailure(error);
                if (failure.kind === "locked" && remote === session) {
                  applyHandOver(lock.release(REMOTE_USER.threadId, now()), "locked");
                }
                throw failure;
              } finally {
                session.pending -= 1;
              }
            },
          };
          return handle;
        },
        catch: remoteFailure,
      });

    const threadTurnEnded: PersonalDesktopShape["threadTurnEnded"] = (threadId) =>
      Effect.sync(() => {
        stopped.delete(threadId);
        void releaseHeld(threadId, "the turn ended");
        const waiter = leaveLine(threadId);
        waiter?.reject(
          new PersonalDesktopActionError({ kind: "busy", reason: "Your turn ended." }),
        );
        applyHandOver(lock.release(threadId, now()));
      });

    return {
      service: PersonalDesktop.of({
        available: driver !== null,
        act,
        release,
        stop,
        threadTurnEnded,
        takeControl,
        status: Effect.sync(snapshot),
        changes: Stream.fromPubSub(pubsub),
        activity: Stream.concat(
          Stream.fromEffect(
            Effect.sync((): PersonalDesktopStreamItem => ({
              _tag: "Recent",
              events: [...recentActivity],
            })),
          ),
          Stream.fromPubSub(activityPubSub).pipe(
            Stream.map((event): PersonalDesktopStreamItem => ({ _tag: "Activity", event })),
          ),
        ),
        watch: (sink) =>
          Effect.acquireRelease(
            Effect.sync(() => options.liveView?.attach(sink) ?? null),
            (viewer) => Effect.sync(() => viewer?.detach()),
          ),
      }),
      /**
       * Drops a holder idle past the timeout and bots whose place in line
       * lapsed; the layer runs it on a timer.
       */
      sweep: Effect.sync(() => {
        const at = now();
        refreshFocusedWindow();
        for (const [threadId, deadline] of lineDeadlines) {
          if (at >= deadline) leaveLine(threadId);
        }
        for (const [threadId, entry] of held) {
          if (entry.buttons.size > 0 && at - entry.buttonsSince >= mouseHoldMaxMs) {
            void releaseHeld(threadId, "a mouse button was held too long", { abort: false });
          }
        }
        expireIdle();
      }),
    };
  });

const ACTIVE_SESSION_STATUSES = new Set(["starting", "running"]);

/** The tool operation, as the Computer tab's activity kind. */
const OPERATION_KIND: Readonly<Record<string, PersonalDesktopActivityKind>> = {
  screenshot: "screenshot",
  zoom: "zoom",
  click: "click",
  mouse_down: "click",
  mouse_up: "click",
  move: "move",
  drag: "drag",
  scroll: "scroll",
  type: "type",
  key: "key",
  hold_key: "hold",
};

/** Short words for the feed's "(...)" reason; never a second "refused". */
const FAILURE_LABEL: Readonly<Record<string, string>> = {
  user_active: "user active",
  point_blocked: "window under the pointer",
  blocked: "blocked",
  stopped: "stopped",
  locked: "PC locked",
  busy: "PC busy",
  unavailable: "unavailable",
  invalid: "invalid input",
  failed: "failed",
};

interface ActionActivity {
  readonly summary: string;
  readonly x?: number | undefined;
  readonly y?: number | undefined;
  readonly monitor?: number | undefined;
  readonly chars?: number | undefined;
}

export const layer = Layer.effect(
  PersonalDesktop,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const engine = yield* PersonalEngine.PersonalEngine;
    const platform = yield* HostProcess.Platform;
    const logins = yield* PersonalLoginRepository.PersonalLoginRepository;
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const helperDir = NodePath.join(config.stateDir, "desktop-helper");
    let unavailableReason: string | undefined;

    let driver: DesktopDriver | null = null;
    if (platform === "win32") {
      driver = new WindowsDesktopDriver(helperDir);
    } else if (platform === "linux") {
      const linuxDir = NodePath.join(config.stateDir, "desktop-helper-linux");
      const attempt = yield* Effect.exit(
        Effect.tryPromise({
          try: () =>
            createLinuxDesktopDriver({
              helperDir: linuxDir,
              tempDir: NodePath.join(linuxDir, "tmp"),
              stopChord: stopChordEnabled(config.baseDir, process.env),
              // The same sites the shared browser's sensitive-site pause uses:
              // saved logins the user marked sensitive, origins and labels only
              // (the full rows carry sealed passwords the guard never needs).
              sensitiveSites: () => runPromise(logins.sensitiveSites()),
              sharedBrowserProfileRoots: [
                NodePath.join(config.baseDir, "personal", "browser-profiles"),
              ],
              log: (line) => {
                runFork(Effect.logInfo(line));
              },
            }),
          catch: (error) =>
            new DesktopHelperError(
              "unavailable",
              error instanceof Error ? error.message : String(error),
            ),
        }),
      );
      if (Exit.isSuccess(attempt)) driver = attempt.value;
      else {
        const cause = Exit.isFailure(attempt) ? attempt.cause : null;
        unavailableReason =
          cause === null ? "The Linux desktop is unavailable." : Cause.pretty(cause);
      }
    }
    yield* Effect.addFinalizer(() => Effect.sync(() => driver?.dispose()));

    // The live view captures through its own process on Windows. On Linux the
    // frame capture is grim, a process of its own per frame, so the driver is
    // shared and its dispose is a no-op: the hub must not close the bot driver.
    const liveView =
      platform === "win32"
        ? new DesktopLiveViewHub({
            createDriver: () => new WindowsDesktopDriver(helperDir, "RunCapture"),
            log: (line) => {
              runFork(Effect.logInfo(line));
            },
          })
        : platform === "linux" && driver !== null
          ? new DesktopLiveViewHub({
              createDriver: () => ({
                request: (cmd, params, timeoutMs) =>
                  driver === null
                    ? Promise.reject(new DesktopHelperError("unavailable", "Shut down."))
                    : driver.request(cmd, params, timeoutMs),
                dispose: () => undefined,
              }),
              log: (line) => {
                runFork(Effect.logInfo(line));
              },
            })
          : null;
    yield* Effect.addFinalizer(() => Effect.sync(() => liveView?.dispose()));
    const { service, sweep } = yield* makeDesktopService({
      driver,
      ...(unavailableReason === undefined ? {} : { unavailableReason }),
      overlayCapturable: process.env.PB_DESKTOP_OVERLAY_CAPTURABLE === "1",
      liveView,
      log: (line) => {
        runFork(Effect.logInfo(line));
      },
    });
    // A turn that ends lets go of the PC: nobody should hold the user's
    // desktop across a finished reply, and a stopped chat may try again on
    // the user's next message.
    const events = engine.events;
    yield* Stream.runForEach(events, (event) =>
      event._tag === "StatusChanged" && !ACTIVE_SESSION_STATUSES.has(event.session.status)
        ? service.threadTurnEnded(event.threadId)
        : Effect.void,
    ).pipe(Effect.forkScoped);
    yield* sweep.pipe(
      Effect.andThen(Effect.sleep(IDLE_SWEEP_MS)),
      Effect.forever,
      Effect.forkScoped,
    );
    return service;
  }),
);

export type { DesktopClaimant, DesktopHolderState };
