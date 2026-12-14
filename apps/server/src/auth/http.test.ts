// @effect-diagnostics-next-line nodeBuiltinImport:off -- DPoP test proofs need Node's key signing.
import * as NodeCrypto from "node:crypto";

import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthTokenExchangeGrantType,
  AuthEnvironmentBootstrapTokenType,
  AuthAccessTokenType,
  EnvironmentHttpApi,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { computeDpopAccessTokenHash, type DpopPublicJwk } from "@t3tools/shared/dpop";
import * as Etag from "effect/http/Etag";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import { makeDpopKey } from "./dpop.testkit.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as AuthHttp from "./http.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const DEV_TOKEN = "reusable-dev-auth-token-that-is-long-enough";
class AuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const layerConfig = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return {
      ...config,
      mode: "web",
      devUrl: new URL("http://127.0.0.1:5173"),
      devAuthToken: Redacted.make(DEV_TOKEN),
    } satisfies ServerConfig.ServerConfig["Service"];
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-http-test-" })));

const layerEnvironmentAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(layerConfig),
);
const layerRoutes = HttpApiBuilder.layer(AuthTestApi).pipe(
  Layer.provide(AuthHttp.layer),
  Layer.provide(AuthHttp.layerAuthenticatedAuth),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provideMerge(layerEnvironmentAuth),
  Layer.provide(layerConfig),
  Layer.provideMerge(
    HttpPlatform.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
      Layer.provideMerge(Etag.layerWeak),
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const postJson = (path: string, body: unknown, headers?: Readonly<Record<string, string>>) =>
  new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: encodeJson(body),
  });

const unusedSecretStore = () =>
  ServerSecretStore.ServerSecretStore.of({
    get: () => Effect.succeedNone,
    set: () => Effect.void,
    create: () => Effect.void,
    getOrCreateRandom: () => Effect.die("Not used by these routes."),
    remove: () => Effect.void,
  });

const postForm = (
  path: string,
  body: Record<string, string>,
  headers?: Readonly<Record<string, string>>,
) =>
  new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(body).toString(),
  });

