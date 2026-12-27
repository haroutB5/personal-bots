// oxlint-disable effecttsgo/node-builtin-import -- worker owns synchronous JSON parsing.
import * as NodeSea from "node:sea";
import * as NodeTimers from "node:timers";
import * as NodeWorkerThreads from "node:worker_threads";

import type { TranscriptParsePosition, TranscriptParseResult } from "./usageTranscriptReader.ts";

let worker: NodeWorkerThreads.Worker | undefined;
let idleTimer: ReturnType<typeof NodeTimers.setTimeout> | undefined;
let queue: Promise<unknown> = Promise.resolve();

/** One reusable worker, one file at a time. No transcript bodies cross back. */
export function readDeepSeekOnWorker(
  filePath: string,
  resumeFrom?: TranscriptParsePosition,
  options?: { readonly streamingThresholdBytes?: number; readonly signal?: AbortSignal },
): Promise<TranscriptParseResult | null> {
  // A signal cannot cross to the worker. An aborted scan skips the files still waiting here and
  // drops the one being read.
  const { signal, ...workerOptions } = options ?? {};
  const run = queue.then(() => {
    if (signal?.aborted) return null;
    // The executable has no sibling worker script. Its existing inline path
    // remains available, as it does when the worker switch is off.
    if (NodeSea.isSea()) throw new Error("Transcript worker needs a script runtime");
    if (idleTimer !== undefined) NodeTimers.clearTimeout(idleTimer);
    const active = (worker ??= new NodeWorkerThreads.Worker(
      new URL(
        import.meta.url.endsWith(".ts")
          ? "../usage-transcript-worker.ts"
          : "./usage-transcript-worker.mjs",
        import.meta.url,
      ),
    ));
    // Keep an idle worker error from becoming an uncaught server error too.
    // The per-request listener below rejects the current read when busy.
    if (active.listenerCount("error") === 0)
      active.on("error", () => {
        if (worker === active) worker = undefined;
      });
    active.ref();
    return new Promise<TranscriptParseResult | null>((resolve, reject) => {
      const cleanup = () => {
        active.removeListener("message", onMessage);
        active.removeListener("error", onError);
        active.removeListener("exit", onExit);
      };
      const onError = (error: Error) => {
        cleanup();
        if (worker === active) worker = undefined;
        void active.terminate();
        reject(error);
      };
      const onExit = (code: number) => onError(new Error(`Transcript worker exited (${code})`));
      const onMessage = (result: TranscriptParseResult | null) => {
        cleanup();
        active.unref();
        // Release memory after a provider refresh/usage scan has finished.
        // This worker lifecycle is outside Effect; the idle timer must unref
        // so a completed command never stays alive just to release the worker.
        // oxlint-disable-next-line effecttsgo/global-timers -- native worker cleanup needs an unref timer outside any fiber, as in opencodeUsageReader
        idleTimer = NodeTimers.setTimeout(() => {
          if (worker === active) worker = undefined;
          void active.terminate();
        }, 10_000);
        idleTimer.unref();
        resolve(signal?.aborted ? null : result);
      };
      active.once("message", onMessage);
      active.once("error", onError);
      active.once("exit", onExit);
      try {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker port takes no target origin
        active.postMessage({ filePath, resumeFrom, options: workerOptions });
      } catch (error) {
        onError(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
  queue = run.catch(() => undefined);
  return run;
}
