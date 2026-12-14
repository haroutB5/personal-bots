import { showBootError } from "./lib/bootError";
import { chunkLoadState } from "./lib/chunkReloadGuard";

// hbots hold chunk-recovery: upstream calls handleChunkLoadErrors() here, which reloads at once on
// any failed chunk. main.tsx's listener reloads only while the server answers, so a phone that is
// offline keeps its screen; both listeners together would let upstream's reload win.

// Safari has no Symbol.dispose, so a lowered `using` finds no disposer there and throws.
for (const name of ["dispose", "asyncDispose"] as const) {
  if (!(name in Symbol)) {
    Object.defineProperty(Symbol, name, { value: Symbol.for(`Symbol.${name}`) });
  }
}

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
export const boot = import("./main")
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!chunkLoadState.reloadScheduled) showBootError(error);
  });
