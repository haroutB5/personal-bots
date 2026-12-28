import { createContext } from "react";

export interface LockCover {
  /** The app lock hides the app now. */
  readonly covered: boolean;
  /** The lock is closed or due to close; true before the view catches up with a resume. */
  readonly coveredNow: () => boolean;
}

/** Outside an AppLockGate nothing is locked. */
export const LockCoveredContext = createContext<LockCover>({
  covered: false,
  coveredNow: () => false,
});
