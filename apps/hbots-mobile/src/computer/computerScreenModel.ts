import type {
  PersonalBrowserDialog,
  PersonalBrowserFile,
  PersonalBrowserStatus,
  PersonalDesktopStatus,
} from "@t3tools/contracts";
import {
  canCloseBrowser,
  describeComputerState,
  formatFileSize,
  hasLiveViewport,
  type ComputerDotTone,
} from "@hbots/personal-client/computer/computerModel";
import {
  buildQueue,
  headerSubline,
  stopLabelFor,
  type DriverQueue,
  type SourceDriver,
} from "@hbots/personal-client/computer/computerDrivers";
import {
  egressPause,
  type ComputerActivityEvent,
  type ComputerSource,
} from "@hbots/personal-client/computer/computerContract";
import type { BotActionRef } from "@hbots/personal-client/computer/computerActivity";
import type { SourcePrefs } from "@hbots/personal-client/computer/computerSource";

export interface HeaderLine {
  readonly text: string;
  readonly tone: ComputerDotTone | "control" | "review";
}

/**
 * The browser stage is a union, not a bag of flags: exactly one of these is on
 * screen, and every rendering decision reads `kind`.
 */
export type BrowserStage =
  | { readonly kind: "offline"; readonly message: string }
  | { readonly kind: "connecting"; readonly message: string }
  | { readonly kind: "starting"; readonly message: string }
  | { readonly kind: "locked"; readonly message: string }
  | { readonly kind: "crashed"; readonly message: string }
  | { readonly kind: "idle"; readonly message: string; readonly canOpen: boolean }
  | { readonly kind: "live" };

const OFFLINE_MESSAGE =
  "The laptop is offline. The browser keeps running there and reappears when it reconnects.";
const IDLE_MESSAGE =
  "The browser is not running. It starts when a bot needs it, or when you take control.";

export function browserStage(input: {
  readonly status: PersonalBrowserStatus | null;
  readonly reachable: boolean;
  readonly loading: boolean;
}): BrowserStage {
  if (!input.reachable) return { kind: "offline", message: OFFLINE_MESSAGE };
  if (input.status === null) {
    return input.loading
      ? { kind: "connecting", message: "Connecting to the laptop." }
      : { kind: "offline", message: OFFLINE_MESSAGE };
  }
  switch (input.status.state) {
    case "starting":
      return { kind: "starting", message: "Starting Brave on the laptop." };
    case "locked":
      return {
        kind: "locked",
        message: `Brave's profile is in use by another window${
          input.status.lockedByPid === null ? "" : ` (pid ${input.status.lockedByPid})`
        }. Close it on the laptop, then take control to retry.`,
      };
    case "crashed":
      return {
        kind: "crashed",
        message: `${input.status.detail ?? "Brave stopped."} Take control to restart it.`,
      };
    case "offline":
      return { kind: "idle", message: IDLE_MESSAGE, canOpen: true };
    case "connected":
    case "waiting_for_login":
      return { kind: "live" };
  }
}

export function computerHeader(input: {
  readonly shown: ComputerSource;
  readonly reachable: boolean;
  readonly loading: boolean;
  readonly status: PersonalBrowserStatus | null;
  readonly desktop: PersonalDesktopStatus | null;
  readonly browserDriver: SourceDriver;
  readonly desktopDriver: SourceDriver;
  readonly youControl: boolean;
  readonly otherDevice: boolean;
}): HeaderLine {
  if (!input.reachable) return { text: "Laptop offline", tone: "idle" };
  const line = headerSubline({
    shown: input.shown,
    reachable: input.reachable,
    browser: input.status,
    browserDriver: input.browserDriver,
    desktopDriver: input.desktopDriver,
    youControl: input.youControl,
    otherDevice: input.otherDevice,
    connecting: input.loading && input.status === null,
  });
  return { text: line.text, tone: line.tone };
}

/** The dot beside the title: the browser's own state wins over the driver line. */
export function computerDotTone(input: {
  readonly reachable: boolean;
  readonly status: PersonalBrowserStatus | null;
  readonly loading: boolean;
}): ComputerDotTone {
  return describeComputerState({
    status: input.status,
    reachable: input.reachable,
    loading: input.loading,
  }).tone;
}

