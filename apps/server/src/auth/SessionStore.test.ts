import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SessionStore from "./SessionStore.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "./utils.ts";
import * as PayloadSigner from "./PayloadSigner.ts";

const layerServerConfig = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        ...overrides,
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-session-test-" })));

const layerServerEnvironment = (environmentId: EnvironmentId) =>
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  });

const layerSessionStore = (
  overrides?: Partial<ServerConfig.ServerConfig["Service"]>,
  environmentId = EnvironmentId.make("test-environment"),
) =>
  SessionStore.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(layerServerEnvironment(environmentId)),
    Layer.provide(layerServerConfig(overrides)),
  );

const layerSessionStoreWithSql = SessionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(layerServerEnvironment(EnvironmentId.make("test-environment"))),
  Layer.provide(layerServerConfig()),
);

const databaseReads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    fail: sql`ALTER TABLE auth_sessions RENAME TO auth_sessions_offline`.pipe(Effect.asVoid),
    recover: sql`ALTER TABLE auth_sessions_offline RENAME TO auth_sessions`.pipe(Effect.asVoid),
    revokeRow: (sessionId: string) =>
      sql`UPDATE auth_sessions SET revoked_at = '2030-01-01T00:00:00.000Z' WHERE session_id = ${sessionId}`.pipe(
        Effect.asVoid,
      ),
  };
});

const LegacySessionClaims = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("session"),
  sid: Schema.String,
  sub: Schema.String,
  scopes: Schema.Array(Schema.String),
  method: Schema.String,
  jkt: Schema.optionalKey(Schema.String),
  iat: Schema.Number,
  exp: Schema.Number,
});
const SessionClaimsWithRenewal = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("session"),
  sid: Schema.String,
  sub: Schema.String,
  scopes: Schema.Array(Schema.String),
  method: Schema.String,
  jkt: Schema.optionalKey(Schema.String),
  renewal: Schema.Literal("sliding"),
  iat: Schema.Number,
  exp: Schema.Number,
});
const decodeLegacySessionClaims = Schema.decodeUnknownEffect(
  Schema.fromJsonString(LegacySessionClaims),
);
const decodeSessionClaimsWithRenewal = Schema.decodeUnknownEffect(
  Schema.fromJsonString(SessionClaimsWithRenewal),
);

const relaySessionInput = {
  subject: "managed-relay-bootstrap",
  method: "dpop-access-token",
  proofKeyThumbprint: "relay-proof-key",
  ttl: Duration.hours(1),
  client: { label: "Relay desktop", deviceType: "desktop" },
} as const;

