import { requireOptionalNativeModule } from "expo";
import { useEffect, useState } from "react";
import { BackHandler, Platform } from "react-native";

import { androidPerfOptimizationOn, followPerfOff } from "../perfFlags";
import { createNativeBackGate, setNativeBackSettler, type NativeBackNative } from "./nativeBack";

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
  // A second Back during the slide can reach JS before that event. Added after the navigator's
  // listener, so it runs first. A Back that settled the leaving chat is handled: falling through
  // put the app in the background from the Tasks tab (1.67.75 P2).
  BackHandler.addEventListener("hardwareBackPress", () => nativeBackGate.settle());
}

/** While `active`, Back goes to JS (a screen over the chat that handles Back itself). */
export function useNativeBackBlocker(active: boolean): void {
  const [owner] = useState(() => Symbol("blocker"));
  useEffect(() => {
    nativeBackGate.block(owner, active);
    return () => nativeBackGate.block(owner, false);
  }, [active, owner]);
}