export interface BrowserToolbar {
  readonly address: string;
  readonly addressLabel: string;
  readonly secure: boolean;
  readonly editable: boolean;
  readonly canReload: boolean;
  readonly canClose: boolean;
  readonly canForward: boolean;
  readonly canEscape: boolean;
}

function pageAddress(status: PersonalBrowserStatus | null): string {
  const url = status?.page?.url ?? "";
  return /^https?:\/\//i.test(url) ? url : "";
}

export function pageAddressLabel(status: PersonalBrowserStatus | null): string {
  const page = status?.page ?? null;
  if (page === null) return "No page open";
  if (page.url.startsWith("chrome-error://")) return "This page didn't load";
  const title = page.title.trim();
  if (title.length > 0) return title;
  try {
    return new URL(page.url).host || page.url;
  } catch {
    return page.url;
  }
}

export function browserToolbar(input: {
  readonly status: PersonalBrowserStatus | null;
  readonly ready: boolean;
  readonly inControl: boolean;
  readonly reachable: boolean;
}): BrowserToolbar {
  const page = input.status?.page ?? null;
  const address = pageAddress(input.status);
  return {
    address,
    addressLabel: pageAddressLabel(input.status),
    secure: address.startsWith("https://"),
    editable: input.inControl && input.ready,
    canReload: input.ready && page !== null,
    canClose: canCloseBrowser(input.status) && input.reachable,
    canForward: input.ready && page !== null,
    canEscape: input.ready && page !== null,
  };
}

export interface ComputerActions {
  readonly canTake: boolean;
  readonly takeDisabled: boolean;
  readonly canHandBack: boolean;
  readonly stopLabel: string | null;
  readonly canStop: boolean;
}

export function computerActions(input: {
  readonly shown: ComputerSource;
  readonly reachable: boolean;
  readonly status: PersonalBrowserStatus | null;
  readonly desktop: PersonalDesktopStatus | null;
  readonly driver: SourceDriver;
  readonly youShown: boolean;
  readonly taking: boolean;
  readonly helpOpen: boolean;
}): ComputerActions {
  const desktopAvailable = input.desktop?.available !== false;
  const canStop =
    input.driver.state === "using" ||
    (input.shown === "browser" &&
      input.status !== null &&
      canCloseBrowser(input.status) &&
      !input.youShown);
  return {
    canTake: !input.youShown && !input.taking,
    takeDisabled:
      !input.reachable ||
      input.taking ||
      (input.helpOpen || input.shown === "browser" ? input.status === null : !desktopAvailable),
    canHandBack: input.youShown,
    stopLabel: stopLabelFor({ source: input.shown, driver: input.driver, canStop }),
    canStop,
  };
}

export function desktopQueue(input: {
  readonly browser: PersonalBrowserStatus | null;
  readonly desktop: PersonalDesktopStatus | null;
  readonly paused: SourceDriver | null;
}): DriverQueue {
  return buildQueue(input);
}

/** What the live view may offer right now. */
export function liveViewMode(input: {
  readonly status: PersonalBrowserStatus | null;
  readonly reachable: boolean;
}): "live" | "placeholder" {
  return input.reachable && hasLiveViewport(input.status) ? "live" : "placeholder";
}

/**
 * The full-screen control view is a union, not a black rectangle: it either
 * draws frames, says what it is waiting for, or names the failure and the
 * action that retries it.
 */
export type ControlView =
  | { readonly kind: "live" }
  | { readonly kind: "waiting"; readonly message: string }
  | { readonly kind: "error"; readonly message: string; readonly retry: "takeControl" | "url" };

export function takeControlView(input: {
  readonly stage: BrowserStage;
  readonly takeError: string | null;
  readonly urlError: string | null;
}): ControlView {
  if (input.takeError !== null) {
    return { kind: "error", message: input.takeError, retry: "takeControl" };
  }
  if (input.urlError !== null) {
    return { kind: "error", message: input.urlError, retry: "url" };
  }
  switch (input.stage.kind) {
    case "crashed":
    case "locked":
    case "offline":
      return { kind: "error", message: input.stage.message, retry: "takeControl" };
    case "connecting":
    case "starting":
      return { kind: "waiting", message: input.stage.message };
    case "idle":
      return { kind: "waiting", message: "Starting Brave on the laptop." };
    case "live":
      return { kind: "live" };
  }
}

