/**
 * Remote control of the PC by its owner, from the app's Computer > Desktop:
 * what one input message becomes for the helper.
 *
 * Coordinates arrive in the pixels of the frame the app last drew and are
 * mapped onto the monitor with the same geometry the bots' screenshots use,
 * so points outside the frame are refused rather than clamped. Key names go
 * through the bots' key parser, which is the allowlist: an unknown name is
 * refused. Every command carries `remote: true`, which makes the helper tag
 * the input as the remote user's (neither a bot's nor the person at the PC's)
 * and skip the "wait for the user to stop typing" pause bots get.
 */
import {
  personalDesktopInputMovesFocus,
  type PersonalDesktopModifier,
  type PersonalDesktopViewInput,
} from "@t3tools/contracts";

import { type DesktopRect, type ScreenFrame, toPhysical } from "./desktopGeometry.ts";
import { DesktopKeyError, parseKeyCombos } from "./desktopKeys.ts";

/** The input half of the live view socket: everything a controlling client sends. */
export type RemoteDesktopInput = Extract<
  PersonalDesktopViewInput,
  { readonly _tag: "Pointer" | "Scroll" | "Keys" | "Text" }
>;

export interface RemoteCommand {
  readonly cmd: "move" | "button" | "click" | "wheel" | "keys" | "type";
  readonly params: Readonly<Record<string, unknown>>;
  readonly timeoutMs?: number;
}

export const MODIFIER_VIRTUAL_KEYS: Readonly<Record<PersonalDesktopModifier, number>> = {
  ctrl: 0x11,
  alt: 0x12,
  shift: 0x10,
  win: 0x5b,
};

/** Is this message one that drives the PC (as opposed to Ack/Viewport/Control)? */
export function isRemoteDesktopInput(
  message: PersonalDesktopViewInput,
): message is RemoteDesktopInput {
  return (
    message._tag === "Pointer" ||
    message._tag === "Scroll" ||
    message._tag === "Keys" ||
    message._tag === "Text"
  );
}

function framePoint(
  monitor: DesktopRect,
  input: { x: number; y: number; frameWidth: number; frameHeight: number },
): { x: number; y: number } {
  const frame: ScreenFrame = {
    region: monitor,
    imageWidth: Math.round(input.frameWidth),
    imageHeight: Math.round(input.frameHeight),
    monitor: 0,
  };
  return toPhysical(frame, { x: input.x, y: input.y });
}

function planPointer(
  input: Extract<RemoteDesktopInput, { readonly _tag: "Pointer" }>,
  monitor: DesktopRect,
): RemoteCommand {
  const point = framePoint(monitor, input);
  const button = input.button ?? "left";
  switch (input.action) {
    case "move":
      return { cmd: "move", params: { ...point, remote: true } };
    case "down":
      return { cmd: "button", params: { ...point, button, down: true, remote: true } };
    case "up":
      return { cmd: "button", params: { ...point, button, down: false, remote: true } };
    case "click":
      return {
        cmd: "click",
        params: {
          ...point,
          button,
          count: input.count ?? 1,
          modifiers: [...new Set(input.modifiers ?? [])].map((name) => MODIFIER_VIRTUAL_KEYS[name]),
          remote: true,
        },
      };
  }
}

/**
 * The helper command for one remote input on `monitor` (physical pixels).
 * Throws DesktopCoordinateError (outside the frame) or DesktopKeyError
 * (unknown key, more than one combination).
 */
export function planRemoteInput(input: RemoteDesktopInput, monitor: DesktopRect): RemoteCommand {
  switch (input._tag) {
    case "Pointer":
      return planPointer(input, monitor);
    case "Scroll": {
      const point = framePoint(monitor, input);
      return {
        cmd: "wheel",
        params: {
          ...point,
          dx: Math.round(input.deltaX),
          dy: Math.round(input.deltaY),
          remote: true,
        },
      };
    }
    case "Keys": {
      const combos = parseKeyCombos(input.keys);
      if (combos.length !== 1) {
        throw new DesktopKeyError("Send one key combination at a time.");
      }
      return { cmd: "keys", params: { combos, repeat: 1, remote: true } };
    }
    case "Text":
      return {
        cmd: "type",
        params: { text: input.text, remote: true },
        timeoutMs: 10_000 + input.text.length * 20,
      };
  }
}

/** Plain moves may be dropped under load; clicks, drags, keys and text never are. */
export function isDroppableInput(input: RemoteDesktopInput): boolean {
  return input._tag === "Pointer" && input.action === "move";
}

/** The queue an input waits in on its way to the PC, for its backlog cap. */
export type RemoteInputLane = "move" | "scroll" | "press" | "release" | "keys" | "text";

export function remoteInputLane(input: RemoteDesktopInput): RemoteInputLane {
  switch (input._tag) {
    case "Pointer":
      return input.action === "move" ? "move" : input.action === "up" ? "release" : "press";
    case "Scroll":
      return "scroll";
    case "Keys":
      return "keys";
    case "Text":
      return "text";
  }
}

