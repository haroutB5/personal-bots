/**
 * A GET that gives up after `stallMs` with nothing new arriving, or `maxMs` in all, so a big
 * body still arriving on a slow link is never cut off. It is the XMLHttpRequest fetch runs on
 * (RN fetch shows no progress): same native request, blob body, same decode.
 */
export interface StallResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly json: () => Promise<unknown>;
}

export type StallOutcome =
  | {
      readonly _tag: "response";
      readonly response: StallResponse;
      /** `progress` events the body fired, for the [perf] line (RN fires them for blob bodies). */
      readonly progressEvents: number;
    }
  /** Nothing arrived for `stallMs`, or the whole request passed `maxMs`. */
  | { readonly _tag: "stalled" }
  /** The request failed or was refused before an answer (offline, reset, bad URL). */
  | { readonly _tag: "failed" }
  /** `signal` aborted it: the chat that wanted it was left. */
  | { readonly _tag: "aborted" };

export interface StallRequestOptions {
  readonly headers: Readonly<Record<string, string>>;
  readonly stallMs: number;
  readonly maxMs: number;
  /** Aborting it cancels the request at once (the native request too). */
  readonly signal?: AbortSignal;
}

export function getWithStallTimeout(
  url: string,
  options: StallRequestOptions,
): Promise<StallOutcome> {
  return new Promise<StallOutcome>((resolve) => {
    let settled = false;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let ceilingTimer: ReturnType<typeof setTimeout> | undefined;
    let xhr: XMLHttpRequest | undefined;
    let progressEvents = 0;
    const { signal } = options;
    const settle = (outcome: StallOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(stallTimer);
      clearTimeout(ceilingTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const cancel = (outcome: StallOutcome) => {
      settle(outcome);
      try {
        xhr?.abort();
      } catch {
        // The answer is already given; a request that cannot be aborted is left to end.
      }
    };
    const stall = () => cancel({ _tag: "stalled" });
    function onAbort() {
      cancel({ _tag: "aborted" });
    }
    if (signal?.aborted === true) {
      settle({ _tag: "aborted" });
      return;
    }
    signal?.addEventListener("abort", onAbort);
    /** Something arrived: the silence starts again. */
    const arrived = () => {
      if (settled) return;
      clearTimeout(stallTimer);
      stallTimer = setTimeout(stall, options.stallMs);
    };
    try {
      const request = new XMLHttpRequest();
      xhr = request;
      request.open("GET", url);
      request.responseType = "blob";
      for (const [name, value] of Object.entries(options.headers)) {
        request.setRequestHeader(name, value);
      }
      request.onreadystatechange = arrived;
      request.onprogress = () => {
        progressEvents += 1;
        arrived();
      };
      request.onload = () => {
        const status = request.status;
        const body: unknown = request.response;
        settle({
          _tag: "response",
          response: {
            status,
            ok: status >= 200 && status < 300,
            json: () => new Response(body as Blob).json() as Promise<unknown>,
          },
          progressEvents,
        });
      };
      request.onerror = () => settle({ _tag: "failed" });
      request.ontimeout = () => settle({ _tag: "failed" });
      request.onabort = () => settle({ _tag: "failed" });
      ceilingTimer = setTimeout(stall, options.maxMs);
      arrived();
      request.send();
    } catch {
      settle({ _tag: "failed" });
    }
  });
}
