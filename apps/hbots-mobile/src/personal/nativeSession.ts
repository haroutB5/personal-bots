import {
  applyServerProviderCheckStamps,
  applyServerProviderDeltas,
  EnvironmentId,
  expandCompactServerConfig,
  expandProviderModelCapabilities,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import type { ServerProvider } from "@t3tools/contracts";
import type { RpcSession, WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { make as makeManagedRuntime } from "effect/ManagedRuntime";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { RpcClientError } from "effect/rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { inflateSocketFrames } from "@t3tools/shared/socketFrameDeflate";
import {
  DEFAULT_SOCKET_ACK_WINDOW,
  joinSocketFrameParts,
  SOCKET_ACK_WINDOW_QUERY_PARAM,
  SOCKET_BYTE_WINDOWED_STREAMS,
  SOCKET_FRAME_PARTS_QUERY_PARAM,
} from "@t3tools/shared/socketFrameParts";
import { inflateSync, strFromU8 } from "fflate";

import { SESSION_REVOKED_CLOSE_CODE } from "../failure";
import { openSocketUrl } from "../pairing";
import { androidPerfOptimizationOn } from "../perfFlags";
import type { StoredSession } from "../session";
import { preconnectSocket } from "./networkReset";
import { monotonicNow, type InboundFrames } from "./socketWatchdog";

export interface NativeSession {
  readonly session: RpcSession;
  readonly closed: Effect.Effect<never, ConnectionTransientError | RpcClientError.RpcClientError>;
  /**
   * The socket's frames, for the watchdog to tell a busy socket from a dead one. Null when the
   * session did not ask for frame parts (android-socket-frame-parts off): a whole big frame
   * arrives as one, so the count says nothing until it is in.
   */
  readonly frames: InboundFrames | null;
  readonly dispose: () => Promise<void>;
}

const inflateFrameText = (deflated: Uint8Array) => strFromU8(inflateSync(deflated));

/**
 * The RPC ping's limit on a socket's silence while it asks for frame parts, as on the web
 * (PING_TIMEOUT in packages/client-runtime/src/rpc/protocol.ts). Without parts it keeps
 * Effect's default, the 5 s ping interval.
 */
const FRAME_PARTS_PING_TIMEOUT = "15 seconds";

/** The socket URL with frame parts asked for. Old servers ignore the parameter. */
export function withFrameParts(socketUrl: string): string {
  const url = new URL(socketUrl);
  url.searchParams.set(SOCKET_FRAME_PARTS_QUERY_PARAM, "1");
  return url.toString();
}

function resolveAckWindow(advertised: number | undefined): number {
  if (advertised === undefined) return 1;
  return Math.max(1, Math.min(Math.floor(advertised), DEFAULT_SOCKET_ACK_WINDOW));
}

function withAckWindow(socketUrl: string): string {
  const url = new URL(socketUrl);
  url.searchParams.set(SOCKET_ACK_WINDOW_QUERY_PARAM, String(DEFAULT_SOCKET_ACK_WINDOW));
  return url.toString();
}

/**
 * One authenticated WebSocket session. The socket URL is minted per attempt,
 * so a reconnect always carries a fresh wsTicket.
 */
export async function connectNativeSession(
  stored: StoredSession,
  appVersion: string,
  onProviders?: (providers: ReadonlyArray<ServerProvider>) => void,
  signal?: AbortSignal,
  /** Called on every inbound frame, before it is parsed (backgroundSuspend.ts). Must be cheap. */
  onFrame?: () => void,
): Promise<NativeSession> {
  // Warms the socket's connection while the ticket is fetched, and waits for it after.
  const warmed = preconnectSocket(stored.wsBaseUrl);
  // Read once, so the socket URL, the join and the watchdog agree for this socket's life.
  // On 3G a big frame takes many seconds whole, with nothing else getting through; in 48 KB
  // parts every part is a sign of life, and the RPC ping and the watchdog count it as one.
  const frameParts = androidPerfOptimizationOn("android-socket-frame-parts");
  const ticketedUrl = await openSocketUrl(stored, appVersion, signal);
  const socketUrl = withAckWindow(frameParts ? withFrameParts(ticketedUrl) : ticketedUrl);
  await warmed();
  const disconnected = await Effect.runPromise(Deferred.make<never, ConnectionTransientError>());
  let effectiveAckWindow = 1;
  const byteWindowedRequests = new Set<string>();
  const ackedChunksByRequest = new Map<string, number>();
  const hooks = RpcClient.ConnectionHooks.of({
    onConnect: Effect.void,
    onDisconnect: Effect.suspend(() => {
      byteWindowedRequests.clear();
      ackedChunksByRequest.clear();
      return Deferred.fail(
        disconnected,
        new ConnectionTransientError({
          reason: "transport",
          detail: `${stored.label} disconnected.`,
        }),
      );
    }).pipe(Effect.asVoid),
  });
  const scope = await Effect.runPromise(Scope.make());
  const observed: { close: { readonly code: number; readonly reason: string } | null } = {
    close: null,
  };
  // The protocol never reopens its socket, so every frame counted here came from this one.
  const inbound = { count: 0, lastAt: monotonicNow() };
  const observedConstructor = Layer.effect(
    Socket.WebSocketConstructor,
    Effect.gen(function* () {
      const make = yield* Socket.WebSocketConstructor;
      return (url, options) => {
        const socket = make(url, options);
        socket.addEventListener("message", () => {
          inbound.count += 1;
          inbound.lastAt = monotonicNow();
          onFrame?.();
        });
        socket.addEventListener("close", (event) => {
          observed.close = { code: event.code ?? 1006, reason: event.reason ?? "" };
        });
        return socket;
      };
    }),
  ).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal));
  // Inflates whatever the server deflated, so it reads frames the same with the flag on or off.
  // The server splits a frame before it deflates the parts (apps/server/src/socketFrames.ts),
  // so parts are joined after they are inflated.
  const socketLayer = Layer.effect(
    Socket.Socket,
    Effect.map(Effect.service(Socket.Socket), (socket) => {
      const inflated = inflateSocketFrames(socket, inflateFrameText);
      return frameParts ? joinSocketFrameParts(inflated) : inflated;
    }),
  ).pipe(
    Layer.provide(
      Socket.layerWebSocket(socketUrl, { openTimeout: "15 seconds" }).pipe(
        Layer.provide(observedConstructor),
      ),
    ),
  );
  const protocolLayer = Layer.effect(
    RpcClient.Protocol,
    RpcClient.makeProtocolSocket({
      retryTransientErrors: false,
      retryPolicy: Schedule.recurs(0),
      ...(frameParts ? { pingTimeout: FRAME_PARTS_PING_TIMEOUT } : {}),
    }).pipe(
      Effect.map((protocol) => ({
        ...protocol,
        run: (clientId, handle) =>
          protocol.run(clientId, (message) =>
            Effect.suspend(() => {
              if (message._tag === "Chunk") {
                const id = String(message.requestId);
                if (!byteWindowedRequests.has(id) && !ackedChunksByRequest.has(id)) {
                  ackedChunksByRequest.set(id, 0);
                }
              } else if (message._tag === "Exit") {
                const id = String(message.requestId);
                byteWindowedRequests.delete(id);
                ackedChunksByRequest.delete(id);
              } else if (message._tag === "Defect" || message._tag === "ClientProtocolError") {
                byteWindowedRequests.clear();
                ackedChunksByRequest.clear();
              }
              return handle(message);
            }),
          ),
        send: (clientId, request, transferables) =>
          Effect.suspend(() => {
            if (request._tag === "Request") {
              const id = String(request.id);
              if (SOCKET_BYTE_WINDOWED_STREAMS.has(request.tag)) {
                byteWindowedRequests.add(id);
              }
              return protocol.send(clientId, request, transferables).pipe(
                Effect.onError(() =>
                  Effect.sync(() => {
                    byteWindowedRequests.delete(id);
                    ackedChunksByRequest.delete(id);
                  }),
                ),
              );
            }
            if (request._tag === "Interrupt") {
              const id = String(request.requestId);
              byteWindowedRequests.delete(id);
              ackedChunksByRequest.delete(id);
            }
            if (Deferred.isDoneUnsafe(disconnected)) {
              return Effect.void;
            }
            if (request._tag === "Ack") {
              const id = String(request.requestId);
              if (byteWindowedRequests.has(id)) {
                return protocol.send(clientId, request, transferables);
              }
              if (effectiveAckWindow <= 1) {
                if (ackedChunksByRequest.has(id)) {
                  ackedChunksByRequest.set(id, 0);
                }
                return protocol.send(clientId, request, transferables);
              }
              const ackedChunks = ackedChunksByRequest.get(id);
              if (ackedChunks === undefined) {
                return Effect.void;
              }
              const nextAckedChunks = ackedChunks + 1;
              if (nextAckedChunks < effectiveAckWindow) {
                ackedChunksByRequest.set(id, nextAckedChunks);
                return Effect.void;
              }
              ackedChunksByRequest.set(id, 0);
            }
            return protocol.send(clientId, request, transferables);
          }),
      })),
    ),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        socketLayer,
        RpcSerialization.layerJson,
        Layer.succeed(RpcClient.ConnectionHooks, hooks),
      ),
    ),
    Layer.provideMerge(Layer.succeed(Scope.Scope, scope)),
  );
  const runtime = makeManagedRuntime(protocolLayer);
  let client: WsRpcProtocolClient;
  try {
    client = await new Promise<WsRpcProtocolClient>((resolve, reject) => {
      const abort = () => reject(new Error("The connection attempt was aborted."));
      if (signal?.aborted === true) {
        abort();
        return;
      }
      signal?.addEventListener("abort", abort);
      runtime.runPromise(RpcClient.make(WsRpcGroup)).then(
        (next) => {
          signal?.removeEventListener("abort", abort);
          resolve(next);
        },
        (cause: unknown) => {
          signal?.removeEventListener("abort", abort);
          reject(cause);
        },
      );
    });
  } catch (cause) {
    await runtime.dispose().catch(() => undefined);
    await Effect.runPromise(Scope.close(scope, Exit.void)).catch(() => undefined);
    throw cause;
  }

  let heldProviders: ReadonlyArray<ServerProvider> = [];
  const configFiber =
    onProviders === undefined
      ? null
      : runtime.runFork(
          client[WS_METHODS.subscribeServerConfig]({
            usageLimitsCommand: true,
            usageLimitSources: true,
            workspaceSnapshotsOnDemand: true,
            providerStatusDeltas: true,
            modelCapabilityProfiles: true,
            discoveryDeltas: true,
            checkStampDeltas: true,
          }).pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                switch (event.type) {
                  case "snapshot":
                    effectiveAckWindow = resolveAckWindow(
                      event.config.environment.capabilities.wsAckWindow,
                    );
                    heldProviders = event.config.providers;
                    onProviders(heldProviders);
                    break;
                  case "compactSnapshot": {
                    const expanded = expandCompactServerConfig(event.config);
                    effectiveAckWindow = resolveAckWindow(
                      expanded.environment.capabilities.wsAckWindow,
                    );
                    heldProviders = expanded.providers;
                    onProviders(heldProviders);
                    break;
                  }
                  case "providerStatuses":
                    heldProviders = expandProviderModelCapabilities(
                      event.payload.providers,
                      event.payload.modelCapabilityProfiles,
                    );
                    onProviders(heldProviders);
                    break;
                  case "providerStatusDeltas":
                    heldProviders = applyServerProviderDeltas(
                      heldProviders,
                      expandProviderModelCapabilities(
                        event.payload.providers,
                        event.payload.modelCapabilityProfiles,
                      ),
                    );
                    onProviders(heldProviders);
                    break;
                  case "checkStampsUpdated":
                    if (
                      event.payload.providers !== undefined &&
                      event.payload.providers.length > 0
                    ) {
                      const next = applyServerProviderCheckStamps(
                        heldProviders,
                        event.payload.providers,
                      );
                      if (next !== heldProviders) {
                        heldProviders = next;
                        onProviders(heldProviders);
                      }
                    }
                    break;
                }
              }),
            ),
            Effect.catchEager(() => Effect.void),
          ),
        );

  const session: RpcSession = {
    client,
    initialConfig: client[WS_METHODS.serverGetConfig]({}).pipe(
      Effect.mapError(
        (cause) =>
          new ConnectionTransientError({ reason: "remote-unavailable", detail: String(cause) }),
      ),
    ),
    subscribeServerConfig: (input) => client[WS_METHODS.subscribeServerConfig](input ?? {}),
    ready: Effect.void,
    probe: client[WS_METHODS.serverProbe]({}).pipe(
      Effect.mapError(
        (cause) =>
          new ConnectionTransientError({ reason: "remote-unavailable", detail: String(cause) }),
      ),
      Effect.asVoid,
    ),
    inboundFrames: Effect.sync(() => inbound.count),
    // The phone judges a silent socket with its own watchdog (socketWatchdog.ts), which
    // knows about backgrounding. Reporting no outstanding request, and never waking the
    // supervisor for one, keeps the supervisor's unanswered-request check from acting here.
    awaitingReply: Effect.succeed(false),
    awaitRequest: Effect.never,
    closed: Deferred.await(disconnected),
  };

  return {
    session,
    closed: Deferred.await(disconnected).pipe(
      Effect.mapError((transient): ConnectionTransientError | RpcClientError.RpcClientError =>
        observed.close?.code === SESSION_REVOKED_CLOSE_CODE
          ? new RpcClientError.RpcClientError({
              reason: new Socket.SocketCloseError({
                code: observed.close.code,
                closeReason: observed.close.reason,
              }),
            })
          : transient,
      ),
    ),
    frames: frameParts ? { count: () => inbound.count, lastAt: () => inbound.lastAt } : null,
    dispose: async () => {
      if (configFiber !== null) await Effect.runPromise(Fiber.interrupt(configFiber));
      await runtime.dispose();
      await Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
}

export function environmentIdOf(stored: StoredSession): EnvironmentId {
  return EnvironmentId.make(stored.environmentId);
}
