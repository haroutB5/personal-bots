// hbots: personal tests for DeviceHubProxy.test.ts, moved out of upstream's file (phase 3 step 2).
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  LOCAL_DEVICE_HOST_ID,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse, HttpRouter } from "effect/http";
import * as EnvironmentAuth from "../../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../../auth/SessionStore.ts";
import type * as DeviceHost from "../../../device/DeviceHost.ts";
import * as DeviceService from "../../../device/DeviceService.ts";
import * as DeviceHubProxy from "../../../device/DeviceHubProxy.ts";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

const fixture = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  fail = false,
  authError?: EnvironmentAuth.ServerAuthCredentialError | EnvironmentAuth.ServerAuthInternalError,
  upstream?: DeviceHost.DeviceHostReady["upstream"],
  upstreamResponse: () => Response = () =>
    new Response("frame", {
      headers: {
        "set-cookie": "upstream=1",
        "clear-site-data": '"*"',
        "content-type": "text/html",
        "content-security-policy": "script-src *",
      },
    }),
  invalidated?: Promise<void>,
) => {
  let finalized = 0;
  let revokeWatches = 0;
  const requests: string[] = [];
  const screenshots: Array<Parameters<DeviceService.DeviceService["Service"]["screenshot"]>[0]> =
    [];
  const headers: Array<Readonly<Record<string, string>>> = [];
  const unexpectedOperation = Effect.die("Unexpected device operation");
  const client = HttpClient.make((request, _url, signal) =>
    Effect.gen(function* () {
      requests.push(request.url);
      headers.push(request.headers);
      signal.addEventListener("abort", () => {
        finalized++;
      });
      if (fail) return yield* Effect.die(new Error("upstream failed"));
      return HttpClientResponse.fromWeb(request, upstreamResponse());
    }),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    DeviceHubProxy.layer.pipe(
      Layer.provideMerge(
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: () =>
            authError
              ? Effect.fail(authError)
              : Effect.succeed({
                  sessionId: AuthSessionId.make("test"),
                  subject: "test",
                  method: "bearer-access-token",
                  scopes,
                }),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(SessionStore.SessionStore, {
          cookieName: "test",
          legacyCookieName: undefined,
          awaitInvalidation: () =>
            Effect.sync(() => void revokeWatches++).pipe(
              Effect.andThen(invalidated ? Effect.promise(() => invalidated) : Effect.never),
            ),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(DeviceService.DeviceService)({
          currentReadiness: (hostId) =>
            Effect.succeed({
              hostId: hostId ?? LOCAL_DEVICE_HOST_ID,
              nodePath: "node",
              hub: { origin: "http://hub.test", token: "hub-token" },
              devices: {
                list: unexpectedOperation,
                boot: () => unexpectedOperation,
                attach: () => unexpectedOperation,
                shutdown: () => unexpectedOperation,
                screenshot: () => unexpectedOperation,
              },
              run: () => unexpectedOperation,
              helpers: { serveSimAxSettings: null, serveSimCli: null },
              ...(upstream ? { upstream } : {}),
            }),
          screenshot: (input) =>
            Effect.sync(() => {
              screenshots.push(input);
              return {
                device: {
                  hostId: input.hostId ?? LOCAL_DEVICE_HOST_ID,
                  id: input.deviceId,
                  platform: "ios",
                  name: "Phone",
                  version: "27.0",
                  booted: true,
                  physical: false,
                },
                png: new Uint8Array([137, 80, 78, 71]),
              };
            }),
        }),
      ),
      Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, client)),
    ),
    { disableLogger: true },
  );
  disposers.push(dispose);
  return {
    handler,
    requests,
    screenshots,
    headers,
    finalized: () => finalized,
    revokeWatches: () => revokeWatches,
  };
};

it("rejects unsupported Duo routes", async () => {
  const { handler, requests } = fixture([AuthOrchestrationReadScope]);
  const response = await handler(
    new Request("http://t3.test/api/device-hub/vendor/serve-sim/helper/duo/panel/1/webrtc/offer"),
  );
  expect(response.status).toBe(404);
  expect(requests).toEqual([]);
});

describe("DeviceHubProxy.watchedDevice (1.67.81 auto-close)", () => {
  it("names the device a Device panel stream shows", () => {
    const none = new URLSearchParams();
    expect(DeviceHubProxy.watchedDevice("/vendor/serve-sim/helper/ABC-123/stream.avcc", none)).toBe(
      "ABC-123",
    );
    expect(
      DeviceHubProxy.watchedDevice(
        "/vendor/serve-sim/helper/emulator%2D5554/panel/1/stream.avcc",
        none,
      ),
    ).toBe("emulator-5554");
    expect(
      DeviceHubProxy.watchedDevice(
        "/vendor/serve-emu/ws",
        new URLSearchParams("device=emulator-5554"),
      ),
    ).toBe("emulator-5554");
    expect(
      DeviceHubProxy.watchedDevice(
        "/vendor/serve-sim/helper/ws",
        new URLSearchParams("device=SIM-1"),
      ),
    ).toBe("SIM-1");
    // A stream that names no device watches the host.
    expect(DeviceHubProxy.watchedDevice("/vendor/serve-emu/ws", none)).toBeNull();
  });
});
