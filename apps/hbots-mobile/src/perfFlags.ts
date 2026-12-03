/**
 * Kill switches for Android speed changes, read from the server's `perfOff` list on each
 * compat check (src/compat.ts) and kept in memory. A server that sends none, or no answer yet,
 * leaves every optimisation on. Turn one off with PB_PERF_OFF=<name> on the server.
 */

export type AndroidPerfOptimization =
  /** Start a chat's snapshot request at the press, before the screen mounts. */
  | "android-preload-chat"
  /** Check for an app update when the connection comes back, at most once a minute. */
  | "android-update-on-reconnect"
  /** Compact thread snapshots (dedupe bodies + omit local turn items) before caching on disk. */
  | "android-compact-thread-cache"
  /** Use tagged DateTime.Utc JSON reviver for AES-GCM authenticated thread cache files. */
  | "android-fast-cache-decode"
  /** Ask the server to deflate large WebSocket frames (`frameDeflate`); the tunnel drops permessage-deflate. */
  | "android-socket-deflate"
  /** Ask for the socket's ticket beside the environment check instead of after it (pairing.ts). */
  | "android-parallel-socket-ticket"
  /** Warm an HTTP/1.1 connection for the socket while its ticket is fetched (networkReset.ts). */
  | "android-socket-preconnect"
  /** A chat's snapshot request gives up after 15 s with no new bytes, not 20 s in all (threadSnapshotLoader.ts). */
  | "android-snapshot-stall-timeout"
  /** OkHttp pings each WebSocket every 30 s, not 15 s, so a pong behind a big frame on 3G is not a drop (networkReset.ts). */
  | "android-socket-ping-30s"
  /** A call waits for another's connection to the same host instead of opening a throwaway one (networkReset.ts). */
  | "android-cold-connection-gate"
  /** Ask for big socket frames in 48 KB parts, and count arriving frames as a live socket (nativeSession.ts, socketWatchdog.ts). */
  | "android-socket-frame-parts"
  /** A chat opens with only the rows that cover the screen; the rest render after the slide (chat/openWindow.ts). */
  | "android-chat-open-window"
  /** Back pops a focused chat natively at once instead of waiting for JS (shell/nativeBack.ts). */
  | "android-native-back"
  /** A looping motion (working avatar, live work dot) rests after 15 s without a change (motion/motionRest.ts). */
  | "android-motion-rest"
  /** The laptop socket closes 60 s after the app leaves the screen, unless a call or a send needs it (personal/backgroundSuspend.ts). */
  | "android-background-suspend"
  /** A live laptop socket counts as a laptop-offline check, so the alarm check is put off while the app is connected (notifications/laptopProof.ts). */
  | "android-laptop-watch-proof";

let off: ReadonlySet<string> = new Set();
const watchers = new Set<() => void>();

export function setPerfOff(names: ReadonlyArray<string>): void {
  off = new Set(names);
  for (const watcher of watchers) watcher();
}

/** Runs `apply` now and after each new switch list, for settings that live outside JS. */
export function followPerfOff(apply: () => void): () => void {
  watchers.add(apply);
  apply();
  return () => {
    watchers.delete(apply);
  };
}

export function androidPerfOptimizationOn(name: AndroidPerfOptimization): boolean {
  return !off.has(name);
}

export function resetPerfOffForTest(): void {
  setPerfOff([]);
}