/**
 * The most inputs of each kind that may wait on the PC at once (a slow or
 * stuck PC, or a phone flushing a queue after a bad link). Past it a move or
 * a scroll is dropped (a newer one follows) and anything else is refused, so
 * nothing queues without bound. Releases get the most room: a refused
 * release would leave a button held until control is handed back. Moves are
 * counted against everything waiting, so they give way to clicks and keys.
 */
export const REMOTE_INPUT_BACKLOG: Readonly<Record<RemoteInputLane, number>> = {
  move: 6,
  scroll: 8,
  press: 16,
  release: 24,
  keys: 32,
  text: 4,
};

export type RemoteBacklogVerdict = "send" | "drop" | "refuse";

/**
 * Whether an input may join the queue: `waiting` is how many inputs of its
 * lane this socket has in flight, `pending` how many the PC has in all.
 */
export function remoteBacklogVerdict(
  lane: RemoteInputLane,
  waiting: number,
  pending: number,
): RemoteBacklogVerdict {
  const cap = REMOTE_INPUT_BACKLOG[lane];
  const full = lane === "move" ? pending >= cap : waiting >= cap;
  if (!full) return "send";
  return lane === "move" || lane === "scroll" ? "drop" : "refuse";
}

/**
 * Per-socket token bucket: a burst of `capacity` inputs, refilled at
 * `perSecond`. A finger dragging at 30 moves a second fits; a script
 * flooding the socket does not.
 */
export class InputRateLimiter {
  private tokens: number;
  private last: number;
  private readonly capacity: number;
  private readonly perSecond: number;
  private readonly now: () => number;

  constructor(options: { capacity: number; perSecond: number; now?: () => number }) {
    this.capacity = options.capacity;
    this.perSecond = options.perSecond;
    this.now = options.now ?? Date.now;
    this.tokens = options.capacity;
    this.last = this.now();
  }

  take(): boolean {
    const at = this.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((at - this.last) / 1000) * this.perSecond);
    this.last = at;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

export const REMOTE_INPUT_RATE = { capacity: 60, perSecond: 40 } as const;

/** Where keyboard focus is on the PC, as the controlling socket hears it. */
export interface RemoteFocus {
  readonly editable: boolean;
  readonly password?: boolean;
  /** The focused field, as fractions of the monitor (only the part on it). */
  readonly rect?: { x: number; y: number; width: number; height: number };
}

const isRect = (value: unknown): value is DesktopRect =>
  typeof value === "object" &&
  value !== null &&
  ["x", "y", "width", "height"].every(
    (key) =>
      typeof (value as Record<string, unknown>)[key] === "number" &&
      Number.isFinite((value as Record<string, number>)[key]),
  );

/**
 * The helper's `focus` answer as a report for the app, or null when there is
 * nothing to say (a newer ask superseded it). The field's rect is clipped to
 * `monitor` and given as fractions of it; a field off the monitor (a
 * minimised window, another screen) has no rect.
 */
export function focusReport(
  result: Readonly<Record<string, unknown>>,
  monitor: DesktopRect,
): RemoteFocus | null {
  if (result.skipped === true || typeof result.editable !== "boolean") return null;
  if (!result.editable) return { editable: false };
  const field = isRect(result.rect) ? result.rect : isRect(result.caret) ? result.caret : null;
  let rect: RemoteFocus["rect"];
  if (field !== null && monitor.width > 0 && monitor.height > 0) {
    const left = Math.max(field.x, monitor.x);
    const top = Math.max(field.y, monitor.y);
    const right = Math.min(field.x + field.width, monitor.x + monitor.width);
    const bottom = Math.min(field.y + field.height, monitor.y + monitor.height);
    if (right > left && bottom > top) {
      rect = {
        x: (left - monitor.x) / monitor.width,
        y: (top - monitor.y) / monitor.height,
        width: (right - left) / monitor.width,
        height: (bottom - top) / monitor.height,
      };
    }
  }
  return {
    editable: true,
    ...(result.password === true ? { password: true } : {}),
    ...(rect === undefined ? {} : { rect }),
  };
}

/** Validate, clip and scale geometry only; discard every other helper property. */
export function editableRegionsReport(
  result: Readonly<Record<string, unknown>>,
  monitor: DesktopRect,
): ReadonlyArray<{ readonly rect: NonNullable<RemoteFocus["rect"]>; readonly password?: boolean }> {
  if (!Array.isArray(result.rects)) return [];
  return result.rects.slice(0, 200).flatMap((field: unknown) => {
    if (!isRect(field) || field.width <= 0 || field.height <= 0) return [];
    const focus = focusReport(
      {
        editable: true,
        rect: field,
        password: (field as unknown as Record<string, unknown>).password === true,
      },
      monitor,
    );
    return focus?.rect === undefined
      ? []
      : [{ rect: focus.rect, ...(focus.password ? { password: true } : {}) }];
  });
}

/**
 * Could this input have moved keyboard focus? A click or button release
 * (tap, mouse), any key (Tab, Enter, Esc, Alt+Tab, Win), and text with a
 * newline (Enter submits a form or opens a result).
 */
export function movesFocus(input: RemoteDesktopInput): boolean {
  return personalDesktopInputMovesFocus(input);
}
