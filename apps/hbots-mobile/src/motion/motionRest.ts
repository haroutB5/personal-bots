import { useEffect, useState } from "react";

import { androidPerfOptimizationOn } from "../perfFlags";

/**
 * How long a looping motion (the working avatar, the live work dot) plays before it rests. A loop
 * makes Android draw every frame, 60 a second, for as long as it runs.
 */
export const MOTION_REST_AFTER_MS = 15_000;

interface RestState {
  readonly key: string;
  readonly rested: boolean;
}

/**
 * Whether a looping motion should rest now: true once it has played `MOTION_REST_AFTER_MS`
 * without `key` changing. A new key, or the loop stopping (`runs` false, such as the screen
 * leaving the front), starts the time again.
 */
export function useMotionRest(runs: boolean, key: string): boolean {
  const enabled = androidPerfOptimizationOn("android-motion-rest");
  const [state, setState] = useState<RestState>({ key, rested: false });
  if (state.key !== key || (!runs && state.rested)) {
    setState({ key, rested: false });
  }
  const rested = state.key === key && state.rested;
  useEffect(() => {
    if (!enabled || !runs || rested) return;
    const timer = setTimeout(() => {
      setState((current) => (current.key === key ? { key, rested: true } : current));
    }, MOTION_REST_AFTER_MS);
    return () => clearTimeout(timer);
  }, [enabled, runs, key, rested]);
  return enabled && runs && rested;
}
