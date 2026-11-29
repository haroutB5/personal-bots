/**
 * Server-side kill switches for performance changes. Each optimization is on
 * by default and is turned off, without a release, by naming it in the
 * server's environment and restarting:
 *
 *   PB_PERF_OFF=session-prewarm,task-summaries
 *
 * The client-side switches live in apps/web/src/features/personal/perfFlags.ts
 * (scripts/personal/perf/README.md lists both). A name that starts with `android-`
 * is for the Android app: the server only passes it on, in the `perfOff` list of
 * `/api/personal/client-compat`, and the phone reads it on each compat check.
 */
export const SERVER_PERF_OFF_ENV = "PB_PERF_OFF";

export type ServerPerfOptimization =
  /** Start a personal bot chat's provider session when the chat is opened. */
  | "session-prewarm"
  /** Send task summaries, not full bodies, on `personalTasks.subscribe`. */
  | "task-summaries"
  /** Read the open tasks of the `personalTasks.subscribe` replay through the status index. */
  | "task-replay-index"
  /** The bots list reads the owner's newest message (`lastOwnerMessageAt`) for unarchived chats only. */
  | "owner-message-active-links"
  /** Push `personalBots.list({ omitArchived })` filtering into SQL instead of decoding archived links. */
  | "list-links-omit-archived-sql"
  /** The Bots app's shell leaves out idle archived bot chats (personalShellSlim.ts). */
  | "shell-omit-archived"
  /** Thread snapshots drop a tool update whose completion has the same timestamp (ActivityPayloadProjection.ts). */
  | "tool-update-tie-dedup"
  /** Thread reads that opt in send previews of finished reasoning and long tool commands (threadTextPreviews.ts). */
  | "text-previews"
  /** /ws sends large frames deflated to clients that ask with `frameDeflate` (socketFrames.ts). */
  | "socket-deflate"
  /** Frames of 32K characters or more are deflated on zlib's thread pool, not the event loop (socketFrames.ts). */
  | "socket-deflate-off-loop"
  /** /ws slips a pong in every 32 KB of frames to phone sockets, so a long download does not starve OkHttp's ping (socketFrames.ts). */
  | "socket-busy-pong"
  /** Send each running task's live status line ("Running: build APK"), checked every 5 s. */
  | "task-live-status";

export function serverPerfOptimizationOn(
  name: ServerPerfOptimization,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const off = env[SERVER_PERF_OFF_ENV];
  if (!off) return true;
  return !off
    .split(",")
    .map((entry) => entry.trim())
    .includes(name);
}

/** The `android-` names in PB_PERF_OFF, once each, in the order written. */
export function androidPerfOff(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReadonlyArray<string> {
  const names = (env[SERVER_PERF_OFF_ENV] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("android-"));
  return [...new Set(names)];
}
