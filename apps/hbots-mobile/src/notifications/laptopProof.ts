/**
 * android-laptop-watch-proof: a frame from the laptop proves it reachable, so the app reports one at
 * most once a minute and native moves the laptop-offline alarm check to 5 min after it
 * (LaptopWatch.noteReachable). A hung laptop sends no frames, so it is never reported.
 */

/** Reports at most this often. Native moves the alarm at most every 50 s. */
export const PROOF_EVERY_MS = 60_000;

export interface LaptopProofDeps {
  /** Calls the listener on every inbound socket frame. Returns the stop function. */
  readonly subscribeFrames: (listener: () => void) => () => void;
  readonly report: () => void;
  readonly isOn: () => boolean;
  readonly now: () => number;
}

export function startLaptopProof(deps: LaptopProofDeps): () => void {
  let lastReportAt: number | null = null;
  return deps.subscribeFrames(() => {
    const now = deps.now();
    if (lastReportAt !== null && now >= lastReportAt && now - lastReportAt < PROOF_EVERY_MS) return;
    if (!deps.isOn()) return;
    lastReportAt = now;
    try {
      deps.report();
    } catch (cause) {
      console.warn("Could not report the laptop as reachable.", cause);
    }
  });
}
