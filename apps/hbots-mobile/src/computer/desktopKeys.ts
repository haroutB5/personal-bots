/**
 * The keyboard half of remote desktop control: the phone keyboard's text and
 * keys, the key bar's sticky modifiers, as the server's key names (its
 * allowlist parses them). Pure, so it is tested without a screen.
 */
import {
  PERSONAL_DESKTOP_REMOTE_TEXT_MAX,
  type PersonalDesktopModifier,
  type PersonalDesktopViewInput,
} from "@t3tools/contracts";

export type DesktopKeyInput = Extract<PersonalDesktopViewInput, { _tag: "Keys" | "Text" }>;

export const MODIFIER_ORDER: ReadonlyArray<PersonalDesktopModifier> = [
  "ctrl",
  "alt",
  "shift",
  "win",
];

/** A combination string the server parses: modifiers in a fixed order, then the key. */
export function comboString(
  modifiers: Iterable<PersonalDesktopModifier>,
  key: string | null,
): string {
  const held = new Set(modifiers);
  const parts: string[] = MODIFIER_ORDER.filter((name) => held.has(name));
  if (key !== null) parts.push(key === "+" ? "plus" : key === " " ? "space" : key);
  return parts.join("+");
}

/** One named key (the key bar, the phone keyboard's Enter or Backspace) with the armed modifiers. */
export function desktopKey(
  name: string,
  sticky: ReadonlySet<PersonalDesktopModifier> = new Set(),
): DesktopKeyInput {
  return { _tag: "Keys", keys: comboString(sticky, name) };
}

/** The phone keyboard's `onKeyPress` keys that are not text, as the server's names. */
export function softKeyName(key: string): string | null {
  switch (key) {
    case "Backspace":
      return "backspace";
    case "Enter":
      return "enter";
    case "Tab":
      return "tab";
    case "Escape":
      return "esc";
    default:
      return null;
  }
}

/**
 * Text from the phone keyboard. With modifiers armed the first character is
 * pressed as a combination (Ctrl, then "c", is Ctrl+C) and the rest is typed;
 * long text goes in chunks the server accepts. A newline presses Enter.
 */
/** How close together a key press and a submit must be to be one Enter. */
export const SOFT_ENTER_TWIN_MS = 150;

export type SoftEnterSource = "keyPress" | "submit";

/**
 * Android can report one press of the keyboard's Enter twice: as a key press and as
 * the field's submit. The second of a pair from different sources is dropped; two
 * presses from the same source are two Enters.
 */
export function createSoftEnterFilter(
  now: () => number,
  twinMs: number = SOFT_ENTER_TWIN_MS,
): (source: SoftEnterSource) => boolean {
  let last: { readonly source: SoftEnterSource; readonly at: number } | null = null;
  return (source) => {
    const at = now();
    const twin = last !== null && last.source !== source && at - last.at < twinMs;
    last = twin ? null : { source, at };
    return !twin;
  };
}

export function desktopTextInputs(
  text: string,
  sticky: ReadonlySet<PersonalDesktopModifier> = new Set(),
): DesktopKeyInput[] {
  const chars = [...text];
  if (chars.length === 0) return [];
  const inputs: DesktopKeyInput[] = [];
  let rest = chars;
  if (sticky.size > 0) {
    const first = chars[0]!;
    const name = first === "\n" ? "enter" : /^[a-z]$/i.test(first) ? first.toLowerCase() : first;
    const modifiers = new Set(sticky);
    if (/^[A-Z]$/.test(first)) modifiers.add("shift");
    inputs.push({ _tag: "Keys", keys: comboString(modifiers, name) });
    rest = chars.slice(1);
  }
  for (let start = 0; start < rest.length; start += PERSONAL_DESKTOP_REMOTE_TEXT_MAX) {
    inputs.push({
      _tag: "Text",
      text: rest.slice(start, start + PERSONAL_DESKTOP_REMOTE_TEXT_MAX).join(""),
    });
  }
  return inputs;
}

/** Arms a modifier for the next key, or disarms it when it was armed. */
export function toggleSticky(
  sticky: ReadonlySet<PersonalDesktopModifier>,
  modifier: PersonalDesktopModifier,
): ReadonlySet<PersonalDesktopModifier> {
  const next = new Set(sticky);
  if (next.has(modifier)) next.delete(modifier);
  else next.add(modifier);
  return next;
}

/**
 * The Windows key's name on this PC: Linux calls it Super. The status's stop
 * key tells them apart (Esc on Windows, Super+Shift+F12 on Linux).
 */
export function superKeyLabel(stopHotkey: string | null | undefined): string {
  return stopHotkey !== null && stopHotkey !== undefined && /super/i.test(stopHotkey)
    ? "Super"
    : "Win";
}

export interface DesktopKeyAction {
  readonly label: string;
  readonly detail: string;
  /** The key or combination, as the server's names (`ctrl+c`, `alt+tab`). */
  readonly keys: string;
}

/** The key bar's More sheet: keys a phone keyboard does not have. */
export const DESKTOP_MORE_KEYS: ReadonlyArray<DesktopKeyAction> = [
  { label: "Backspace", detail: "Delete the character before the cursor", keys: "backspace" },
  { label: "Delete", detail: "Delete the character after the cursor", keys: "delete" },
  { label: "Copy", detail: "Ctrl+C", keys: "ctrl+c" },
  { label: "Paste", detail: "Ctrl+V: what is on the PC's clipboard", keys: "ctrl+v" },
  { label: "Undo", detail: "Ctrl+Z", keys: "ctrl+z" },
  { label: "Select all", detail: "Ctrl+A", keys: "ctrl+a" },
  { label: "Switch window", detail: "Alt+Tab", keys: "alt+tab" },
  { label: "Home", detail: "Start of the line", keys: "home" },
  { label: "End", detail: "End of the line", keys: "end" },
  { label: "Page up", detail: "One screen up", keys: "pageup" },
  { label: "Page down", detail: "One screen down", keys: "pagedown" },
];