const makeDpopProof = (input: {
  readonly method: string;
  readonly url: string;
  readonly iat: number;
  readonly accessToken?: string;
  readonly jti: string;
  readonly privateKey?: NodeCrypto.KeyObject;
  readonly publicJwk?: DpopPublicJwk;
}) => {
  const keyPair =
    input.privateKey && input.publicJwk
      ? { privateKey: input.privateKey, publicJwk: input.publicJwk }
      : (() => {
          const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", {
            namedCurve: "P-256",
          });
          return {
            privateKey,
            publicJwk: publicKey.export({ format: "jwk" }) as DpopPublicJwk,
          };
        })();
  const header = Buffer.from(
    JSON.stringify({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: keyPair.publicJwk,
    }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      htm: input.method,
      htu: input.url,
      jti: input.jti,
      iat: input.iat,
      ...(input.accessToken ? { ath: computeDpopAccessTokenHash(input.accessToken) } : {}),
    }),
  ).toString("base64url");
  const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${payload}`), {
    key: keyPair.privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return {
    proof: `${header}.${payload}.${signature}`,
    privateKey: keyPair.privateKey,
    publicJwk: keyPair.publicJwk,
  };
};

it.effect("sets the selected browser session cookies through the HTTP route", () =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const unusedSecretStore = ServerSecretStore.ServerSecretStore.of({
      get: () => Effect.succeedNone,
      set: () => Effect.void,
      create: () => Effect.void,
      getOrCreateRandom: () => Effect.die("Not used by these routes."),
      remove: () => Effect.void,
    });
    const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
      Context.add(ServerSecretStore.ServerSecretStore, unusedSecretStore),
    );
    return yield* Effect.acquireUseRelease(
      Effect.sync(
        () =>
          [
            HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
            HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
          ] as const,
      ),
      ([environmentA, environmentB]) =>
        Effect.promise(async () => {
          const devResponse = await environmentA.handler(
            postJson("/api/auth/browser-session", { credential: DEV_TOKEN }),
            requestContext,
          );
          expect(devResponse.status).toBe(200);
          const retiredScopeResponse = await environmentA.handler(
            new Request("http://127.0.0.1/oauth/token", {
              method: "POST",
              body: new URLSearchParams({
                grant_type: AuthTokenExchangeGrantType,
                subject_token: DEV_TOKEN,
                subject_token_type: AuthEnvironmentBootstrapTokenType,
                requested_token_type: AuthAccessTokenType,
                scope: "review:write",
              }),
            }),
            requestContext,
          );
          expect(retiredScopeResponse.status).toBe(400);
          expect(await retiredScopeResponse.json()).toMatchObject({ reason: "invalid_scope" });

          const devCookies = devResponse.headers.getSetCookie();
          const devCookie = devCookies.find((cookie) => cookie.startsWith("t3_dev_session_"));
          expect(devCookie).toContain("HttpOnly");
          expect(devCookie).toContain(`=${DEV_TOKEN};`);
          expect(devCookies).toContainEqual(
            expect.stringMatching(/^t3_session_[^=]*=;.*Max-Age=0/),
          );
          expect(devCookies.filter((cookie) => /;\s*Secure/i.test(cookie))).toEqual([]);
          const httpsResponse = await environmentA.handler(
            postJson(
              "/api/auth/browser-session",
              { credential: DEV_TOKEN },
              { "x-forwarded-proto": "https" },
            ),
            requestContext,
          );
          const httpsCookies = httpsResponse.headers.getSetCookie();
          expect(httpsCookies).toHaveLength(2);
          for (const cookie of httpsCookies) expect(cookie).toMatch(/;\s*Secure/i);
          const devCookieHeader = devCookie?.split(";", 1)[0] ?? "";
          const environmentBSession = await environmentB.handler(
            new Request("http://127.0.0.1/api/auth/session", {
              headers: { cookie: devCookieHeader },
            }),
            requestContext,
          );
          expect(environmentBSession.status).toBe(200);
          expect(await environmentBSession.json()).toMatchObject({ authenticated: true });

          const pairingResponse = await environmentA.handler(
            postJson(
              "/api/auth/pairing-token",
              { scopes: ["orchestration:read"] },
              { cookie: devCookieHeader },
            ),
            requestContext,
          );
          expect(pairingResponse.status).toBe(200);
          // Only a session with a proof key can bind a code to it.
          const unboundKeyResponse = await environmentA.handler(
            postJson(
              "/api/auth/pairing-token",
              { bindToSessionKey: true },
              { cookie: devCookieHeader },
            ),
            requestContext,
          );
          expect(unboundKeyResponse.status).toBe(400);
          expect(await unboundKeyResponse.json()).toMatchObject({ reason: "session_key_required" });
          const pairing = (await pairingResponse.json()) as { credential: string };
          const restrictedResponse = await environmentA.handler(
            postJson("/api/auth/browser-session", { credential: pairing.credential }),
            requestContext,
          );
          expect(restrictedResponse.status).toBe(200);
          const restrictedCookies = restrictedResponse.headers.getSetCookie();
          expect(restrictedCookies).toHaveLength(1);
          expect(restrictedCookies[0]).toMatch(/^t3_session_/);
          expect(restrictedCookies[0]).not.toContain("t3_dev_session_");
        }),
      ([environmentA, environmentB]) =>
        Effect.promise(() => Promise.all([environmentA.dispose(), environmentB.dispose()])),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
);

// The web handler runs on its own runtime, so proofs need wall-clock time.
it.live("checks token-endpoint DPoP proofs without writing replay state", () =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const written: Array<string> = [];
    const recordingSecretStore = ServerSecretStore.ServerSecretStore.of({
      get: () => Effect.succeedNone,
      set: () => Effect.void,
      create: (name) => Effect.sync(() => void written.push(name)),
      getOrCreateRandom: () => Effect.die("Not used by these routes."),
      remove: () => Effect.void,
    });
    const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
      Context.add(ServerSecretStore.ServerSecretStore, recordingSecretStore),
    );
    const url = "http://127.0.0.1/oauth/token";
    const key = makeDpopKey();
    const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
    const tokenRequest = (subjectToken: string, proof: string) =>
      new Request(url, {
        method: "POST",
        headers: { host: "127.0.0.1", dpop: proof },
        body: new URLSearchParams({
          grant_type: AuthTokenExchangeGrantType,
          subject_token: subjectToken,
          subject_token_type: AuthEnvironmentBootstrapTokenType,
          requested_token_type: AuthAccessTokenType,
        }),
      });
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
      (environment) =>
        Effect.promise(async () => {
          const unknownToken = await environment.handler(
            tokenRequest("not-a-pairing-token", key.sign({ method: "POST", url, token: "", iat })),
            requestContext,
          );
          expect(unknownToken.status).toBe(401);
          expect(await unknownToken.json()).not.toHaveProperty("dpopFailureReason");

          const accepted = await environment.handler(
            tokenRequest(DEV_TOKEN, key.sign({ method: "POST", url, token: "", iat })),
            requestContext,
          );
          expect(accepted.status).toBe(200);
          expect(await accepted.json()).toMatchObject({ token_type: "DPoP" });

          const badProof = await environment.handler(
            tokenRequest(DEV_TOKEN, "not-a-proof"),
            requestContext,
          );
          expect(badProof.status).toBe(401);
          expect(badProof.headers.get("www-authenticate")).toBe("DPoP");
          expect(written).toEqual([]);
        }),
      (environment) => Effect.promise(() => environment.dispose()),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
);

it.effect("renews direct sessions over HTTP and refuses fixed, cookie or revoked ones", () =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const clock = yield* Clock.Clock;
    const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
      Context.add(Clock.Clock, clock),
      Context.add(ServerSecretStore.ServerSecretStore, unusedSecretStore()),
    );
    yield* TestClock.setTime(Date.UTC(2026, 0, 1));
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
      (environment) =>
        Effect.gen(function* () {
          const call = (request: Request) =>
            Effect.tryPromise(() => environment.handler(request, requestContext));
          const readJson = <T>(response: Response) =>
            Effect.tryPromise(() => response.json() as Promise<T>);
          const nowSeconds = () =>
            Clock.currentTimeMillis.pipe(Effect.map((millis) => Math.floor(millis / 1_000)));

          const owner = yield* call(
            postJson("/api/auth/browser-session", { credential: DEV_TOKEN }),
          );
          expect(owner.status).toBe(200);
          const ownerCookie =
            owner.headers
              .getSetCookie()
              .find((cookie) => cookie.startsWith("t3_dev_session_"))
              ?.split(";", 1)[0] ?? "";
          expect(ownerCookie).toMatch(/^t3_dev_session_/);

          const pairingCredential = (label: string) =>
            Effect.gen(function* () {
              const response = yield* call(
                postJson("/api/auth/pairing-token", { label }, { cookie: ownerCookie }),
              );
              expect(response.status).toBe(200);
              return (yield* readJson<{ credential: string }>(response)).credential;
            });

          const bearerToken = (label: string) =>
            Effect.gen(function* () {
              const credential = yield* pairingCredential(label);
              const response = yield* call(
                postForm("/oauth/token", {
                  grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
                  subject_token: credential,
                  subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
                  requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
                  client_label: label,
                }),
              );
              expect(response.status).toBe(200);
              return yield* readJson<{
                access_token: string;
                token_type: string;
                expires_in: number;
              }>(response);
            });

          const renew = (authorization: string, dpop?: string) =>
            call(
              new Request("http://127.0.0.1/api/auth/session/renew", {
                method: "POST",
                headers: { authorization, ...(dpop ? { dpop } : {}) },
              }),
            );

          const bearer = yield* bearerToken("phone-bearer");
          expect(bearer.token_type).toBe("Bearer");
          expect(bearer.expires_in).toBe(2_592_000);

          const dpopCredential = yield* pairingCredential("phone-dpop");
          const exchangeSeconds = yield* nowSeconds();
          const exchangeProof = makeDpopProof({
            method: "POST",
            url: "http://localhost/oauth/token",
            iat: exchangeSeconds,
            jti: "exchange-dpop",
          });
          const dpopResponse = yield* call(
            postForm(
              "/oauth/token",
              {
                grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
                subject_token: dpopCredential,
                subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
                requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
                client_label: "phone-dpop",
              },
              { dpop: exchangeProof.proof },
            ),
          );
          expect(dpopResponse.status).toBe(200);
          const dpop = yield* readJson<{
            access_token: string;
            token_type: string;
            expires_in: number;
          }>(dpopResponse);
          expect(dpop.token_type).toBe("DPoP");
          expect(dpop.expires_in).toBe(2_592_000);

          const fixedResponse = yield* call(
            postForm("/oauth/token", {
              grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
              subject_token: DEV_TOKEN,
              subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
              requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
              client_label: "bot-fixed",
            }),
          );
          expect(fixedResponse.status).toBe(200);
          const fixed = yield* readJson<{ access_token: string }>(fixedResponse);
          const fixedRenew = yield* renew(`Bearer ${fixed.access_token}`);
          expect(fixedRenew.status).toBe(403);
          expect(yield* readJson<{ reason: string }>(fixedRenew)).toMatchObject({
            code: "operation_forbidden",
            reason: "session_not_renewable",
          });

          const cookieRenew = yield* call(
            new Request("http://127.0.0.1/api/auth/session/renew", {
              method: "POST",
              headers: { cookie: ownerCookie },
            }),
          );
          expect(cookieRenew.status).toBe(403);
          expect(yield* readJson<{ reason: string }>(cookieRenew)).toMatchObject({
            reason: "session_not_renewable",
          });

          const bearerNotDue = yield* renew(`Bearer ${bearer.access_token}`);
          expect(bearerNotDue.status).toBe(200);
          const bearerNotDueBody = yield* readJson<{ access_token: string; expires_in: number }>(
            bearerNotDue,
          );
          expect(bearerNotDueBody.access_token).toBe(bearer.access_token);
          expect(bearerNotDueBody.expires_in).toBe(2_592_000);

          const dpopSeconds = yield* nowSeconds();
          const dpopNotDueProof = makeDpopProof({
            method: "POST",
            url: "http://localhost/api/auth/session/renew",
            iat: dpopSeconds,
            jti: "dpop-not-due",
            accessToken: dpop.access_token,
            privateKey: exchangeProof.privateKey,
            publicJwk: exchangeProof.publicJwk,
          });
          const dpopNotDue = yield* renew(`DPoP ${dpop.access_token}`, dpopNotDueProof.proof);
          expect(dpopNotDue.status).toBe(200);
          expect(yield* readJson<{ access_token: string }>(dpopNotDue)).toMatchObject({
            access_token: dpop.access_token,
          });

          yield* TestClock.adjust(Duration.hours(25));

          const bearerRenewed = yield* renew(`Bearer ${bearer.access_token}`);
          expect(bearerRenewed.status).toBe(200);
          const bearerRenewedBody = yield* readJson<{ access_token: string; expires_in: number }>(
            bearerRenewed,
          );
          expect(bearerRenewedBody.access_token).not.toBe(bearer.access_token);
          expect(bearerRenewedBody.expires_in).toBe(2_592_000);

          const renewedSeconds = yield* nowSeconds();
          const dpopRenewedProof = makeDpopProof({
            method: "POST",
            url: "http://localhost/api/auth/session/renew",
            iat: renewedSeconds,
            jti: "dpop-renewed",
            accessToken: dpop.access_token,
            privateKey: exchangeProof.privateKey,
            publicJwk: exchangeProof.publicJwk,
          });
          const dpopRenewed = yield* renew(`DPoP ${dpop.access_token}`, dpopRenewedProof.proof);
          expect(dpopRenewed.status).toBe(200);
          const dpopRenewedBody = yield* readJson<{ access_token: string }>(dpopRenewed);
          expect(dpopRenewedBody.access_token).not.toBe(dpop.access_token);

          const noProof = yield* renew(`DPoP ${dpopRenewedBody.access_token}`);
          expect(noProof.status).toBe(401);

          const wrongKeyProof = makeDpopProof({
            method: "POST",
            url: "http://localhost/api/auth/session/renew",
            iat: renewedSeconds,
            jti: "wrong-key",
            accessToken: dpopRenewedBody.access_token,
          });
          const wrongKey = yield* renew(
            `DPoP ${dpopRenewedBody.access_token}`,
            wrongKeyProof.proof,
          );
          expect(wrongKey.status).toBe(401);

          const revokedToken = yield* bearerToken("phone-revoked");
          const revokedRevoke = yield* call(
            new Request("http://127.0.0.1/api/auth/session/revoke", {
              method: "POST",
              headers: { authorization: `Bearer ${revokedToken.access_token}` },
            }),
          );
          expect(revokedRevoke.status).toBe(200);
          const revokedRenew = yield* renew(`Bearer ${revokedToken.access_token}`);
          expect(revokedRenew.status).toBe(401);
          expect(yield* readJson<{ code: string }>(revokedRenew)).toMatchObject({
            code: "auth_invalid",
          });

          const sessionState = yield* call(
            new Request("http://127.0.0.1/api/auth/session", {
              headers: { authorization: `Bearer ${bearerRenewedBody.access_token}` },
            }),
          );
          expect(sessionState.status).toBe(200);
          expect(yield* readJson<{ authenticated: boolean }>(sessionState)).toMatchObject({
            authenticated: true,
          });
        }),
      (environment) => Effect.promise(() => environment.dispose()),
    );
  }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer, TestClock.layer())),
  ),
);

it.effect("revokes only the calling session and every token renewed from it", () =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const clock = yield* Clock.Clock;
    const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
      Context.add(Clock.Clock, clock),
      Context.add(ServerSecretStore.ServerSecretStore, unusedSecretStore()),
    );
    yield* TestClock.setTime(Date.UTC(2026, 0, 1));
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
      (environment) =>
        Effect.gen(function* () {
          const call = (request: Request) =>
            Effect.tryPromise(() => environment.handler(request, requestContext));
          const readJson = <T>(response: Response) =>
            Effect.tryPromise(() => response.json() as Promise<T>);
          const nowSeconds = () =>
            Clock.currentTimeMillis.pipe(Effect.map((millis) => Math.floor(millis / 1_000)));

          const owner = yield* call(
            postJson("/api/auth/browser-session", { credential: DEV_TOKEN }),
          );
          const ownerCookie =
            owner.headers
              .getSetCookie()
              .find((cookie) => cookie.startsWith("t3_dev_session_"))
              ?.split(";", 1)[0] ?? "";
          expect(ownerCookie).toMatch(/^t3_dev_session_/);

          const exchange = (label: string, dpop?: string) =>
            Effect.gen(function* () {
              const pairing = yield* call(
                postJson("/api/auth/pairing-token", { label }, { cookie: ownerCookie }),
              );
              const { credential } = yield* readJson<{ credential: string }>(pairing);
              const response = yield* call(
                postForm(
                  "/oauth/token",
                  {
                    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
                    subject_token: credential,
                    subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
                    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
                    client_label: label,
                  },
                  dpop ? { dpop } : undefined,
                ),
              );
              expect(response.status).toBe(200);
              return (yield* readJson<{ access_token: string }>(response)).access_token;
            });

          const post = (path: string, authorization?: string, dpop?: string) =>
            call(
              new Request(`http://127.0.0.1${path}`, {
                method: "POST",
                headers: {
                  ...(authorization ? { authorization } : {}),
                  ...(dpop ? { dpop } : {}),
                },
              }),
            );
          const dpopPost = (
            path: string,
            accessToken: string,
            jti: string,
            key: { privateKey: NodeCrypto.KeyObject; publicJwk: DpopPublicJwk },
          ) =>
            Effect.gen(function* () {
              const proof = makeDpopProof({
                method: "POST",
                url: `http://localhost${path}`,
                iat: yield* nowSeconds(),
                jti,
                accessToken,
                ...key,
              }).proof;
              return yield* post(path, `DPoP ${accessToken}`, proof);
            });
          const expectAuthInvalid = (response: Response) =>
            Effect.gen(function* () {
              expect(response.status).toBe(401);
              expect(yield* readJson<{ code: string }>(response)).toMatchObject({
                code: "auth_invalid",
              });
            });

          const first = yield* exchange("phone-first");
          const second = yield* exchange("phone-second");
          const dpopKey = makeDpopProof({
            method: "POST",
            url: "http://localhost/oauth/token",
            iat: yield* nowSeconds(),
            jti: "exchange-dpop-revoke",
          });
          const dpopToken = yield* exchange("phone-dpop", dpopKey.proof);
          const expiring = yield* exchange("phone-expiring");

          const cookieRevoke = yield* call(
            new Request("http://127.0.0.1/api/auth/session/revoke", {
              method: "POST",
              headers: { cookie: ownerCookie },
            }),
          );
          expect(cookieRevoke.status).toBe(403);
          expect(yield* readJson<{ code: string; reason: string }>(cookieRevoke)).toMatchObject({
            code: "operation_forbidden",
            reason: "session_not_revocable",
          });

          yield* expectAuthInvalid(yield* post("/api/auth/session/revoke"));
          yield* expectAuthInvalid(
            yield* post("/api/auth/session/revoke", "Bearer not-a-real-token"),
          );

          yield* TestClock.adjust(Duration.hours(25));
          const renewedFirst = yield* post("/api/auth/session/renew", `Bearer ${first}`);
          expect(renewedFirst.status).toBe(200);
          const firstRenewedToken = (yield* readJson<{ access_token: string }>(renewedFirst))
            .access_token;
          expect(firstRenewedToken).not.toBe(first);
          const renewedDpop = yield* dpopPost(
            "/api/auth/session/renew",
            dpopToken,
            "dpop-renew-before-revoke",
            dpopKey,
          );
          expect(renewedDpop.status).toBe(200);
          const dpopRenewedToken = (yield* readJson<{ access_token: string }>(renewedDpop))
            .access_token;
          expect(dpopRenewedToken).not.toBe(dpopToken);

          const revokeFirst = yield* post(
            "/api/auth/session/revoke",
            `Bearer ${firstRenewedToken}`,
          );
          expect(revokeFirst.status).toBe(200);
          expect(yield* readJson<{ revoked: boolean }>(revokeFirst)).toEqual({ revoked: true });

          yield* expectAuthInvalid(yield* post("/api/auth/session/renew", `Bearer ${first}`));
          yield* expectAuthInvalid(
            yield* post("/api/auth/session/renew", `Bearer ${firstRenewedToken}`),
          );
          yield* expectAuthInvalid(
            yield* post("/api/auth/websocket-ticket", `Bearer ${firstRenewedToken}`),
          );
          yield* expectAuthInvalid(
            yield* post("/api/auth/session/revoke", `Bearer ${firstRenewedToken}`),
          );

          const secondStillWorks = yield* post("/api/auth/session/renew", `Bearer ${second}`);
          expect(secondStillWorks.status).toBe(200);

          const revokeDpop = yield* dpopPost(
            "/api/auth/session/revoke",
            dpopRenewedToken,
            "dpop-revoke",
            dpopKey,
          );
          expect(revokeDpop.status).toBe(200);
          expect(yield* readJson<{ revoked: boolean }>(revokeDpop)).toEqual({ revoked: true });
          yield* expectAuthInvalid(
            yield* dpopPost("/api/auth/session/renew", dpopToken, "dpop-old-after", dpopKey),
          );
          yield* expectAuthInvalid(
            yield* dpopPost(
              "/api/auth/session/renew",
              dpopRenewedToken,
              "dpop-renewed-after",
              dpopKey,
            ),
          );

          yield* TestClock.adjust(Duration.days(31));
          yield* expectAuthInvalid(yield* post("/api/auth/session/revoke", `Bearer ${expiring}`));
        }),
      (environment) => Effect.promise(() => environment.dispose()),
    );
  }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer, TestClock.layer())),
  ),
);