/**
 * FLAG_SECURE for the Computer tab: only while a password is being typed into
 * the live view or a sensitive-site pause is on screen. The rest of the tab
 * takes normal phone screenshots and recordings.
 */
export function computerScreenSecure(input: {
  readonly focused: boolean;
  readonly passwordFieldOpen: boolean;
  readonly sensitivePauseShown: boolean;
}): boolean {
  return input.focused && (input.passwordFieldOpen || input.sensitivePauseShown);
}

/** Whether the live view's hidden field is open for a password. */
export function liveViewPasswordOpen(input: {
  readonly keyboardOpen: boolean;
  readonly field: string;
}): boolean {
  return input.keyboardOpen && input.field === "password";
}

/** A sensitive-site pause, unless another thread's help card is the active one. */
export function activeEgressPause(status: PersonalBrowserStatus | null) {
  const pause = egressPause(status);
  if (pause === null) return null;
  const help = status?.helpRequest ?? null;
  return help === null || pause.threadId === help.threadId ? pause : null;
}

export interface ActivityRowView {
  readonly id: string;
  readonly actor: string | null;
  readonly text: string;
  readonly outcome: "paused" | "refused" | null;
  readonly at: string;
}

export function activitySheetTitle(): { readonly title: string; readonly subtitle: string } {
  return { title: "Recent activity", subtitle: "Browser and desktop, newest first" };
}

export function browserEvents(events: ReadonlyArray<ComputerActivityEvent>) {
  return events.filter((event) => event.source === "browser");
}

export function desktopEvents(events: ReadonlyArray<ComputerActivityEvent>) {
  return events.filter((event) => event.source === "desktop");
}

export function formatFileRow(file: PersonalBrowserFile): {
  readonly title: string;
  readonly detail: string;
} {
  return {
    title: file.name,
    detail: `${formatFileSize(file.sizeBytes)} · ${file.kind}`,
  };
}

/**
 * A take is either not asked for, in flight, or settled. `pending` is the only
 * state that may disable Take control: a settled take says nothing about who
 * controls the browser now.
 */
export type TakeState =
  | { readonly kind: "idle" }
  | { readonly kind: "pending"; readonly source: ComputerSource }
  | { readonly kind: "settled"; readonly source: ComputerSource };

export type TakeEvent =
  | { readonly kind: "requested"; readonly source: ComputerSource }
  | { readonly kind: "succeeded" }
  | { readonly kind: "failed" }
  | { readonly kind: "handedBack" }
  | { readonly kind: "externalRelease" };

export function takeStep(state: TakeState, event: TakeEvent): TakeState {
  switch (event.kind) {
    case "requested":
      return { kind: "pending", source: event.source };
    case "succeeded":
      return state.kind === "pending" ? { kind: "settled", source: state.source } : state;
    case "failed":
      return state.kind === "pending" ? { kind: "idle" } : state;
    case "handedBack":
      return { kind: "idle" };
    case "externalRelease":
      return state.kind === "settled" ? { kind: "idle" } : state;
  }
}

export function takeProgress(input: {
  readonly take: TakeState;
  readonly shown: ComputerSource;
  readonly youBrowser: boolean;
  /** The desktop's own control state; the browser's take never stands in for it. */
  readonly desktopControl: DesktopControl;
}): {
  readonly youShown: boolean;
  readonly taking: boolean;
  readonly controlSource: ComputerSource | null;
} {
  const { take, shown, youBrowser, desktopControl } = input;
  const desktopWanted = desktopControl.kind !== "off";
  const browserTake = take.kind !== "idle" && take.source === "browser";
  const controlSource: ComputerSource | null =
    desktopWanted && shown === "desktop"
      ? "desktop"
      : youBrowser || browserTake
        ? "browser"
        : desktopWanted
          ? "desktop"
          : null;
  if (shown === "desktop") {
    return {
      youShown: desktopControl.kind === "on",
      taking: desktopControl.kind === "taking",
      controlSource,
    };
  }
  return {
    youShown: youBrowser,
    taking: take.kind === "pending" && take.source === "browser" && !youBrowser,
    controlSource,
  };
}

