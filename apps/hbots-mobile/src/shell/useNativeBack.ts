import { useIsFocused } from "@react-navigation/native";
import { useEffect, useState, type RefObject } from "react";
import { findNodeHandle, type View } from "react-native";

import { followNativeBackSwitch, nativeBackGate } from "./nativeBackRuntime";

/** Lets Back pop this chat's screen natively while the chat is the focused screen. */
export function useNativeBackTarget(ref: RefObject<View | null>): void {
  const focused = useIsFocused();
  const [owner] = useState(() => Symbol("chat"));
  useEffect(() => {
    followNativeBackSwitch();
    const viewTag = focused && ref.current !== null ? findNodeHandle(ref.current) : null;
    nativeBackGate.setTarget(owner, viewTag);
    return () => nativeBackGate.setTarget(owner, null);
  }, [focused, owner, ref]);
}
