import { useEffect, useMemo, useRef } from "react";
import { AppState } from "react-native";

import { nativeNotify } from "../notifications/nativeNotify";
import { androidPerfOptimizationOn } from "../perfFlags";
import type { NativePersonal } from "../personal/nativePersonalClient";
import {
  buildWorkingFeed,
  createWorkingPublisher,
  HEARTBEAT_MS,
  type WorkingPublisher,
} from "./workingFeed";
import { useWorkingThreads } from "./useWorkingThreads";

/**
 * Mounted while a session is ready. It tells the native "bots working" notification who is running,
 * resends every 15 s so native keeps it alive, and clears it when the last run ends. If this
 * process is frozen the heartbeat stops and native expires the notification by itself.
 */
export function WorkingBridge({ native }: { readonly native: NativePersonal }) {
  const view = useWorkingThreads(native);
  const publisher = useRef<WorkingPublisher | null>(null);
  if (publisher.current === null) {
    publisher.current = createWorkingPublisher({
      set: (feed) => {
        try {
          nativeNotify?.setWorking(feed.map((bot) => ({ ...bot })));
        } catch (cause) {
          console.warn("Could not update the working notification.", cause);
        }
      },
      clear: () => {
        try {
          nativeNotify?.clearWorking();
        } catch (cause) {
          console.warn("Could not clear the working notification.", cause);
        }
      },
    });
  }

  const feed = useMemo(
    () => (view.status === "ready" ? buildWorkingFeed(view.threads, view.notes) : null),
    [view],
  );

  const latestFeed = useRef(feed);
  useEffect(() => {
    latestFeed.current = feed;
    publisher.current?.update(feed);
  }, [feed]);

  useEffect(() => {
    const suspendOn = () => androidPerfOptimizationOn("android-background-suspend");
    // With android-background-suspend, only while connected: back from the background the last list
    // may be minutes old. The list is sent again even if unchanged, so it replaces the not-live notice.
    const heartbeat = () => {
      if (!suspendOn()) {
        publisher.current?.heartbeat();
        return;
      }
      if (native.readConnection().connected) publisher.current?.refresh(latestFeed.current);
    };
    // On screen: a notice marked not live, or one a killed process left, goes at once; the live list
    // follows as soon as the app has one.
    const attach = () => {
      if (!suspendOn()) {
        heartbeat();
        return;
      }
      try {
        nativeNotify?.attachWorking?.();
      } catch (cause) {
        console.warn("Could not refresh the working notification.", cause);
      }
      publisher.current?.forget();
      heartbeat();
    };
    if (suspendOn() && AppState.currentState === "active") attach();
    const timer = setInterval(heartbeat, HEARTBEAT_MS);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") attach();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
      // A session that ends, or this bridge unmounting, leaves no notification behind.
      publisher.current?.update([]);
      publisher.current?.reset();
    };
  }, [native]);

  return null;
}
