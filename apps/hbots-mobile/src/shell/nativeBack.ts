/**
 * Native-first Back for the chat (1.67.75): while a chat is the focused screen and nothing in JS
 * wants Back, the native module pops it at once with react-native-screens' own dismissal instead
 * of waiting for a busy JS thread (150-200 ms frozen on a live turn). Pure state; see useNativeBack.
 */

export interface NativeBackNative {
  /** The view (any view inside the chat's screen) whose screen Back pops natively; null: none. */
  readonly setNativeBack: (viewTag: number | null) => void;
  /**
   * The view tag of a chat the native side popped that JS has not taken off its stack yet, and
   * forgets it; null when none. Missing on an app whose native module predates it.
   */
  readonly takeNativePop?: () => number | null;
}

export interface NativeBackGate {
  /**
   * The focused chat's view tag, or null when no chat is focused. `leave` takes that chat's route
   * off the JS stack after the native side popped it.
   */
  readonly setTarget: (owner: symbol, viewTag: number | null, leave?: () => void) => void;
  /**
   * Brings the JS stack up to a native pop: the popped chat's route leaves now, not when the
   * fragment is destroyed after the slide. Runs on the pop's event and before anything that
   * navigates or handles Back, whichever reaches JS first. True when a chat left.
   */
  readonly settle: () => boolean;
  /** Something in JS that takes Back while active (the lock screen, the call screen). */
  readonly block: (owner: symbol, active: boolean) => void;
  /** Turned on or off by the kill switch. */
  readonly setEnabled: (enabled: boolean) => void;
}

export function createNativeBackGate(native: NativeBackNative | null): NativeBackGate {
  let target: {
    readonly owner: symbol;
    readonly viewTag: number;
    readonly leave: (() => void) | undefined;
  } | null = null;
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
    setTarget: (owner, viewTag, leave) => {
      if (viewTag !== null) target = { owner, viewTag, leave };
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
    settle: () => {
      const popped = native?.takeNativePop?.() ?? null;
      if (popped === null) return false;
      // The native side forgot the chat when it popped it.
      sent = null;
      const leaving = target !== null && target.viewTag === popped ? target : null;
      if (leaving !== null) target = null;
      leaving?.leave?.();
      apply();
      return leaving !== null;
    },
  };
}

/** The slice of a stack navigation object that removes one route. */
export interface LeavingStack {
  readonly getState: () => {
    readonly key: string;
    readonly index: number;
    readonly routes: ReadonlyArray<{ readonly key: string }>;
  };
  readonly dispatch: (action: {
    readonly type: "POP";
    readonly payload: { readonly count: number };
    readonly source: string;
    readonly target: string;
  }) => void;
}

/**
 * Removes the route `routeKey` from its stack, and only that route (routes pushed above it stay),
 * as react-native-screens' onDismissed does. Nothing when it already left: that late onDismissed
 * then finds no route and does nothing either.
 */
export function popLeavingRoute(stack: LeavingStack, routeKey: string): void {
  const state = stack.getState();
  if (!state.routes.slice(0, state.index + 1).some((route) => route.key === routeKey)) return;
  stack.dispatch({ type: "POP", payload: { count: 1 }, source: routeKey, target: state.key });
}

let settler: () => boolean = () => false;

/** The runtime's gate (nativeBackRuntime) registers its settle here. */
export function setNativeBackSettler(next: () => boolean): void {
  settler = next;
}

/**
 * Call before navigating to a chat: a chat the native side already popped leaves the JS stack
 * first, so the navigation cannot rewrite the leaving route's params (Chat has no getId).
 */
export function settleNativeBack(): boolean {
  return settler();
}