const makeDiskSessionStoreLayer = Effect.fn("makeDiskSessionStoreLayer")(function* (
  baseDir: string,
  token: string,
) {
  const devUrl = new URL("http://127.0.0.1:5173");
  const paths = yield* ServerConfig.deriveServerPaths(baseDir, devUrl, {
    baseDirIsExplicit: true,
  });
  yield* ServerConfig.ensureServerDirectories(paths);
  const layerPersistence = SqlitePersistence.layerFromPath(paths.dbPath);
  return SessionStore.layer.pipe(
    Layer.provide(layerPersistence),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(layerServerEnvironment(EnvironmentId.make(baseDir))),
    Layer.provide(
      layerServerConfig({
        ...paths,
        baseDir,
        mode: "web",
        devUrl,
        devAuthToken: Redacted.make(token),
      }),
    ),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("SessionStore.layer", (it) => {
  it.effect.each(["revoke", "revokeAllExcept", "replace"] as const)(
    "invalidates every connection for a session on %s and leaves other sessions active",
    (operation) =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const owner = yield* sessions.issue({ subject: "owner" });
        const client = yield* sessions.issue(relaySessionInput);
        const ownerInvalidated = yield* Deferred.make<void>();
        yield* sessions
          .awaitInvalidation(owner.sessionId)
          .pipe(
            Effect.andThen(Deferred.succeed(ownerInvalidated, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          );
        const first = yield* sessions
          .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const second = yield* sessions
          .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        if (operation === "revoke") yield* sessions.revoke(client.sessionId);
        else if (operation === "revokeAllExcept") yield* sessions.revokeAllExcept(owner.sessionId);
        else yield* sessions.issue({ ...relaySessionInput, replaceSessionId: client.sessionId });
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        expect(yield* Deferred.isDone(ownerInvalidated)).toBe(false);
        yield* sessions.awaitInvalidation(client.sessionId);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("expires a connected session at its credential deadline", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      yield* sessions.markConnected(client.sessionId);
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* Fiber.join(watcher);
      yield* sessions.awaitInvalidation(client.sessionId);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect(
    "invalidates a session revoked by writing its row alone, within the recheck interval",
    () =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const repository = yield* AuthSessions.AuthSessionRepository;
        const client = yield* sessions.issue(relaySessionInput);
        const other = yield* sessions.issue(relaySessionInput);
        const invalidated = yield* Deferred.make<void>();
        const otherInvalidated = yield* Deferred.make<void>();
        yield* sessions
          .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
          .pipe(
            Effect.andThen(Deferred.succeed(invalidated, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          );
        yield* sessions
          .awaitInvalidation(other.sessionId, relaySessionInput.proofKeyThumbprint)
          .pipe(
            Effect.andThen(Deferred.succeed(otherInvalidated, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          );
        yield* Effect.yieldNow;
        yield* repository.revoke({
          sessionId: client.sessionId,
          revokedAt: yield* DateTime.now,
        });
        yield* TestClock.adjust(
          Duration.millis(Duration.toMillis(SessionStore.SESSION_RECHECK_INTERVAL) - 1),
        );
        expect(yield* Deferred.isDone(invalidated)).toBe(false);
        yield* TestClock.adjust(Duration.millis(1));
        yield* Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow);
        expect(yield* Deferred.isDone(invalidated)).toBe(true);
        expect(yield* Deferred.isDone(otherInvalidated)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect.each([
    { name: "a renewal for the same key", renewal: {}, closesAtMinute: 119 },
    {
      name: "a renewal for the same key, on a media ticket",
      renewal: {},
      closesAtMinute: 119,
      ticket: "media",
    },
    {
      name: "a renewal for another key",
      renewal: { proofKeyThumbprint: "other-proof-key" },
      closesAtMinute: 60,
    },
    {
      name: "a renewal with fewer scopes",
      renewal: { scopes: ["orchestration:read"] as const },
      closesAtMinute: 60,
    },
    {
      name: "a renewal, until the original is revoked",
      renewal: {},
      closesAtMinute: 90,
      revoke: "original",
    },
    {
      name: "a renewal, until the renewal is revoked",
      renewal: {},
      closesAtMinute: 90,
      revoke: "renewal",
    },
  ] as const)("closes a DPoP socket at minute $closesAtMinute after $name", (testCase) =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      const invalidated = yield* Deferred.make<void>();
      // Media tickets carry no proof key, so their routes wait without one.
      const watched =
        "ticket" in testCase
          ? yield* sessions.verifyWebSocketToken(
              (yield* sessions.issueWebSocketToken(client.sessionId, { audience: "media" })).token,
            )
          : {
              sessionId: client.sessionId,
              proofKeyThumbprint: relaySessionInput.proofKeyThumbprint,
            };
      const watcher = yield* sessions
        .awaitInvalidation(watched.sessionId, watched.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      const renewal = yield* sessions.issue({ ...relaySessionInput, ...testCase.renewal });
      yield* TestClock.adjust(Duration.millis((testCase.closesAtMinute - 59) * 60_000 - 1));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(Duration.millis(1));
      if ("revoke" in testCase) {
        yield* sessions.revoke(
          testCase.revoke === "original" ? client.sessionId : renewal.sessionId,
        );
      }
      yield* Fiber.join(watcher);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("keeps a socket on a session renewed in place until its moved deadline", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const renewable = { ttl: Duration.hours(1), renewalWindow: Duration.hours(2) };
      const client = yield* sessions.issue({ ...relaySessionInput, ...renewable });
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(90));
      yield* sessions.renewBound(client.token, {
        proofKeyThumbprint: relaySessionInput.proofKeyThumbprint,
        consumeProof: Effect.void,
        ...renewable,
      });
      yield* TestClock.adjust(Duration.millis(120 * 60_000 - 1));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(Duration.millis(1));
      yield* Fiber.join(watcher);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("closes a DPoP socket when an earlier renewal in its chain is revoked", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      const first = yield* sessions.issue(relaySessionInput);
      yield* TestClock.adjust(Duration.minutes(59));
      yield* sessions.issue(relaySessionInput);
      // Past the first renewal's expiry, so the socket now follows the second.
      yield* TestClock.adjust(Duration.minutes(2));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* sessions.revoke(first.sessionId);
      yield* Fiber.join(watcher);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("reports the successor once when the socket moves to it", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const first = yield* sessions.issue(relaySessionInput);
      const moves: Array<readonly [string, string]> = [];
      const invalidated = yield* Deferred.make<void>();
      yield* sessions
        .awaitInvalidation(first.sessionId, relaySessionInput.proofKeyThumbprint, (from, to) =>
          Effect.sync(() => void moves.push([from, to])),
        )
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      const second = yield* sessions.issue(relaySessionInput);
      yield* TestClock.adjust(Duration.minutes(2));
      expect(moves).toEqual([[first.sessionId, second.sessionId]]);
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(Duration.minutes(30));
      expect(moves).toEqual([[first.sessionId, second.sessionId]]);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("closes on a revoked successor without reporting it", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const first = yield* sessions.issue(relaySessionInput);
      const moves: Array<readonly [string, string]> = [];
      const watcher = yield* sessions
        .awaitInvalidation(first.sessionId, relaySessionInput.proofKeyThumbprint, (from, to) =>
          Effect.sync(() => void moves.push([from, to])),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust(Duration.minutes(59));
      const second = yield* sessions.issue(relaySessionInput);
      yield* sessions.revoke(second.sessionId);
      yield* TestClock.adjust(Duration.minutes(2));
      yield* Fiber.join(watcher);
      expect(moves).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("keeps a renewed DPoP socket when another socket on its expired session closes", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      yield* sessions.markConnected(client.sessionId);
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      yield* sessions.issue(relaySessionInput);
      yield* TestClock.adjust(Duration.minutes(2));
      // An expired session that loses its last socket is reported as removed, not revoked.
      yield* sessions.markDisconnected(client.sessionId);
      yield* TestClock.adjust(Duration.millis(58 * 60_000 - 1));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(Duration.millis(1));
      yield* Fiber.join(watcher);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("keeps a slid session's socket past its first expiry", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const sliding = yield* sessions.issue({
        method: "bearer-access-token",
        subject: "phone",
        renewal: "sliding",
        // The watcher rereads the row every two seconds of test time, so the default 30 days
        // take most of a minute. Two days still renew on the daily interval.
        ttl: Duration.days(2),
      });
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(sliding.sessionId)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      // The daily interval; the renewal re-signs this same session id.
      yield* TestClock.adjust(Duration.days(1));
      const renewed = yield* sessions.renew(sliding.token);
      expect(renewed._tag).toBe("Renewed");
      // The row moved, so the socket must survive the original expiry.
      yield* TestClock.adjust(Duration.sum(Duration.days(1), Duration.minutes(1)));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* sessions.revoke(sliding.sessionId);
      yield* Fiber.join(watcher);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("keeps a socket open through a failed recheck read", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const reads = yield* databaseReads;
      const phone = yield* sessions.issue({ method: "bearer-access-token", subject: "phone" });
      const outcome = yield* Deferred.make<Exit.Exit<void, unknown>>();
      yield* sessions.awaitInvalidation(phone.sessionId).pipe(
        Effect.exit,
        Effect.flatMap((exit) => Deferred.succeed(outcome, exit)),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* reads.fail;
      yield* TestClock.adjust(SessionStore.SESSION_RECHECK_INTERVAL);
      expect(yield* Deferred.isDone(outcome)).toBe(false);
      yield* reads.recover;
      yield* TestClock.adjust(SessionStore.SESSION_RECHECK_INTERVAL);
      expect(yield* Deferred.isDone(outcome)).toBe(false);
      yield* sessions.revoke(phone.sessionId);
      expect(Exit.isSuccess(yield* Deferred.await(outcome))).toBe(true);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(layerSessionStoreWithSql, TestClock.layer())),
    ),
  );

  it.effect("closes on the next good read when the row was revoked during a failed read", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const reads = yield* databaseReads;
      const phone = yield* sessions.issue({ method: "bearer-access-token", subject: "phone" });
      const outcome = yield* Deferred.make<Exit.Exit<void, unknown>>();
      yield* sessions.awaitInvalidation(phone.sessionId).pipe(
        Effect.exit,
        Effect.flatMap((exit) => Deferred.succeed(outcome, exit)),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* reads.fail;
      yield* TestClock.adjust(SessionStore.SESSION_RECHECK_INTERVAL);
      yield* reads.recover;
      yield* reads.revokeRow(phone.sessionId);
      yield* reads.fail;
      yield* TestClock.adjust(SessionStore.SESSION_RECHECK_INTERVAL);
      expect(yield* Deferred.isDone(outcome)).toBe(false);
      yield* reads.recover;
      yield* TestClock.adjust(SessionStore.SESSION_RECHECK_INTERVAL);
      expect(Exit.isSuccess(yield* Deferred.await(outcome))).toBe(true);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(layerSessionStoreWithSql, TestClock.layer())),
    ),
  );

  it.effect(
    "fails the wait, without reporting an invalidation, after 15 failed reads in a row",
    () =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const reads = yield* databaseReads;
        const phone = yield* sessions.issue({ method: "bearer-access-token", subject: "phone" });
        const outcome = yield* Deferred.make<Exit.Exit<void, unknown>>();
        yield* sessions.awaitInvalidation(phone.sessionId).pipe(
          Effect.exit,
          Effect.flatMap((exit) => Deferred.succeed(outcome, exit)),
          Effect.forkScoped({ startImmediately: true }),
        );
        expect(SessionStore.SESSION_RECHECK_MAX_FAILED_READS).toBe(15);
        yield* reads.fail;
        for (let read = 1; read < SessionStore.SESSION_RECHECK_MAX_FAILED_READS; read += 1) {
          yield* TestClock.adjust(SessionStore.SESSION_RECHECK_INTERVAL);
          expect(yield* Deferred.isDone(outcome)).toBe(false);
        }
        yield* TestClock.adjust(SessionStore.SESSION_RECHECK_INTERVAL);
        const exit = yield* Deferred.await(outcome);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(JSON.stringify(exit)).toContain("SessionCredentialVerificationError");
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(layerSessionStoreWithSql, TestClock.layer())),
      ),
  );

  it.effect("keys remote cookies by environment identity instead of state directory", () =>
    Effect.gen(function* () {
      const cookieName = (stateDir: string, environmentId: EnvironmentId) =>
        Effect.gen(function* () {
          const sessions = yield* SessionStore.SessionStore;
          return sessions.cookieName;
        }).pipe(
          Effect.provide(
            layerSessionStore({ mode: "web", host: "192.168.1.50", stateDir }, environmentId),
          ),
        );

      const original = yield* cookieName("/srv/t3-one", EnvironmentId.make("environment-one"));
      const moved = yield* cookieName("/srv/t3-moved", EnvironmentId.make("environment-one"));
      const other = yield* cookieName("/srv/t3-one", EnvironmentId.make("environment-two"));

      expect(moved).toBe(original);
      expect(other).not.toBe(original);
    }),
  );

  it.effect("keeps reusable dev auth local across disk-backed stores and restarts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const token = "reusable-dev-auth-token-that-is-long-enough";
      const baseA = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dev-auth-a-" });
      const baseB = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dev-auth-b-" });
      const layerA = yield* makeDiskSessionStoreLayer(baseA, token);
      const fromA = yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const dev = yield* sessions.verify(token);
        const local = yield* sessions.issue({ subject: "environment-a" });
        const ticket = yield* sessions.issueWebSocketToken(local.sessionId);
        yield* sessions.revoke(dev.sessionId);
        return { dev, local, ticket };
      }).pipe(Effect.provide(layerA), Effect.scoped);

      const layerB = yield* makeDiskSessionStoreLayer(baseB, token);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const dev = yield* sessions.verify(token);
        expect(dev.sessionId).toBe(fromA.dev.sessionId);
        expect((yield* Effect.flip(sessions.verify(fromA.local.token)))._tag).toBe(
          "InvalidSessionTokenSignatureError",
        );
        expect((yield* Effect.flip(sessions.verifyWebSocketToken(fromA.ticket.token)))._tag).toBe(
          "InvalidWebSocketTokenSignatureError",
        );
      }).pipe(Effect.provide(layerB), Effect.scoped);

      const layerReopenedB = yield* makeDiskSessionStoreLayer(baseB, token);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const dev = yield* sessions.verify(token);
        expect(dev.sessionId).toBe(fromA.dev.sessionId);
        const ticket = yield* sessions.issueWebSocketToken(dev.sessionId);
        expect((yield* sessions.verifyWebSocketToken(ticket.token)).sessionId).toBe(dev.sessionId);
      }).pipe(Effect.provide(layerReopenedB), Effect.scoped);

      const layerReopenedA = yield* makeDiskSessionStoreLayer(baseA, token);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        expect((yield* Effect.flip(sessions.verify(token)))._tag).toBe("SessionTokenRevokedError");
      }).pipe(Effect.provide(layerReopenedA), Effect.scoped);
    }),
  );

  it.effect("carries a runtime-mode ceiling only on sessions issued with one", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const capped = yield* sessions.issue({
        subject: "mcp-client",
        method: "bearer-access-token",
        runtimeModeCeiling: "auto",
      });
      const uncapped = yield* sessions.issue({ method: "bearer-access-token" });

      expect((yield* sessions.verify(capped.token)).runtimeModeCeiling).toBe("auto");
      expect((yield* sessions.verify(uncapped.token)).runtimeModeCeiling).toBeUndefined();
    }).pipe(Effect.provide(layerSessionStore())),
  );
  it.effect("takes scopes from the session record", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const legacyScopes = ["orchestration:read", "terminal:operate", "review:write"] as const;
      const issued = yield* sessions.issue({ subject: "one-time-token", scopes: legacyScopes });
      const [encodedPayload] = issued.token.split(".");
      const currentClaims = base64UrlDecodeUtf8(encodedPayload!);
      expect(currentClaims).toContain('"v":1');
      const signer = yield* PayloadSigner.fromSecret(
        yield* secrets.getOrCreateRandom("server-signing-key", 32),
      );
      const resign = (claims: string) => {
        const payload = base64UrlEncode(claims);
        return signer.sign(payload).pipe(Effect.map((signature) => `${payload}.${signature}`));
      };
      const legacyToken = yield* resign(currentClaims.replace('"v":1', '"v":2'));
      const editedToken = yield* resign(
        currentClaims.replace(/"scopes":\[[^\]]*\]/, '"scopes":["access:write"]'),
      );

      // The retired review scope marks a record from before the permission split, which keeps the
      // narrower scopes its broad ones covered then, and nothing else.
      const recordScopes = [
        ...legacyScopes,
        "diagnostics:read",
        "terminal:read",
        "filesystem:read",
      ];
      expect((yield* sessions.verify(issued.token)).scopes).toEqual(recordScopes);
      expect((yield* sessions.verify(legacyToken)).scopes).toEqual(recordScopes);
      expect((yield* sessions.verify(editedToken)).scopes).toEqual(recordScopes);

      // A record from after the split comes back exactly as granted.
      const currentScopes = ["orchestration:read", "terminal:operate"] as const;
      const current = yield* sessions.issue({ subject: "one-time-token", scopes: currentScopes });
      expect((yield* sessions.verify(current.token)).scopes).toEqual(currentScopes);
    }).pipe(
      Effect.provide(
        SessionStore.layer.pipe(
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provide(layerServerEnvironment(EnvironmentId.make("test-environment"))),
          Layer.provide(layerServerConfig()),
        ),
      ),
    ),
  );

  it.effect("slides a browser session's expiry forward while it is in use", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const issued = yield* sessions.issue({ subject: "phone" });

      const beforeDue = yield* sessions.renew(issued.token);
      expect(beforeDue._tag).toBe("NotDue");
      if (beforeDue._tag !== "NotDue") return;
      expect(beforeDue.expiresAt.epochMilliseconds).toBe(issued.expiresAt.epochMilliseconds);

      yield* TestClock.adjust(Duration.days(29));
      const renewed = yield* sessions.renew(issued.token);
      expect(renewed._tag).toBe("Renewed");
      if (renewed._tag !== "Renewed") return;
      expect(renewed.expiresAt.epochMilliseconds).toBe(
        issued.expiresAt.epochMilliseconds + Duration.toMillis(Duration.days(29)),
      );
      // Renewal is at most once a day per token.
      const renewedAgain = yield* sessions.renew(renewed.token);
      expect(renewedAgain._tag).toBe("NotDue");
      if (renewedAgain._tag !== "NotDue") return;
      expect(renewedAgain.expiresAt.epochMilliseconds).toBe(renewed.expiresAt.epochMilliseconds);

      // Past the original 30 days, only the renewed credential still works.
      yield* TestClock.adjust(Duration.days(2));
      expect(yield* Effect.flip(sessions.verify(issued.token))).toMatchObject({
        _tag: "SessionTokenExpiredError",
      });
      const verified = yield* sessions.verify(renewed.token);
      expect(verified.sessionId).toBe(issued.sessionId);
      expect(verified.subject).toBe("phone");
      const websocket = yield* sessions.issueWebSocketToken(issued.sessionId);
      yield* sessions.verifyWebSocketToken(websocket.token);
      expect((yield* sessions.listActive()).map((session) => session.sessionId)).toEqual([
        issued.sessionId,
      ]);
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("renews a sliding bearer session after the daily interval and moves the row", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const issued = yield* sessions.issue({
        method: "bearer-access-token",
        subject: "phone",
        renewal: "sliding",
      });

      yield* TestClock.adjust(Duration.hours(23));
      const beforeDue = yield* sessions.renew(issued.token);
      expect(beforeDue._tag).toBe("NotDue");
      if (beforeDue._tag !== "NotDue") return;
      expect(beforeDue.expiresAt.epochMilliseconds).toBe(issued.expiresAt.epochMilliseconds);

      yield* TestClock.adjust(Duration.hours(2));
      const renewed = yield* sessions.renew(issued.token);
      expect(renewed._tag).toBe("Renewed");
      if (renewed._tag !== "Renewed") return;
      expect(renewed.expiresAt.epochMilliseconds).toBe(
        issued.expiresAt.epochMilliseconds + Duration.toMillis(Duration.hours(25)),
      );
      const verified = yield* sessions.verify(renewed.token);
      expect(verified.sessionId).toBe(issued.sessionId);
      expect(verified.method).toBe("bearer-access-token");
      const row = (yield* sessions.listActive()).find(
        (session) => session.sessionId === issued.sessionId,
      );
      expect(row?.expiresAt.epochMilliseconds).toBe(renewed.expiresAt.epochMilliseconds);
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("keeps the pre-change behaviour for tokens without a renewal claim", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const legacyCookie = yield* sessions.issue({ subject: "legacy-phone" });
      const legacyBearer = yield* sessions.issue({
        method: "bearer-access-token",
        subject: "legacy-cli",
      });

      yield* TestClock.adjust(Duration.days(2));

      expect((yield* sessions.renew(legacyCookie.token))._tag).toBe("Renewed");
      expect((yield* sessions.renew(legacyBearer.token))._tag).toBe("NotRenewable");
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("a token carrying the renewal claim still decodes under the pre-change schema", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const issued = yield* sessions.issue({
        method: "bearer-access-token",
        subject: "phone",
        renewal: "sliding",
      });
      const [encodedPayload] = issued.token.split(".");
      if (!encodedPayload) return Effect.die("issued token has no payload");
      const payload = Buffer.from(encodedPayload, "base64url").toString("utf8");
      const decodedWithRenewal = yield* decodeSessionClaimsWithRenewal(payload);
      expect(decodedWithRenewal.renewal).toBe("sliding");
      const decodedLegacy = yield* decodeLegacySessionClaims(payload);
      expect(decodedLegacy.sid).toBe(issued.sessionId);
      expect(decodedLegacy.method).toBe("bearer-access-token");
    }).pipe(Effect.provide(layerSessionStore())),
  );

  it.effect("does not renew fixed, revoked, expired or malformed sessions", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const bearer = yield* sessions.issue({ method: "bearer-access-token", subject: "cli" });
      const revoked = yield* sessions.issue({ subject: "revoked" });
      const expired = yield* sessions.issue({ subject: "expired", ttl: Duration.days(2) });
      yield* sessions.revoke(revoked.sessionId);

      yield* TestClock.adjust(Duration.days(3));

      expect((yield* sessions.renew(bearer.token))._tag).toBe("NotRenewable");
      expect((yield* sessions.renew(revoked.token))._tag).toBe("NotRenewable");
      expect((yield* sessions.renew(expired.token))._tag).toBe("NotRenewable");
      expect((yield* sessions.renew("not-a-session-token"))._tag).toBe("NotRenewable");
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("atomically replaces active sessions with the same subject and method", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const browser = yield* sessions.issue({
        subject: "desktop-bootstrap",
        method: "browser-session-cookie",
      });
      const [firstBearer, secondBearer] = yield* Effect.all(
        [
          sessions.issue({
            subject: "desktop-bootstrap",
            method: "bearer-access-token",
            replaceActiveForSubjectAndMethod: true,
          }),
          sessions.issue({
            subject: "desktop-bootstrap",
            method: "bearer-access-token",
            replaceActiveForSubjectAndMethod: true,
          }),
        ],
        { concurrency: "unbounded" },
      );

      const active = yield* sessions.listActive();
      const bearerVerification = yield* Effect.all([
        sessions.verify(firstBearer.token).pipe(Effect.option),
        sessions.verify(secondBearer.token).pipe(Effect.option),
      ]);

      expect(active).toHaveLength(2);
      expect(active.find((entry) => entry.sessionId === browser.sessionId)).toBeDefined();
      expect(
        active.filter(
          (entry) =>
            entry.subject === "desktop-bootstrap" && entry.method === "bearer-access-token",
        ),
      ).toHaveLength(1);
      expect(bearerVerification.filter(Option.isSome)).toHaveLength(1);
    }).pipe(Effect.provide(layerSessionStore())),
  );

  it.effect("keeps the previous desktop session valid when replacement fails", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const previous = yield* sessions.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
      });
      yield* sql`
        CREATE TRIGGER reject_auth_session_insert BEFORE INSERT ON auth_sessions
        BEGIN
          SELECT RAISE(ABORT, 'simulated insert failure');
        END
      `;

      const error = yield* sessions
        .issue({
          subject: "desktop-bootstrap",
          method: "bearer-access-token",
          replaceActiveForSubjectAndMethod: true,
        })
        .pipe(Effect.flip);

      expect(error._tag).toBe("SessionCredentialIssueError");
      expect((yield* sessions.verify(previous.token)).sessionId).toBe(previous.sessionId);
      expect((yield* sessions.listActive()).map((session) => session.sessionId)).toEqual([
        previous.sessionId,
      ]);
    }).pipe(Effect.provide(Layer.mergeAll(layerSessionStore(), SqlitePersistence.layerMemory))),
  );

  it.effect("rejects websocket tokens once the parent session has expired", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const issued = yield* sessions.issue({
        method: "bearer-access-token",
        subject: "short-lived",
        ttl: Duration.seconds(1),
      });
      const websocket = yield* sessions.issueWebSocketToken(issued.sessionId);

      yield* TestClock.adjust(Duration.seconds(2));

      const error = yield* Effect.flip(sessions.verifyWebSocketToken(websocket.token));
      expect(error._tag).toBe("WebSocketSessionExpiredError");
      if (error._tag === "WebSocketSessionExpiredError") {
        expect(error.sessionId).toBe(issued.sessionId);
        expect(error.expiresAt.epochMilliseconds).toBe(issued.expiresAt.epochMilliseconds);
        expect(error.observedAt.epochMilliseconds).toBeGreaterThan(
          error.expiresAt.epochMilliseconds,
        );
      }

      yield* sessions.revoke(issued.sessionId);
      expect((yield* Effect.flip(sessions.verify(issued.token)))._tag).toBe(
        "SessionTokenRevokedError",
      );
      expect((yield* Effect.flip(sessions.verifyWebSocketToken(websocket.token)))._tag).toBe(
        "WebSocketSessionRevokedError",
      );
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("extends a session once per step and refuses one that has ended", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const step = Duration.days(1);
      const issued = yield* sessions.issue({ subject: "owner" });
      const idle = yield* sessions.issue({ subject: "owner" });
      const millis = (expiresAt: Option.Option<DateTime.Utc>) =>
        Option.getOrNull(Option.map(expiresAt, (value) => value.epochMilliseconds));
      const stored = sessions
        .listActive()
        .pipe(
          Effect.map(
            (active) =>
              active.find((entry) => entry.sessionId === issued.sessionId)?.expiresAt
                .epochMilliseconds,
          ),
        );

      // Less than a step short: the row keeps its expiry.
      const near = DateTime.toUtc(DateTime.add(issued.expiresAt, { hours: 12 }));
      expect(millis(yield* sessions.extend(issued.sessionId, near, step))).toBe(
        issued.expiresAt.epochMilliseconds,
      );
      expect(yield* stored).toBe(issued.expiresAt.epochMilliseconds);

      const renewed = DateTime.toUtc(DateTime.add(issued.expiresAt, { days: 20 }));
      expect(millis(yield* sessions.extend(issued.sessionId, renewed, step))).toBe(
        renewed.epochMilliseconds,
      );
      // A second use that read the old expiry finds the row renewed and takes its deadline.
      const overlapping = DateTime.add(renewed, { minutes: 1 });
      expect(millis(yield* sessions.extend(issued.sessionId, overlapping, step))).toBe(
        renewed.epochMilliseconds,
      );
      expect(yield* stored).toBe(renewed.epochMilliseconds);

      yield* sessions.revoke(issued.sessionId);
      expect(millis(yield* sessions.extend(issued.sessionId, overlapping, step))).toBeNull();

      yield* TestClock.setTime(idle.expiresAt.epochMilliseconds);
      const afterExpiry = DateTime.toUtc(DateTime.add(idle.expiresAt, { days: 30 }));
      expect(millis(yield* sessions.extend(idle.sessionId, afterExpiry, step))).toBeNull();
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("lists active sessions, tracks connectivity, and revokes other sessions", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const administrative = yield* sessions.issue({
        subject: "desktop-bootstrap",
        scopes: ["orchestration:read", "access:write"],
        client: {
          label: "Desktop app",
          deviceType: "desktop",
          os: "macOS",
          browser: "Electron",
        },
      });
      const client = yield* sessions.issue({
        subject: "one-time-token",
        scopes: ["orchestration:read"],
        method: "dpop-access-token",
        proofKeyThumbprint: "iphone-key",
        client: {
          label: "Julius iPhone",
          deviceType: "mobile",
          os: "iOS",
          browser: "Safari",
          ipAddress: "192.168.1.88",
        },
      });
      const clientWebSocket = yield* sessions.issueWebSocketToken(client.sessionId);

      yield* sessions.markConnected(client.sessionId);
      const beforeRevoke = yield* sessions.listActive();
      const revokedCount = yield* sessions.revokeAllExcept(administrative.sessionId);
      const afterRevoke = yield* sessions.listActive();
      const revokedClient = yield* Effect.flip(sessions.verify(client.token));
      const revokedClientWebSocket = yield* Effect.flip(
        sessions.verifyWebSocketToken(clientWebSocket.token),
      );

      expect(beforeRevoke).toHaveLength(2);
      expect(
        beforeRevoke.map((entry) => [entry.sessionId, entry.proofKeyThumbprint]).toSorted(),
      ).toEqual(
        [
          [administrative.sessionId, undefined],
          [client.sessionId, "iphone-key"],
        ].toSorted(),
      );
      expect(beforeRevoke.find((entry) => entry.sessionId === client.sessionId)?.connected).toBe(
        true,
      );
      expect(beforeRevoke.find((entry) => entry.sessionId === client.sessionId)?.client.label).toBe(
        "Julius iPhone",
      );
      expect(
        beforeRevoke.find((entry) => entry.sessionId === administrative.sessionId)?.client
          .deviceType,
      ).toBe("desktop");
      expect(revokedCount).toBe(1);
      expect(afterRevoke).toHaveLength(1);
      expect(afterRevoke[0]?.sessionId).toBe(administrative.sessionId);
      expect(revokedClient._tag).toBe("SessionTokenRevokedError");
      if (revokedClient._tag === "SessionTokenRevokedError") {
        expect(revokedClient.sessionId).toBe(client.sessionId);
        expect(revokedClient.revokedAt.epochMilliseconds).toBeGreaterThanOrEqual(0);
      }
      expect(revokedClientWebSocket._tag).toBe("WebSocketSessionRevokedError");
      if (revokedClientWebSocket._tag === "WebSocketSessionRevokedError") {
        expect(revokedClientWebSocket.sessionId).toBe(client.sessionId);
        expect(revokedClientWebSocket.revokedAt.epochMilliseconds).toBeGreaterThanOrEqual(0);
      }
    }).pipe(Effect.provide(layerSessionStore())),
  );
});
