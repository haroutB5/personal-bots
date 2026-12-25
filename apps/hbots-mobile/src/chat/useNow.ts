import { useEffect, useState } from "react";

import { subscribeDisplayTimeZone } from "@hbots/personal-client/time/displayTimeZone";

/**
 * Renders on a timer so relative labels ("5 min", "Updated 2m ago") stay current, and at once when
 * the phone changes zone, so whatever is worked out from `now` is worked out again.
 */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = setInterval(tick, intervalMs);
    const unsubscribe = subscribeDisplayTimeZone(tick);
    return () => {
      clearInterval(timer);
      unsubscribe();
    };
  }, [intervalMs]);
  return now;
}
