import * as Context from "effect/Context";

/**
 * hbots hold cleanup-frees-packages-in-kept-worktrees: upstream's storage cleanup deletes
 * node_modules and tagged build caches from a worktree it keeps for local changes. Here a kept
 * worktree stays completely untouched, so that part is off. Upstream's own tests provide `false`
 * to cover its code.
 */
export const KeptWorktreeFreeingHeldOff = Context.Reference<boolean>(
  "t3/storageCleanup/KeptWorktreeFreeingHeldOff",
  { defaultValue: () => true },
);