it.effect("requires a key for a phone exchange and keeps the refused link spendable", () =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const clock = yield* Clock.Clock;
    const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
      Context.add(Clock.Clock, clock),
      Context.add(ServerSecretStore.ServerSecretStore, unusedSecretStore()),
    );
    yield* TestClock.setTime(Date.UTC(2026, 0, 1));
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
      (environment) =>
        Effect.gen(function* () {
          const call = (request: Request) =>
            Effect.tryPromise(() => environment.handler(request, requestContext));
          const readJson = <T>(response: Response) =>
            Effect.tryPromise(() => response.json() as Promise<T>);
          const nowSeconds = () =>
            Clock.currentTimeMillis.pipe(Effect.map((millis) => Math.floor(millis / 1_000)));

          const owner = yield* call(
            postJson("/api/auth/browser-session", { credential: DEV_TOKEN }),
          );
          const ownerCookie =
            owner.headers
              .getSetCookie()
              .find((cookie) => cookie.startsWith("t3_dev_session_"))
              ?.split(";", 1)[0] ?? "";
          const pairing = yield* call(
            postJson("/api/auth/pairing-token", { label: "Find X9 Pro" }, { cookie: ownerCookie }),
          );
          const { credential } = yield* readJson<{ credential: string }>(pairing);
          const phoneForm = {
            grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
            subject_token: credential,
            subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
            requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
            client_label: "Find X9 Pro",
            client_device_type: "mobile",
            client_os: "android",
          };

          const noKey = yield* call(postForm("/oauth/token", phoneForm));
          expect(noKey.status).toBe(400);
          expect(yield* readJson<{ reason: string }>(noKey)).toMatchObject({
            code: "invalid_request",
            reason: "dpop_proof_required",
          });

          const exchangeProof = makeDpopProof({
            method: "POST",
            url: "http://localhost/oauth/token",
            iat: yield* nowSeconds(),
            jti: "phone-exchange",
          });
          const paired = yield* call(
            postForm("/oauth/token", phoneForm, { dpop: exchangeProof.proof }),
          );
          expect(paired.status).toBe(200);
          expect(yield* readJson<{ token_type: string }>(paired)).toMatchObject({
            token_type: "DPoP",
          });
        }),
      (environment) => Effect.promise(() => environment.dispose()),
    );
  }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer, TestClock.layer())),
  ),
);

