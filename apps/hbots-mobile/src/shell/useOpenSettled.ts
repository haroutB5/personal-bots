import { useNavigation, type ParamListBase } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useEffect, useState } from "react";

/** A slide that never reports its end (no animation, an old stack) settles after this long. */
export const OPEN_SETTLE_FALLBACK_MS = 800;

/**
 * False until this stack screen's opening slide has ended, so work that would only draw off
 * screen can wait for it instead of competing with the slide (1.67.75).
 */
export function useOpenSettled(): boolean {
  const navigation = useNavigation<NativeStackNavigationProp<ParamListBase>>();
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (settled) return;
    const settle = () => setSettled(true);
    const timer = setTimeout(settle, OPEN_SETTLE_FALLBACK_MS);
    const unsubscribe = navigation.addListener("transitionEnd", (event) => {
      if (!event.data.closing) settle();
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [navigation, settled]);
  return settled;
}
