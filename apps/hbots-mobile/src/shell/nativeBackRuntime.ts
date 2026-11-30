import { requireOptionalNativeModule } from "expo";
import { useEffect, useState } from "react";
import { Platform } from "react-native";

import { androidPerfOptimizationOn, followPerfOff } from "../perfFlags";
import { createNativeBackGate, type NativeBackNative } from "./nativeBack";

const module =
  Platform.OS === "android"
    ? requireOptionalNativeModule<Partial<NativeBackNative>>("HbotsWindow")
    : null;
// An app whose native module predates setNativeBack keeps the JS Back.
const native: NativeBackNative | null =
  typeof module?.setNativeBack === "function"
    ? { setNativeBack: (viewTag) => module.setNativeBack!(viewTag) }
    : null;

export const nativeBackGate = createNativeBackGate(native);

let following = false;
/** Follows the `android-native-back` kill switch from the first chat on. */
export function followNativeBackSwitch(): void {
  if (following) return;
  following = true;
  followPerfOff(() => nativeBackGate.setEnabled(androidPerfOptimizationOn("android-native-back")));
}

/** While `active`, Back goes to JS (a screen over the chat that handles Back itself). */
export function useNativeBackBlocker(active: boolean): void {
  const [owner] = useState(() => Symbol("blocker"));
  useEffect(() => {
    nativeBackGate.block(owner, active);
    return () => nativeBackGate.block(owner, false);
  }, [active, owner]);
}