it.effect("signing out deletes that session's phone push tokens and no other session's", () =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const clock = yield* Clock.Clock;
    const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
      Context.add(Clock.Clock, clock),
      Context.add(ServerSecretStore.ServerSecretStore, unusedSecretStore()),
    );
    yield* TestClock.setTime(Date.UTC(2026, 0, 1));
    const scope = yield* Scope.Scope;
    const memoMap = Layer.makeMemoMapUnsafe();
    const database = yield* Layer.buildWithMemoMap(SqlitePersistence.layerMemory, memoMap, scope);
    const sql = Context.get(database, SqlClient.SqlClient);
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true, memoMap })),
      (environment) =>
        Effect.gen(function* () {
          const call = (request: Request) =>
            Effect.tryPromise(() => environment.handler(request, requestContext));
          const readJson = <T>(response: Response) =>
            Effect.tryPromise(() => response.json() as Promise<T>);
          const owner = yield* call(
            postJson("/api/auth/browser-session", { credential: DEV_TOKEN }),
          );
          const ownerCookie =
            owner.headers
              .getSetCookie()
              .find((cookie) => cookie.startsWith("t3_dev_session_"))
              ?.split(";", 1)[0] ?? "";
          const exchange = (label: string) =>
            Effect.gen(function* () {
              const pairing = yield* call(
                postJson("/api/auth/pairing-token", { label }, { cookie: ownerCookie }),
              );
              const { credential } = yield* readJson<{ credential: string }>(pairing);
              const response = yield* call(
                postForm("/oauth/token", {
                  grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
                  subject_token: credential,
                  subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
                  requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
                  client_label: label,
                }),
              );
              expect(response.status).toBe(200);
              return (yield* readJson<{ access_token: string }>(response)).access_token;
            });
          const sessionIdOf = (label: string) =>
            sql<{ readonly sessionId: string }>`
              SELECT session_id AS "sessionId" FROM auth_sessions WHERE client_label = ${label}
            `.pipe(Effect.map((rows) => rows[0]!.sessionId));
          const tokensLeft = sql<{ readonly token: string }>`
            SELECT token AS "token" FROM personal_fcm_tokens ORDER BY token ASC
          `.pipe(Effect.map((rows) => rows.map((row) => row.token)));
          const give = (label: string, token: string) =>
            Effect.gen(function* () {
              const sessionId = yield* sessionIdOf(label);
              yield* sql`
                INSERT INTO personal_fcm_tokens
                  (token, auth_session_id, subject, app_version, created_at, last_seen_at)
                VALUES (${token}, ${sessionId}, 'owner', '1', '2026-01-01T00:00:00.000Z',
                        '2026-01-01T00:00:00.000Z')
              `;
            });

          const selfToken = yield* exchange("phone-self");
          yield* exchange("phone-clients");
          yield* exchange("phone-others");
          yield* exchange("phone-kept");
          yield* give("phone-self", "tok-self");
          yield* give("phone-clients", "tok-clients");
          yield* give("phone-others", "tok-others");
          yield* give("phone-kept", "tok-kept");

          const signOut = yield* call(
            new Request("http://127.0.0.1/api/auth/session/revoke", {
              method: "POST",
              headers: { authorization: `Bearer ${selfToken}` },
            }),
          );
          expect(signOut.status).toBe(200);
          expect(yield* tokensLeft).toEqual(["tok-clients", "tok-kept", "tok-others"]);

          const revokeClient = yield* call(
            postJson(
              "/api/auth/clients/revoke",
              { sessionId: yield* sessionIdOf("phone-clients") },
              { cookie: ownerCookie },
            ),
          );
          expect(revokeClient.status).toBe(200);
          expect(yield* tokensLeft).toEqual(["tok-kept", "tok-others"]);

          const revokeOthers = yield* call(
            new Request("http://127.0.0.1/api/auth/clients/revoke-others", {
              method: "POST",
              headers: { cookie: ownerCookie },
            }),
          );
          expect(revokeOthers.status).toBe(200);
          expect(yield* tokensLeft).toEqual([]);
        }),
      (environment) => Effect.promise(() => environment.dispose()),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer, TestClock.layer())),
  ),
);

