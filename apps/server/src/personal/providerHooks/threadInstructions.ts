/**
 * Each attached thread's own bot persona on a shared provider runtime.
 *
 * A runtime that serves several app threads was opened with one thread's instructions. Every
 * turn (and an OpenCode 2 compaction, which runs through its own startTurn) gets its own
 * thread's persona instead, so a shared runtime never answers as its opener.
 *
 * @module personal/providerHooks/threadInstructions
 */
import type { ThreadId } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

type Runtime = ProviderAdapter.ProviderAdapterSessionRuntime;
type TurnInput = ProviderAdapter.ProviderAdapterTurnInput;

const byRuntime = new WeakMap<Runtime, Map<ThreadId, string>>();

const instructionsOf = (runtime: Runtime): Map<ThreadId, string> => {
  let map = byRuntime.get(runtime);
  if (map === undefined) {
    map = new Map();
    byRuntime.set(runtime, map);
  }
  return map;
};

/**
 * Records the thread's persona when this open carries one. An open without instructions (a
 * checkpoint rollback, a non-bot thread) keeps what the thread had, never another's.
 */
export const rememberThreadInstructions = (
  runtime: Runtime,
  input: { readonly threadId: ThreadId; readonly systemInstructions?: string | undefined },
): void => {
  if (input.systemInstructions !== undefined) {
    instructionsOf(runtime).set(input.threadId, input.systemInstructions);
  }
};

/**
 * `runtime` with each turn carrying its own thread's persona, as remembered for `key` (the raw
 * runtime the session keeps; `runtime` may be a decorated copy of it).
 */
export const withThreadInstructions = (runtime: Runtime, key: Runtime = runtime): Runtime => {
  const withInstructions = (input: TurnInput): TurnInput => {
    if (input.systemInstructions !== undefined) return input;
    const systemInstructions = byRuntime.get(key)?.get(input.threadId);
    return systemInstructions === undefined ? input : { ...input, systemInstructions };
  };
  const compactThread = runtime.compactThread;
  return {
    ...runtime,
    startTurn: (input) => runtime.startTurn(withInstructions(input)),
    ...(compactThread === undefined
      ? {}
      : { compactThread: (input: TurnInput) => compactThread(withInstructions(input)) }),
  };
};

/** Session-open fields the adapter takes from a launch, with absent ones left out. */
export const launchFields = (input: {
  readonly systemInstructions?: string | undefined;
  readonly personal?: ProviderAdapter.ProviderAdapterPersonalSession | undefined;
}): {
  readonly systemInstructions?: string;
  readonly personal?: ProviderAdapter.ProviderAdapterPersonalSession;
} => ({
  ...(input.systemInstructions === undefined
    ? {}
    : { systemInstructions: input.systemInstructions }),
  ...(input.personal === undefined ? {} : { personal: input.personal }),
});
