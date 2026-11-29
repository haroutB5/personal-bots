import { requireOptionalNativeModule } from "expo";

import type { RangeAnswer } from "../chat/videoDrafts";
import { androidPerfOptimizationOn, followPerfOff } from "../perfFlags";

interface NetworkResetModule {
  readonly reset: () => Promise<boolean>;
  readonly evictPool?: () => Promise<boolean>;
  readonly uploadFile?: (
    url: string,
    uri: string,
    mimeType: string,
    endpointHeader: string,
  ) => Promise<{ readonly status: number; readonly endpoint: boolean }>;
  readonly uploadRange?: (
    url: string,
    uri: string,
    mimeType: string,
    endpointHeader: string,
    offset: number,
    length: number,
    uploadId: string,
  ) => Promise<RangeAnswer>;
  readonly cancelUpload?: (uploadId: string) => boolean;
  readonly preconnectSocket?: (url: string) => Promise<boolean>;
  readonly setSocketPingSeconds?: (seconds: number) => number;
  readonly setColdConnectionGate?: (on: boolean) => boolean;
  readonly addListener?: (
    event: "onUploadProgress",
    listener: (event: { readonly uploadId: string; readonly sent: number }) => void,
  ) => { remove: () => void };
  readonly isOnline: () => boolean;
  readonly canReachNetwork: () => Promise<boolean>;
}

const native = requireOptionalNativeModule<NetworkResetModule>("HbotsNetwork");

/** OkHttp's WebSocket ping (SocketPing.kt), and the 15 s it had before, for the kill switch. */
export const SOCKET_PING_SECONDS = 30;
const SOCKET_PING_SECONDS_BEFORE = 15;

// The native side starts at 30 s; the server's switch can put it back for the sockets opened next.
followPerfOff(() => {
  const seconds = androidPerfOptimizationOn("android-socket-ping-30s")
    ? SOCKET_PING_SECONDS
    : SOCKET_PING_SECONDS_BEFORE;
  try {
    native?.setSocketPingSeconds?.(seconds);
  } catch {
    // An APK without the setter keeps the interval it was built with.
  }
});

// The native gate (ColdConnectionGate.kt) starts on; the server's switch turns it off at once.
followPerfOff(() => {
  try {
    native?.setColdConnectionGate?.(androidPerfOptimizationOn("android-cold-connection-gate"));
  } catch {
    // An APK without the setter has no gate to turn off.
  }
});

/** Long enough for a healthy round trip, short enough for the recovery budget. */
const PROBE_TIMEOUT_MS = 3_000;

/** Long enough for an OkHttp eviction, short enough that a stuck reset cannot hold recovery. */
const RESET_TIMEOUT_MS = 2_000;

/**
 * Drops the shared OkHttp pool. The wait is bounded: a reset that never
 * returns must not keep the app offline.
 */
function settleWithin(work: Promise<unknown>): Promise<unknown> {
  return Promise.race([
    work,
    new Promise<void>((resolve) => {
      setTimeout(resolve, RESET_TIMEOUT_MS);
    }),
  ]);
}

/**
 * How long the socket waits, once its ticket is in hand, for the warm connection. Past it the
 * socket opens its own, as it did before; on a link where even that is too slow the handshakes
 * it saves would have taken longer anyway.
 */
const PRECONNECT_WAIT_MS = 3_000;

const doneWaiting = async () => {};

/**
 * Starts a warm HTTP/1.1 connection to the socket's host (the WebSocket cannot share fetch's
 * HTTP/2 one) so its handshakes overlap the ticket request; returns the wait for it. The wait
 * never rejects and is bounded: a failed or stalled preconnect means the socket dials its own.
 */
