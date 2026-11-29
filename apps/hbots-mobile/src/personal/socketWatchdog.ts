/**
 * Tells a busy socket from a dead one (nativePersonalClient.ts). On 3G a probe's answer can queue
 * 20 s or more behind a big download on the same socket, so a late answer is waited for while
 * frames keep arriving: until 15 s pass without one, or 120 s in all. A socket silent through the
 * probe's first 4 s is dead, as before, so a dead idle socket is still noticed at once.
 */

/** Wait before the first probe of a socket. */
const FIRST_PROBE_AFTER_MS = 4_000;
/** Wait after an answer before the next probe. */
const PROBE_EVERY_MS = 5_000;
/** How long a probe has to answer when nothing else arrives either. */
const PROBE_ANSWER_MS = 4_000;
/**
 * Silence that ends the wait for a late probe. The same 15 s the RPC ping allows a busy socket
 * (nativeSession.ts), which fits a 48 KB part at 4 KB/s.
 */
const FRAME_SILENCE_MS = 15_000;
/** The longest a probe is waited for, however busy the socket, so a socket that only receives is still replaced. */
const PROBE_WAIT_CAP_MS = 120_000;

/** Frames the socket has delivered, with the time of the last one on {@link monotonicNow}'s clock. */
export interface InboundFrames {
  readonly count: () => number;
  readonly lastAt: () => number;
}

export interface SocketWatchdog {
  /** Resolves once the socket is judged dead. Never resolves after {@link SocketWatchdog.stop}. */
  readonly dead: Promise<void>;
  readonly stop: () => void;
}

/** A clock that system time changes do not move. */
export function monotonicNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/**
 * Probes until the socket is dead or the watchdog is stopped. `frames` null keeps the plain rule
 * (an answer within 4 s or the socket is dead), for a socket whose frames are not counted.
 */
export function watchSocket(
  probe: () => Promise<void>,
  frames: InboundFrames | null,
  now: () => number = monotonicNow,
): SocketWatchdog {
  let stopped = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let onStop = () => {};
  const stoppedSignal = new Promise<"stopped">((resolve) => {
    onStop = () => resolve("stopped");
  });
  const wait = (ms: number) =>
    new Promise<"waited">((resolve) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        resolve("waited");
      }, ms);
      timers.add(timer);
    });
  const pause = (ms: number) => Promise.race([wait(ms), stoppedSignal]);

  const probeOnce = async (): Promise<"answered" | "dead" | "stopped"> => {
    const sentAt = now();
    const countAtSend = frames?.count() ?? 0;
    const answer = probe().then(
      () => "answered" as const,
      () => "dead" as const,
    );
    const first = await Promise.race([answer, pause(PROBE_ANSWER_MS)]);
    if (first !== "waited") return first;
    if (frames === null || frames.count() === countAtSend) return "dead";
    for (;;) {
      const deadline = Math.min(frames.lastAt() + FRAME_SILENCE_MS, sentAt + PROBE_WAIT_CAP_MS);
      const left = deadline - now();
      if (left <= 0) return "dead";
      const next = await Promise.race([answer, pause(left)]);
      if (next !== "waited") return next;
    }
  };

  const dead = new Promise<void>((resolve) => {
    const run = async () => {
      if ((await pause(FIRST_PROBE_AFTER_MS)) === "stopped") return;
      for (;;) {
        const outcome = await probeOnce();
        if (stopped || outcome === "stopped") return;
        if (outcome === "dead") {
          resolve();
          return;
        }
        if ((await pause(PROBE_EVERY_MS)) === "stopped") return;
      }
    };
    void run();
  });

  return {
    dead,
    stop: () => {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      onStop();
    },
  };
}

/**
 * Waits until the socket ends (the first of `ends`, or the watchdog calls it dead) and stops the
 * watchdog however the wait ends, a rejected `ends` included, so no probe outlives its socket.
 */
export async function untilSocketEnds(
  watchdog: SocketWatchdog,
  ends: ReadonlyArray<Promise<unknown>>,
): Promise<void> {
  try {
    await Promise.race([...ends, watchdog.dead]);
  } finally {
    watchdog.stop();
  }
}
