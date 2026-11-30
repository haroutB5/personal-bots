import { useIsFocused, useNavigation, useRoute } from "@react-navigation/native";
import { useEffect, useState, type RefObject } from "react";
import { findNodeHandle, type View } from "react-native";

import { popLeavingRoute, type LeavingStack } from "./nativeBack";
import { followNativeBackSwitch, nativeBackGate, setNativeBackStack } from "./nativeBackRuntime";

/**
 * Lets Back pop this chat's screen natively while the chat is the focused screen. The native pop
 * skips React Navigation's `beforeRemove`: a screen that adds a usePreventRemove guard must block
 * it with useNativeBackBlocker while the guard is on. API 33+ only (older Android goes to JS).
 * When the native side pops it, the chat's route leaves the JS stack at once (popLeavingRoute).
 */
export function useNativeBackTarget(ref: RefObject<View | null>): void {
  const focused = useIsFocused();
  const navigation = useNavigation() as unknown as LeavingStack;
  const routeKey = useRoute().key;
  const [owner] = useState(() => Symbol("chat"));
  useEffect(() => {
    followNativeBackSwitch();
    const viewTag = focused && ref.current !== null ? findNodeHandle(ref.current) : null;
    if (viewTag !== null) setNativeBackStack(navigation);
    nativeBackGate.setTarget(owner, viewTag, () => popLeavingRoute(navigation, routeKey));
    return () => nativeBackGate.setTarget(owner, null);
  }, [focused, navigation, owner, ref, routeKey]);
}
