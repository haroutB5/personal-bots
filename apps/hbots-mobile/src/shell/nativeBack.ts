/**
 * Native-first Back for the chat (1.67.75): while a chat is the focused screen and nothing in JS
 * wants Back, the native module pops it at once with react-native-screens' own dismissal instead
 * of waiting for a busy JS thread (150-200 ms frozen on a live turn). Pure state; see useNativeBack.
 */

export interface NativeBackNative {
  /** The view (any view inside the chat's screen) whose screen Back pops natively; null: none. */
  readonly setNativeBack: (viewTag: number | null) => void;
}

export interface NativeBackGate {
  /** The focused chat's view tag, or null when no chat is focused. */
  readonly setTarget: (owner: symbol, viewTag: number | null) => void;
  /** Something in JS that takes Back while active (the lock screen, the call screen). */
  readonly block: (owner: symbol, active: boolean) => void;
  /** Turned on or off by the kill switch. */
  readonly setEnabled: (enabled: boolean) => void;
}

export function createNativeBackGate(native: NativeBackNative | null): NativeBackGate {
  let target: { readonly owner: symbol; readonly viewTag: number } | null = null;
  const blockers = new Set<symbol>();
  let enabled = true;
  // What the native side was last told; undefined until the first call.
  let sent: number | null | undefined;
  const apply = () => {
    const wanted = enabled && blockers.size === 0 && target !== null ? target.viewTag : null;
    if (wanted === sent || native === null) return;
    sent = wanted;
    native.setNativeBack(wanted);
  };
  return {
    setTarget: (owner, viewTag) => {
      if (viewTag !== null) target = { owner, viewTag };
      // A chat that leaves clears only its own target: the next chat may have set its own.
      else if (target?.owner === owner) target = null;
      apply();
    },
    block: (owner, active) => {
      if (active) blockers.add(owner);
      else blockers.delete(owner);
      apply();
    },
    setEnabled: (next) => {
      enabled = next;
      apply();
    },
  };
}
