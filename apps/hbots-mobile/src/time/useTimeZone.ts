import { useSyncExternalStore } from "react";

import {
  displayTimeZone,
  subscribeDisplayTimeZone,
} from "@hbots/personal-client/time/displayTimeZone";

/** The zone times are shown in. A component that draws a time and has no ticking `now` calls this. */
export function useTimeZone(): string {
  return useSyncExternalStore(subscribeDisplayTimeZone, displayTimeZone, displayTimeZone);
}