export function preconnectSocket(wsBaseUrl: string): () => Promise<void> {
  const preconnect = native?.preconnectSocket;
  if (preconnect === undefined || !androidPerfOptimizationOn("android-socket-preconnect")) {
    return doneWaiting;
  }
  let warming: Promise<unknown>;
  try {
    // The descriptor: tiny, public, and on the socket's own host and port.
    const url = new URL("/.well-known/t3/environment", wsBaseUrl.replace(/^ws(s?):/i, "http$1:"));
    warming = preconnect(url.toString()).catch(() => false);
  } catch {
    return doneWaiting;
  }
  return async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        warming,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, PRECONNECT_WAIT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}

export async function resetNetworkClient(): Promise<void> {
  if (native === null) return;
  try {
    await settleWithin(native.reset());
  } catch {
    // A missing or failed reset only means the next attempt keeps the old pool.
  }
}

/**
 * Drops pooled sockets without cancelling calls in flight. The chat socket
 * shares the client, so the upload path must not use the reset above.
 */
export async function evictConnectionPool(): Promise<void> {
  if (native === null) return;
  const evict = native.evictPool;
  if (evict === undefined) {
    await resetNetworkClient();
    return;
  }
  try {
    await settleWithin(evict());
  } catch {
    // A pool that still holds the old sockets only costs the upload one timeout.
  }
}

/**
 * Uploads one file over the shared OkHttp client. `endpointHeader` is the
 * marker the upload route answers with, so the caller can tell the endpoint
 * refusing the bytes from a gateway that never reached it.
 */
export async function uploadFileNative(
  url: string,
  uri: string,
  mimeType: string,
  endpointHeader: string,
): Promise<{ readonly status: number; readonly endpoint: boolean }> {
  const upload = native?.uploadFile;
  if (upload === undefined) throw new Error("This build has no native upload.");
  return upload(url, uri, mimeType, endpointHeader);
}

/**
 * A plain fetch from JS, to an origin the app does not otherwise use. It proves
 * the process can open a new connection whatever state its existing sockets are
 * in, which is exactly what the native checks fail to answer when they throw.
 */
async function jsProbe(): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch("https://www.cloudflare.com/cdn-cgi/trace", {
      signal: controller.signal,
      cache: "no-store",
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The phone itself has working internet, whatever this app's sockets do. Each
 * check is tried in turn because every one of them can fail for its own reason:
 * the capability read needs a permission the manifest may not carry, and the
 * native probe is one more thing that can reject across the module bridge.
 */
export async function phoneHasInternet(): Promise<boolean> {
  if (native !== null) {
    try {
      if (native.isOnline()) return true;
    } catch {
      // Fall through: the capability read is the check most likely to reject.
    }
    try {
      if (await native.canReachNetwork()) return true;
    } catch {
      // Fall through to the JavaScript probe.
    }
  }
  return jsProbe();
}

/** True when this build can upload a file in pieces with progress and cancel. */
export function rangedUploadAvailable(): boolean {
  return native?.uploadRange !== undefined;
}

/**
 * Uploads `length` bytes of the file from `offset`, reporting the absolute
 * byte count sent so far. `cancelRangeUpload(uploadId)` stops it; the answer
 * then says `cancelled`.
 */
export async function uploadRangeNative(input: {
  readonly url: string;
  readonly uri: string;
  readonly mimeType: string;
  readonly endpointHeader: string;
  readonly offset: number;
  readonly length: number;
  readonly uploadId: string;
  readonly onProgress?: (sent: number) => void;
}): Promise<RangeAnswer> {
  const upload = native?.uploadRange;
  if (upload === undefined) throw new Error("This build has no ranged upload.");
  const subscription =
    input.onProgress === undefined
      ? null
      : (native?.addListener?.("onUploadProgress", (event) => {
          if (event.uploadId === input.uploadId) input.onProgress?.(event.sent);
        }) ?? null);
  try {
    return await upload(
      input.url,
      input.uri,
      input.mimeType,
      input.endpointHeader,
      input.offset,
      input.length,
      input.uploadId,
    );
  } finally {
    subscription?.remove();
  }
}

export function cancelRangeUpload(uploadId: string): void {
  try {
    native?.cancelUpload?.(uploadId);
  } catch {
    // Nothing in flight under that id.
  }
}
