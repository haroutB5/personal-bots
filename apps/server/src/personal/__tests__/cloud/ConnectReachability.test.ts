// hbots: personal tests for ConnectReachability.test.ts, moved out of upstream's file (phase 3 step 2).
import * as NodeNet from "node:net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution, type SpawnExecutableResolver } from "@t3tools/shared/shell";
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";

import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ConnectReachability from "../../../cloud/ConnectReachability.ts";
import * as ManagedEndpointRuntime from "../../../cloud/ManagedEndpointRuntime.ts";

vi.mock("node:net", { spy: true });

const connected = {
  pid: 1,
  readyConnections: 4,
  hostname: "env.example.test",
  origin: null,
  protocol: "quic",
  connectedOrConfiguredAt: Effect.succeed(0),
};

interface ServedResponse {
  readonly status: number;
  readonly body: string | ReadableStream<Uint8Array> | { readonly cloudflareError: number };
}

// What Cloudflare serves for its 530 page: HTML unless the client accepts JSON.
const cloudflareErrorPage = (request: HttpClientRequest.HttpClientRequest, code: number) =>
  request.headers.accept === "application/json"
    ? JSON.stringify({ status: 530, error_code: code, error_name: "tunnel_error" })
    : `<!doctype html><h1><span>Error</span> <span>${code}</span></h1>`;

type Served = Effect.Effect<ServedResponse, HttpClientError.HttpClientError>;

const reachabilityLayer = (
  respond: Served | ((request: HttpClientRequest.HttpClientRequest) => Served),
  restartConnector: (pid: number, stillDead: Effect.Effect<boolean>) => Effect.Effect<boolean>,
  options: {
    readonly connector?: ManagedEndpointRuntime.ConnectorFacts;
    readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly resolveExecutable?: SpawnExecutableResolver;
    readonly httpClient?: Layer.Layer<HttpClient.HttpClient>;
  } = {},
) =>
  ConnectReachability.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ManagedEndpointRuntime.CloudManagedEndpointRuntime)({
          inspectConnector: Effect.succeed(options.connector ?? connected),
          readinessChanged: Stream.never,
          restartConnector,
        }),
        Layer.mock(ServerSecretStore.ServerSecretStore)({
          get: () => Effect.succeedSome(new Uint8Array()),
          set: () => Effect.void,
        }),
        options.httpClient ??
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              (Effect.isEffect(respond) ? respond : respond(request)).pipe(
                Effect.map(({ status, body }) =>
                  HttpClientResponse.fromWeb(
                    request,
                    new Response(
                      typeof body === "object" && "cloudflareError" in body
                        ? cloudflareErrorPage(request, body.cloudflareError)
                        : body,
                      { status },
                    ),
                  ),
                ),
              ),
            ),
          ),
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          options.spawner ?? ChildProcessSpawner.make(() => Effect.die("no tailscale")),
        ),
        Layer.succeed(SpawnExecutableResolution, options.resolveExecutable ?? (() => undefined)),
        Layer.succeed(HostProcess.Platform, "linux"),
      ),
    ),
  );

const mockEdgeConnect = () =>
  vi.spyOn(NodeNet, "connect").mockImplementation(() => {
    const socket = new NodeNet.Socket();
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });

const captureLogs = () => {
  const logs: Array<{ readonly level: string; readonly message: string }> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    logs.push({ level: logLevel, message: String(message) });
  });
  return { logs, layer: Logger.layer([logger], { mergeWithExisting: false }) };
};

describe("ConnectReachability no_connector log level", () => {
  const noConnector = { status: 530, body: { cloudflareError: 1033 } };

  it.effect("warns on a single no_connector right after a restart", () =>
    Effect.gen(function* () {
      using _connect = mockEdgeConnect();
      const { logs, layer: loggerLayer } = captureLogs();
      const layer = reachabilityLayer(Effect.succeed(noConnector), () => Effect.succeed(false));
      yield* Effect.gen(function* () {
        const reachability = yield* ConnectReachability.ConnectReachability;
        expect(yield* reachability.check).toMatchObject({ cause: "no_connector" });
        expect(logs.map(({ level }) => level)).toEqual(["Warn"]);
      }).pipe(Effect.provide(Layer.mergeAll(layer, loggerLayer)));
    }),
  );

  it.effect("errors once when no_connector persists into the confirming check", () =>
    Effect.gen(function* () {
      using _connect = mockEdgeConnect();
      const { logs, layer: loggerLayer } = captureLogs();
      const layer = reachabilityLayer(Effect.succeed(noConnector), () => Effect.succeed(false));
      yield* Effect.gen(function* () {
        const reachability = yield* ConnectReachability.ConnectReachability;
        // The first sighting schedules its own confirming check two minutes later.
        yield* reachability.check;
        yield* TestClock.adjust(Duration.minutes(2));
        yield* reachability.check;
        expect(logs.map(({ level }) => level)).toEqual(["Warn", "Error"]);
      }).pipe(Effect.provide(Layer.mergeAll(layer, loggerLayer)));
    }),
  );

  it.effect("warns again after a healthy check resets the state", () =>
    Effect.gen(function* () {
      using _connect = mockEdgeConnect();
      const { logs, layer: loggerLayer } = captureLogs();
      let status = noConnector.status;
      const layer = reachabilityLayer(
        Effect.sync(() => ({ status, body: { cloudflareError: 1033 } })),
        () => Effect.succeed(false),
      );
      yield* Effect.gen(function* () {
        const reachability = yield* ConnectReachability.ConnectReachability;
        yield* reachability.check;
        yield* reachability.check;
        status = 200;
        yield* reachability.check;
        status = noConnector.status;
        yield* reachability.check;
        expect(logs.map(({ level }) => level)).toEqual(["Warn", "Error", "Info", "Warn"]);
      }).pipe(Effect.provide(Layer.mergeAll(layer, loggerLayer)));
    }),
  );
});