/**
 * The owner's remote control of the desktop, as this phone sees it. `taking`
 * is asked for and not yet granted by the server; `on` is granted. The live
 * view socket carries it: `Control {on}` both ways, and closing the socket
 * hands control back.
 */
export type DesktopControl =
  | { readonly kind: "off" }
  | { readonly kind: "taking" }
  | { readonly kind: "on" };

export const DESKTOP_CONTROL_OFF: DesktopControl = { kind: "off" };

export type DesktopControlEvent =
  | { readonly kind: "take" }
  | { readonly kind: "handBack" }
  /** The server's `Control` message on the socket that asked. */
  | { readonly kind: "server"; readonly on: boolean; readonly detail?: string }
  /** That socket dropped. The server has handed control back. */
  | { readonly kind: "dropped" }
  /** The desktop view went away: another tab, the app in the background, another source. */
  | { readonly kind: "leave" };

export function desktopControlStep(
  state: DesktopControl,
  event: DesktopControlEvent,
): DesktopControl {
  switch (event.kind) {
    case "take":
      return state.kind === "off" ? { kind: "taking" } : state;
    case "handBack":
    case "leave":
      return DESKTOP_CONTROL_OFF;
    case "server":
      if (!event.on) return DESKTOP_CONTROL_OFF;
      // A grant after the owner handed back is stale: the view sends Control off.
      return state.kind === "off" ? state : { kind: "on" };
    case "dropped":
      // A take still in flight asks again when the view reconnects; a granted
      // one ended on the server and is not taken back silently.
      return state.kind === "on" ? DESKTOP_CONTROL_OFF : state;
  }
}

/** Control lasts only while the desktop is on screen in the open app. */
export function desktopControlMayStay(input: {
  readonly focused: boolean;
  readonly appActive: boolean;
  readonly desktopAvailable: boolean;
  readonly desktopOnScreen: boolean;
}): boolean {
  return input.focused && input.appActive && input.desktopAvailable && input.desktopOnScreen;
}

/**
 * The inline live view plays only on the focused screen in the open app, and
 * pauses under full screen (which has its own view, so one socket is open).
 * In the background it pauses, and it plays again on return.
 */
export function inlinePaused(input: {
  readonly focused: boolean;
  readonly appActive: boolean;
  readonly fullScreen: boolean;
}): boolean {
  return !(input.focused && input.appActive && !input.fullScreen);
}

/** Asked before taking the PC from a bot that is using it; null when nobody is. */
export function desktopTakeConfirm(
  driver: SourceDriver,
): { readonly title: string; readonly message: string } | null {
  if (driver.state !== "using") return null;
  const who = driver.botName ?? "A bot";
  return {
    title: "Take the desktop?",
    message: `${who} is using the desktop. Taking control stops it, and its task is told you took over.`,
  };
}

/** The line under the desktop picture: what is focused and the control button. */
export function desktopBarView(input: {
  readonly control: DesktopControl;
  readonly focusedTitle: string | null;
  readonly takeDisabled: boolean;
}): {
  readonly text: string;
  readonly action: "take" | "cancel" | "handBack";
  readonly actionLabel: string;
  readonly actionDisabled: boolean;
} {
  const title =
    input.focusedTitle !== null && input.focusedTitle.length > 0 ? input.focusedTitle : null;
  switch (input.control.kind) {
    case "on":
      return {
        text: title === null ? "You're in control" : `You · ${title}`,
        action: "handBack",
        actionLabel: "Hand back",
        actionDisabled: false,
      };
    case "taking":
      return {
        text: "Taking control…",
        action: "cancel",
        actionLabel: "Cancel",
        actionDisabled: false,
      };
    case "off":
      return {
        text: title ?? "Desktop",
        action: "take",
        actionLabel: "Take control",
        actionDisabled: input.takeDisabled,
      };
  }
}

