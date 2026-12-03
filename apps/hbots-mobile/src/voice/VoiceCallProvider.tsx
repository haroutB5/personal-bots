import {
  createContext,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type PropsWithChildren,
} from "react";
import { AppState, PermissionsAndroid } from "react-native";

import { appAtomRegistry } from "../personal/atomRegistry";
import { setVoiceCallActive } from "../personal/backgroundHolds";
import type { NativePersonal } from "../personal/nativePersonalClient";
import {
  createCallSession,
  IDLE_VIEW,
  type CallSession,
  type CallView,
  type MicAnswer,
} from "./callSession";
import { lockCallLine, type LockCallLine } from "./callLock";
import { callIsOver } from "./callViewModel";
import { callNotificationAsk } from "./callNotificationAsk";
import { hbotsVoice } from "./hbotsVoice";
import { createVoiceRunner } from "./nativeVoiceRunner";
import { createVoiceCallPort } from "./voiceCallPort";
import { registerCallSessionForWipe } from "./voiceWipe";

export async function askMicrophone(): Promise<MicAnswer> {
  const result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
  if (result === PermissionsAndroid.RESULTS.GRANTED) return "granted";
  if (result === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN) return "blocked";
  return "denied";
}

const CallSessionContext = createContext<CallSession | null>(null);

export function VoiceCallProvider({
  native,
  children,
}: PropsWithChildren<{ readonly native: NativePersonal }>) {
  const [session] = useState<CallSession>(() => {
    const { api, fetchSnapshot } = createVoiceCallPort(createVoiceRunner(native, appAtomRegistry));
    return createCallSession({
      native: hbotsVoice,
      api,
      fetchSnapshot,
      askMic: askMicrophone,
      notifications: callNotificationAsk,
    });
  });

  useEffect(() => {
    registerCallSessionForWipe(session);
    session.appForegrounded();
    const appState = AppState.addEventListener("change", (next) => {
      if (next === "active") session.appForegrounded();
    });
    return () => {
      appState.remove();
      registerCallSessionForWipe(null);
      session.dispose();
    };
  }, [session]);

  // A call keeps the laptop socket open behind another app (personal/backgroundSuspend.ts).
  useEffect(() => {
    // Over when it ends, not when the call view closes (a paused timer in the background).
    const sync = () => {
      const view = session.getView();
      setVoiceCallActive(view.call !== null && !callIsOver(view.snapshot.state), Date.now());
    };
    sync();
    const stop = session.subscribe(sync);
    return () => {
      stop();
      setVoiceCallActive(false, Date.now());
    };
  }, [session]);

  return <CallSessionContext.Provider value={session}>{children}</CallSessionContext.Provider>;
}

export function useCallSession(): CallSession | null {
  return useContext(CallSessionContext);
}

const NO_SUBSCRIBE = () => () => {};
const NO_VIEW = () => IDLE_VIEW;

export function useCallView(): CallView {
  const session = useCallSession();
  return useSyncExternalStore(
    session === null ? NO_SUBSCRIBE : session.subscribe,
    session === null ? NO_VIEW : session.getView,
    NO_VIEW,
  );
}

export function useCallLockLine(): LockCallLine | null {
  return lockCallLine(useCallView());
}
