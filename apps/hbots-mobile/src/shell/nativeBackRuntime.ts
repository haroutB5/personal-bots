import { requireOptionalNativeModule } from "expo";
import { useEffect, useState } from "react";
import { BackHandler, Platform } from "react-native";

import { androidPerfOptimizationOn, followPerfOff } from "../perfFlags";
import {
  createNativeBackGate,
  setNativeBackSettler,
  type LeavingStack,
  type NativeBackNative,
} from "./nativeBack";

interface HbotsWindowBack extends NativeBackNative {
  readonly addListener?: (event: "onNativeBack", listener: () => void) => { remove(): void };
}

const module =
  Platform.OS === "android"
    ? requireOptionalNativeModule<Partial<HbotsWindowBack>>("HbotsWindow")
    : null;
// An app whose native module predates setNativeBack keeps the JS Back.
const native: NativeBackNative | null =
  typeof module?.setNativeBack === "function"
    ? {
        setNativeBack: (viewTag) => module.setNativeBack!(viewTag),
        takeNativePop:
          typeof module.takeNativePop === "function" ? () => module.takeNativePop!() : undefined,
      }
    : null;

export const nativeBackGate = createNativeBackGate(native);
setNativeBackSettler(nativeBackGate.settle);

// The stack of the chat that set the target last (useNativeBackTarget).
let chatStack: Pick<LeavingStack, "getState"> | null = null;
export function setNativeBackStack(stack: Pick<LeavingStack, "getState">): void {
  chatStack = stack;
}

let following = false;
/** Follows the `android-native-back` kill switch from the first chat on. */
export function followNativeBackSwitch(): void {
  if (following) return;
  following = true;
  followPerfOff(() => nativeBackGate.setEnabled(androidPerfOptimizationOn("android-native-back")));
  if (native?.takeNativePop === undefined) return;
  // The pop's own event takes the chat off the JS stack as soon as JS gets to it.
  module?.addListener?.("onNativeBack", () => {
    nativeBackGate.settle();
  });
  // A second Back during the slide can reach JS before that event; this runs before the
  // navigator's listener. Settling at the stack's root is handled (it backgrounded the app from
  // the Tasks tab, 1.67.75 P2); with a screen still beneath, the navigator pops it.
  BackHandler.addEventListener(
    "hardwareBackPress",
    () => nativeBackGate.settle() && (chatStack === null || chatStack.getState().index === 0),
  );
}

/** While `active`, Back goes to JS (a screen over the chat that handles Back itself). */
export function useNativeBackBlocker(active: boolean): void {
  const [owner] = useState(() => Symbol("blocker"));
  useEffect(() => {
    nativeBackGate.block(owner, active);
    return () => nativeBackGate.block(owner, false);
  }, [active, owner]);
}