/**
 * Where the desktop's key dock goes. Android draws the app, and full screen's Modal, edge
 * to edge, so the phone keyboard covers the bottom of the screen instead of shrinking it.
 * While the keyboard is up the dock sits above the stage, where Esc, Enter and the
 * modifiers stay in reach; otherwise it sits below.
 */
export function desktopDockPlace(input: {
  readonly interactive: boolean;
  readonly keyboardOpen: boolean;
}): "none" | "above" | "below" {
  if (!input.interactive) return "none";
  return input.keyboardOpen ? "above" : "below";
}

/** How long after the phone keyboard went down a Back still counts as hiding it. */
export const KEYBOARD_BACK_GRACE_MS = 600;

/**
 * Full screen is a Modal, and Android hands its Back to the Modal as well as to the phone
 * keyboard: one Back hid the keyboard and closed full screen with it. A Back while the
 * keyboard is up, or just after it went down (the two arrive in either order), only hides
 * the keyboard.
 */
export function fullScreenBackHidesKeyboard(input: {
  readonly keyboardOpen: boolean;
  readonly keyboardClosedAt: number | null;
  readonly now: number;
}): boolean {
  if (input.keyboardOpen) return true;
  return (
    input.keyboardClosedAt !== null && input.now - input.keyboardClosedAt < KEYBOARD_BACK_GRACE_MS
  );
}

export type LiveKeyboardEvent =
  | { readonly kind: "focusReport"; readonly editable: boolean; readonly field?: string }
  | { readonly kind: "toggle" }
  | { readonly kind: "tap" }
  | { readonly kind: "released" }
  /** Back, or the keyboard's own arrow, hid the keyboard. The field still holds focus. */
  | { readonly kind: "keyboardHidden" };

export interface LiveKeyboardState {
  readonly open: boolean;
  readonly pinned: boolean;
  readonly field: string;
  /** The lock key turned password mode on: it holds until the lock is turned off. */
  readonly passwordLocked?: boolean;
}

export interface LiveKeyboardStep {
  readonly command: "focus" | "blur" | null;
  readonly pinned: boolean;
  readonly field: string;
}

/**
 * `open` is the field's real focus. The step only says what to ask the field to do.
 * `field` is the kind the hidden input is built for. A different kind is a new input
 * that must take focus, because Android keeps the previous kind's flags on a reused one.
 */
export function liveKeyboardStep(
  state: LiveKeyboardState,
  event: LiveKeyboardEvent,
): LiveKeyboardStep {
  const field = state.field;
  switch (event.kind) {
    case "toggle":
      return state.open
        ? { command: "blur", pinned: false, field }
        : { command: "focus", pinned: true, field };
    case "focusReport":
      if (event.editable) {
        // The PC often can't tell a password box from a text box, so a later "text"
        // report must not undo the lock and show what is typed.
        const reported = state.passwordLocked === true ? "password" : (event.field ?? "text");
        if (reported !== field) return { command: "focus", pinned: state.pinned, field: reported };
        return { command: state.open ? null : "focus", pinned: state.pinned, field };
      }
      return { command: state.pinned ? null : "blur", pinned: state.pinned, field };
    case "tap":
      return { command: null, pinned: state.pinned, field };
    case "released":
      return { command: "blur", pinned: false, field };
    case "keyboardHidden":
      // Blurring makes `open` false again, so the next field tap can reopen the keyboard.
      return state.open
        ? { command: "blur", pinned: false, field }
        : { command: null, pinned: state.pinned, field };
  }
}

/**
 * Refresh live-view WebSocket tickets before the server's 5-minute TTL expires.
 */
export const LIVE_VIEW_TICKET_TTL_MS = 4 * 60 * 1000;

export function isTicketFresh(
  fetchedAt: number | null,
  now: number,
  ttlMs: number = LIVE_VIEW_TICKET_TTL_MS,
): boolean {
  return fetchedAt !== null && now - fetchedAt < ttlMs;
}

/**
 * Mint a live-view ticket only when a live stream is actually going to mount.
 * Keeps idle/unfocused screens from making needless DPoP/HTTP ticket requests.
 */
