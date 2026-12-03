/**
 * android-laptop-watch-proof: while the app's socket to the laptop is up it reports so, and native
 * moves the laptop-offline alarm check to 5 min after that proof (LaptopWatch.noteReachable). The
 * alert timing is unchanged: the first check after the laptop goes away is still within 5 min.
 */

/** How often a socket that stays up is reported again. Native moves the alarm at most this often. */
export const PROOF_EVERY_MS = 60_000;

export interface LaptopProofDeps {
  /** Calls the listener with whether the socket is up now, and on each change. Returns the stop function. */
  readonly subscribeConnected: (listener: (connected: boolean) => void) => () => void;
  readonly report: () => void;
  readonly isOn: () => boolean;
  readonly setInterval?: (run: () => void, ms: number) => unknown;
  readonly clearInterval?: (timer: unknown) => void;
}

export function startLaptopProof(deps: LaptopProofDeps): () => void {
  const every = deps.setInterval ?? ((run: () => void, ms: number) => setInterval(run, ms));
  const clear =
    deps.clearInterval ??
    ((timer: unknown) => clearInterval(timer as ReturnType<typeof setInterval>));
  let timer: unknown = null;
  const report = () => {
    if (!deps.isOn()) return;
    try {
      deps.report();
    } catch (cause) {
      console.warn("Could not report the laptop as reachable.", cause);
    }
  };
  const stopTimer = () => {
    if (timer === null) return;
    clear(timer);
    timer = null;
  };
  const unsubscribe = deps.subscribeConnected((connected) => {
    if (!connected) {
      stopTimer();
      return;
    }
    report();
    if (timer === null) timer = every(report, PROOF_EVERY_MS);
  });
  return () => {
    unsubscribe();
    stopTimer();
  };
}
