import { useEffect, useMemo, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";

import { dismissAlerts } from "../platform/secureStorage";
import { LockScreen } from "../screens/LockScreen";
import { tokens } from "../shell/tokens";
import { useCallLockLine, useCallSession } from "../voice/VoiceCallProvider";
import { underLock } from "./coverStyle";
import { LockCoveredContext } from "./lockCover";
import { useAppLock } from "./useAppLock";

/**
 * Keeps the app mounted underneath, so no state is lost, but not displayed while
 * locked (see {@link underLock}). Links from outside are held until the unlock.
 */
export function AppLockGate({
  children,
  onSignOut,
}: {
  readonly children: ReactNode;
  readonly onSignOut: () => void;
}) {
  const { covered, locked, noScreenLock, unlock, coveredNow } = useAppLock();
  const cover = useMemo(() => ({ covered, coveredNow }), [covered, coveredNow]);
  // An Alert is a window of its own, like a Modal, but only the native side can close it.
  useEffect(() => {
    if (covered) dismissAlerts();
  }, [covered]);
  const { display, ...hidden } = underLock(covered);
  const callLine = useCallLockLine();
  const callSession = useCallSession();
  return (
    <LockCoveredContext.Provider value={cover}>
      <View style={styles.flex}>
        <View style={[styles.flex, { display }]} {...hidden}>
          {children}
        </View>
        {locked ? (
          <LockScreen
            onUnlock={unlock}
            noScreenLock={noScreenLock}
            onSignOut={onSignOut}
            call={callLine}
            onHangUp={callSession === null ? undefined : () => callSession.end("hung_up")}
          />
        ) : covered ? (
          <View style={styles.cover} />
        ) : null}
      </View>
    </LockCoveredContext.Provider>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  cover: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: tokens.bg,
  },
});