/** The Computer page's tabs: the screen itself, or the machines' figures. */
export type ComputerPage = "live" | "stats";

export function needsLiveViewTicket(input: {
  readonly reachable: boolean;
  readonly focused: boolean;
  readonly appActive: boolean;
  readonly fullScreen: boolean;
  /** The Live tab is showing its stage (the Stats tab has none). */
  readonly onStage: boolean;
  readonly shown: ComputerSource;
  readonly isLive: boolean;
  readonly desktopAvailable: boolean;
}): boolean {
  if (!input.reachable) return false;
  if (!input.focused || !input.appActive) return false;
  if (input.fullScreen) return true;
  if (!input.onStage) return false;
  return input.shown === "browser" ? input.isLive : input.desktopAvailable;
}

/**
 * Only tick the 5-second clock while focused, active, and displaying a ticking
 * elapsed timer, idle countdown, help timestamp, or Auto-tap grace period.
 */
export function needsClockTick(input: {
  readonly focused: boolean;
  readonly appActive: boolean;
  readonly helpOpen: boolean;
  readonly browserDriver: SourceDriver;
  readonly desktopDriver: SourceDriver;
  readonly tapAt: number | null;
  readonly now: number;
  readonly graceMs?: number;
}): boolean {
  if (!input.focused || !input.appActive) return false;
  if (input.helpOpen) return true;
  if (input.browserDriver.state === "using" || input.browserDriver.state === "idle") return true;
  if (input.desktopDriver.state === "using") return true;
  if (input.tapAt !== null && input.now - input.tapAt < (input.graceMs ?? 3500)) return true;
  return false;
}

/** Hide the browser toolbar while the browser is idle, offline, starting, or failed. */
export function showBrowserToolbar(stage: BrowserStage): boolean {
  return stage.kind === "live";
}

