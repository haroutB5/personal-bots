import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationReadScope, AuthSessionId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { EnvironmentAuth, ServerAuthMissingCredentialError } from "../../auth/EnvironmentAuth.ts";
import { PersonalSystemHealth } from "./PersonalSystemHealth.ts";
import type { SystemHealthReport } from "./systemHealthPolicy.ts";
import {
  PERSONAL_SYSTEM_HEALTH_CHECK_PATH,
  PERSONAL_SYSTEM_HEALTH_PATH,
  personalSystemHealthRouteLayer,
} from "./systemHealthRoute.ts";

const disposers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

const report = (checkedAt: string): SystemHealthReport => ({
  checkedAt,
  status: "fail",
  durationMs: 38,
  checks: [
    {
      id: "service_manager",
      status: "fail",
      label: "Service manager",
      summary: "The laptop's system service manager is crashing (systemctl). Restart the laptop.",
      fingerprint: "crash",
    },
  ],
});

const session = (method: string, scopes: ReadonlyArray<string>) => ({
  sessionId: AuthSessionId.make("session-1"),
  subject: "owner",
  method,
  scopes,
});

const fixture = (options: {
  readonly latest: SystemHealthReport | null;
  readonly auth: "missing" | "cookie" | "bearer" | "no-scope";
}) => {
  const counts = { checks: 0 };
  const scopes = options.auth === "no-scope" ? [] : [AuthOrchestrationReadScope];
  const authenticated = Effect.suspend(() =>
    options.auth === "missing"
      ? Effect.fail(new ServerAuthMissingCredentialError({}))
      : Effect.succeed(
          session(
            options.auth === "cookie" ? "browser-session-cookie" : "bearer-access-token",
            scopes,
          ),
        ),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    personalSystemHealthRouteLayer.pipe(
      Layer.provideMerge(
        Layer.succeed(PersonalSystemHealth, {
          start: () => Effect.void,
          latest: Effect.sync(() => options.latest),
          checkNow: Effect.sync(() => {
            counts.checks += 1;
            return report("2026-11-23T09:05:00.000Z");
          }),
        }),
      ),
      Layer.provideMerge(
        Layer.succeed(EnvironmentAuth, {
          authenticateWebSocketUpgrade: () => authenticated,
          authenticateHttpRequest: () => authenticated,
        } as unknown as EnvironmentAuth["Service"]),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer)),
    ),
    { disableLogger: true },
  );
  disposers.push(dispose);
  return { handler, counts };
};

const request = (method: "GET" | "POST", path: string, bearer = false) =>
  new Request(`http://t3.test${path}`, {
    method,
    headers: bearer ? { authorization: "Bearer token-1" } : {},
  });

describe("the laptop health routes", () => {
  it("answers the newest report without running a check", async () => {
    const { handler, counts } = fixture({
      latest: report("2026-11-23T09:00:00.000Z"),
      auth: "cookie",
    });
    const response = await handler(request("GET", PERSONAL_SYSTEM_HEALTH_PATH));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ report: report("2026-11-23T09:00:00.000Z") });
    expect(counts.checks).toBe(0);
  });

  it("runs the first check when none has finished yet", async () => {
    const { handler, counts } = fixture({ latest: null, auth: "bearer" });
    const body = (await (
      await handler(request("GET", PERSONAL_SYSTEM_HEALTH_PATH, true))
    ).json()) as {
      report: SystemHealthReport;
    };
    expect(body.report.checkedAt).toBe("2026-11-23T09:05:00.000Z");
    expect(counts.checks).toBe(1);
  });

  it("checks now on a POST with a token", async () => {
    const { handler, counts } = fixture({
      latest: report("2026-11-23T09:00:00.000Z"),
      auth: "bearer",
    });
    const response = await handler(request("POST", PERSONAL_SYSTEM_HEALTH_CHECK_PATH, true));
    expect(response.status).toBe(200);
    expect(((await response.json()) as { report: SystemHealthReport }).report.checkedAt).toBe(
      "2026-11-23T09:05:00.000Z",
    );
    expect(counts.checks).toBe(1);
  });

  it("refuses anyone signed out, a POST without a token, and a session without read scope", async () => {
    const signedOut = fixture({ latest: null, auth: "missing" });
    expect((await signedOut.handler(request("GET", PERSONAL_SYSTEM_HEALTH_PATH))).status).toBe(401);
    // A cookie alone never starts a round, so another site cannot make a browser do it.
    const cookie = fixture({ latest: null, auth: "cookie" });
    expect((await cookie.handler(request("POST", PERSONAL_SYSTEM_HEALTH_CHECK_PATH))).status).toBe(
      401,
    );
    expect(cookie.counts.checks).toBe(0);
    const noScope = fixture({ latest: null, auth: "no-scope" });
    expect((await noScope.handler(request("GET", PERSONAL_SYSTEM_HEALTH_PATH))).status).toBe(403);
    expect(noScope.counts.checks).toBe(0);
    expect(signedOut.counts.checks).toBe(0);
  });
});