it.effect("reports expired and revoked sessions on 401 without revealing unverified tokens", () =>
  Effect.gen(function* () {
    const services = yield* Layer.build(
      HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provideMerge(layerEnvironmentAuth),
        Layer.provide(ServerSecretStore.layer.pipe(Layer.provide(layerConfig))),
        Layer.provideMerge(NodeHttpServer.layerTest),
      ),
    );
    const serverAuth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const client = Context.get(services, HttpClient.HttpClient);

    const expired = yield* serverAuth.issueSession();
    const revoked = yield* serverAuth.issueSession();
    yield* serverAuth.revokeSession(revoked.sessionId);

    const ticket = (authorization: string) =>
      client
        .execute(
          HttpClientRequest.post("/api/auth/websocket-ticket/rpc").pipe(
            HttpClientRequest.setHeader("authorization", authorization),
          ),
        )
        .pipe(
          Effect.flatMap((response) =>
            response.json.pipe(Effect.map((body) => ({ status: response.status, body }))),
          ),
        );

    const revokedReply = yield* ticket(`Bearer ${revoked.token}`);
    expect(revokedReply.status).toBe(401);
    expect(revokedReply.body).toMatchObject({
      code: "auth_invalid",
      reason: "invalid_credential",
      credentialFailureReason: "session_revoked",
    });

    yield* TestClock.adjust("31 days");
    const expiredReply = yield* ticket(`Bearer ${expired.token}`);
    expect(expiredReply.status).toBe(401);
    expect(expiredReply.body).toMatchObject({
      code: "auth_invalid",
      reason: "invalid_credential",
      credentialFailureReason: "session_expired",
    });

    const forgedReply = yield* ticket("Bearer forged.token");
    expect(forgedReply.status).toBe(401);
    expect(forgedReply.body).toMatchObject({
      code: "auth_invalid",
      reason: "invalid_credential",
    });
    expect(forgedReply.body).not.toHaveProperty("credentialFailureReason");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
);