export interface MappedFramePoint {
  readonly x: number;
  readonly y: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

/**
 * Maps a touch point inside the rendered frame box into remote viewport CSS
 * pixels, clamping coordinates to the frame bounds so edge gestures stay valid.
 */
export function mapFramePoint(input: {
  readonly x: number;
  readonly y: number;
  readonly box: { readonly width: number; readonly height: number };
  readonly frame: { readonly width: number; readonly height: number };
}): MappedFramePoint | null {
  const { box, frame } = input;
  if (box.width <= 0 || box.height <= 0 || frame.width <= 0 || frame.height <= 0) return null;
  const clampedX = Math.min(box.width, Math.max(0, input.x));
  const clampedY = Math.min(box.height, Math.max(0, input.y));
  const scaleX = frame.width / box.width;
  const scaleY = frame.height / box.height;
  return {
    x: clampedX * scaleX,
    y: clampedY * scaleY,
    scaleX,
    scaleY,
  };
}

/** Ignore stale FocusChanged replies whose sequence predates the latest focus-moving input. */
export function shouldApplyFocusReport(reportSeq: number | undefined, latestSeq: number): boolean {
  return reportSeq === undefined || reportSeq >= latestSeq;
}

export interface FullScreenHeaderState {
  readonly title: string;
  readonly badgeLabel: string | null;
  readonly tone: "control" | "live" | "watch" | "waiting" | "error";
  readonly action: "handBack" | "takeControl" | null;
}

/**
 * Full-screen modal header state for Browser and Desktop (watching, taking,
 * in control; the browser also has an error). Never shows "Taking control…"
 * or "Hand back" when watching passively.
 */
export function fullScreenHeader(input: {
  readonly source: ComputerSource;
  readonly youBrowser: boolean;
  readonly taking: boolean;
  readonly control: ControlView;
  readonly browserDriver: SourceDriver;
  readonly desktopDriver: SourceDriver;
  readonly desktopControl: DesktopControl;
  readonly desktopAvailable: boolean;
}): FullScreenHeaderState {
  if (input.source === "desktop") {
    if (input.desktopControl.kind === "on") {
      return {
        title: "You're in control",
        badgeLabel: "Control",
        tone: "control",
        action: "handBack",
      };
    }
    if (input.desktopControl.kind === "taking") {
      return { title: "Taking control…", badgeLabel: null, tone: "waiting", action: null };
    }
    const using = input.desktopDriver.state === "using";
    return {
      title: using ? `${input.desktopDriver.botName ?? "A bot"} · Desktop` : "Desktop",
      badgeLabel: input.desktopAvailable ? null : "Watch only",
      tone: using ? "live" : "watch",
      action: input.desktopAvailable ? "takeControl" : null,
    };
  }
  if (input.control.kind === "error") {
    return {
      title: "Browser didn't start",
      badgeLabel: null,
      tone: "error",
      action: null,
    };
  }
  if (input.youBrowser) {
    return {
      title: "You're in control",
      badgeLabel: "Control",
      tone: "control",
      action: "handBack",
    };
  }
  if (input.taking) {
    return {
      title: "Taking control…",
      badgeLabel: null,
      tone: "waiting",
      action: null,
    };
  }
  const using = input.browserDriver.state === "using";
  return {
    title: using ? `${input.browserDriver.botName ?? "A bot"} is browsing` : "Watching Brave",
    badgeLabel: using ? "Live" : "Watch only",
    tone: using ? "live" : "watch",
    action: "takeControl",
  };
}

export function dialogTitle(type: PersonalBrowserDialog["type"]): string {
  switch (type) {
    case "alert":
      return "Page message";
    case "confirm":
      return "Confirm action";
    case "prompt":
      return "Page prompt";
    case "beforeunload":
      return "Leave page?";
  }
}

export function dialogButtons(type: PersonalBrowserDialog["type"]): {
  readonly confirm: string;
  readonly cancel: string | null;
} {
  switch (type) {
    case "alert":
      return { confirm: "OK", cancel: null };
    case "confirm":
    case "prompt":
      return { confirm: "OK", cancel: "Cancel" };
    case "beforeunload":
      return { confirm: "Leave", cancel: "Stay" };
  }
}

/** Compact label for the header status pill. */
export function headerPillLabel(input: {
  readonly reachable: boolean;
  readonly headerTone: HeaderLine["tone"];
  readonly dotTone: ComputerDotTone;
}): string {
  if (!input.reachable) return "Offline";
  switch (input.headerTone) {
    case "control":
      return "In control";
    case "review":
      return "Needs you";
    case "live":
      return "Live";
    case "pending":
      return "Starting";
    case "problem":
      return "Issue";
    default:
      if (input.dotTone === "live") return "Ready";
      if (input.dotTone === "pending") return "Connecting";
      if (input.dotTone === "problem") return "Issue";
      return "Idle";
  }
}

/**
 * What Follow bot follows: the source a bot is using right now. A bot that
 * finished (even a minute ago) is not followed, so turning Follow bot on with
 * nobody working leaves the view where it is. With bots on both, the one that
 * acted last wins.
 */
export function followTarget(input: {
  readonly browserDriver: SourceDriver;
  readonly desktopDriver: SourceDriver;
  readonly lastAction: BotActionRef | null;
}): BotActionRef | null {
  const using = [input.browserDriver, input.desktopDriver].filter(
    (driver) => driver.state === "using",
  );
  if (using.length === 0) return null;
  const last = input.lastAction;
  const pick =
    using.length > 1 && last !== null
      ? (using.find((driver) => driver.source === last.source) ?? using[0]!)
      : using[0]!;
  return {
    source: pick.source,
    at: last !== null && last.source === pick.source ? last.at : (pick.since ?? 0),
    botName: pick.botName,
  };
}

/** The one line under the source switch that says what Follow bot does now. */
export function followBotHint(input: {
  readonly prefs: SourcePrefs;
  readonly shown: ComputerSource;
  readonly target: BotActionRef | null;
  readonly inControl: boolean;
}): string {
  const place = (source: ComputerSource) => (source === "desktop" ? "desktop" : "browser");
  if (!input.prefs.auto) {
    return `Pinned to the ${place(input.shown)}. Turn on to follow the bot.`;
  }
  if (input.inControl) return "Stays here while you're in control.";
  if (input.target !== null) {
    return `Following ${input.target.botName ?? "a bot"} on the ${place(input.target.source)}.`;
  }
  return "No bot is working. Switches when one starts.";
}
