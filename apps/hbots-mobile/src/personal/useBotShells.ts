import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";

import type { EnvironmentThreadShell } from "@hbots/personal-client/bots/threadShell";

import type { NativePersonal } from "./nativePersonalClient";

export interface BotShells {
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly status: "empty" | "synchronizing" | "live";
  /** The shells came over the connection that is open now, not over one that dropped. */
  readonly fresh: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
}

/**
 * Bot chats from the one shared shells store: snapshot, then upserts and
 * removals. No interval. A shell missing from `personalBots.list` refreshes
 * the list once; foreground refreshes it too.
 */
export function useBotShells(native: NativePersonal, environmentId: EnvironmentId): BotShells {
  const store = native.bots.usePersonalBotShells(environmentId);
  const list = native.bots.usePersonalBotsList(environmentId);
  const connection = native.useConnectionState();
  const connected = connection.phase === "connected";
  // Every subscribe starts with a snapshot, which is a new map. The map that was here while the
  // connection was down stays old until then.
  const [oldData, setOldData] = useState(connected ? null : store.data);
  if (!connected && oldData !== store.data) setOldData(store.data);

  const shells = useMemo<ReadonlyArray<EnvironmentThreadShell>>(
    () =>
      store.data === null
        ? []
        : [...store.data.values()].map((thread) => ({ ...thread, environmentId })),
    [environmentId, store.data],
  );

  const refreshList = list.refresh;
  const knownIds = useMemo(
    () => new Set((list.data?.threads ?? []).map((link) => link.threadId as string)),
    [list.data],
  );
  const unknownIds = useMemo(
    () =>
      store.data === null || list.data === null
        ? ""
        : [...store.data.keys()]
            .filter((threadId) => !knownIds.has(threadId))
            .toSorted()
            .join(","),
    [knownIds, list.data, store.data],
  );
  const refreshedUnknownIds = useRef("");
  useEffect(() => {
    if (unknownIds.length === 0 || refreshedUnknownIds.current === unknownIds) return;
    refreshedUnknownIds.current = unknownIds;
    refreshList();
  }, [refreshList, unknownIds]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") refreshList();
    });
    return () => subscription.remove();
  }, [refreshList]);

  return {
    shells,
    status: !connected ? "empty" : store.isSuccess ? "live" : "synchronizing",
    fresh: connected && store.data !== null && store.data !== oldData,
    error: store.error,
    refresh: store.refresh,
  };
}
