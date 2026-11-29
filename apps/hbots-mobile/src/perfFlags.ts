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
  | "android-snapshot-stall-timeout";

let off: ReadonlySet<string> = new Set();

export function setPerfOff(names: ReadonlyArray<string>): void {
  off = new Set(names);
}

export function androidPerfOptimizationOn(name: AndroidPerfOptimization): boolean {
  return !off.has(name);
}

export function resetPerfOffForTest(): void {
  off = new Set();
}
