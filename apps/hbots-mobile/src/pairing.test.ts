import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { AuthPhoneClientScopes } from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";

import { createDpopProof } from "./dpop";
import { classifyFailure, DpopRequiredError } from "./failure";
import { failureFor } from "./onboarding/model";
import { decodeTicket, inspectServer, openSocketUrl, pair } from "./pairing";
import { resetPerfOffForTest, setPerfOff } from "./perfFlags";
import type { StoredSession } from "./session";

vi.mock("./dpop", () => ({
  createDpopProof: vi.fn(async () => ({ proof: "test-proof", thumbprint: "test-thumbprint" })),
  loadOrCreateDpopKey: async () => ({
    privateJwk: {},
    publicJwk: {},
    thumbprint: "test-thumbprint",
  }),
}));

const BASE = "https://relay.example.test/";

const DESCRIPTOR = {
  environmentId: "env-1",
  label: "Harout's laptop",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.42",
  capabilities: { repositoryIdentity: true },
};

const TOKEN = {
  access_token: "tok-1",
  issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
  token_type: "DPoP",
  expires_in: 2_592_000,
  scope: "ws",
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function routeFetch(routes: Record<string, () => Response>) {
  const fetchSpy = vi.fn(async (url: URL | string, _init?: RequestInit) => {
    const handler = routes[new URL(String(url)).pathname];
    if (handler === undefined) {
      throw new Error(`unexpected request ${String(url)}`);
    }
    return handler();
  });
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}

const STORED: StoredSession = {
  environmentId: "env-1",
  label: "Harout's laptop",
  httpBaseUrl: BASE,
  wsBaseUrl: "wss://relay.example.test/",
  accessToken: "tok-1",
  scope: "ws",
  expiresAt: 1,
  pairedAt: 1,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("decodeTicket", () => {
  it("accepts the ticket response the server sends, expiresAt included as an ISO string", () => {
    const wire = JSON.parse(
      '{"ticket":"abc123","expiresAt":"2026-11-01T16:40:00.000Z"}',
    ) as unknown;
    expect(Redacted.value(decodeTicket(wire).ticket)).toBe("abc123");
  });

  it("rejects an empty ticket", () => {
    expect(() => decodeTicket({ ticket: "  ", expiresAt: "2026-11-01T16:40:00.000Z" })).toThrow();
  });
});

describe("pair", () => {
  it("sends the phone proof and device label, then stores a bound session", async () => {
    const fetchSpy = routeFetch({
      "/.well-known/t3/environment": () => json(200, DESCRIPTOR),
      "/oauth/token": () => json(200, TOKEN),
    });
    const session = await pair(
      {
        httpBaseUrl: BASE,
        wsBaseUrl: "wss://relay.example.test/",
        credential: "one-time",
      },
      "Find X9 Pro",
    );
    expect(session).toMatchObject({
      environmentId: "env-1",
      label: "Harout's laptop",
      deviceLabel: "Find X9 Pro",
      accessToken: "tok-1",
      authMethod: "dpop",
      httpBaseUrl: BASE,
    });
    const exchange = fetchSpy.mock.calls.find(([target]) =>
      String(target).endsWith("/oauth/token"),
    );
    expect(exchange?.[1]?.headers).toMatchObject({ dpop: "test-proof" });
    const exchangeBody = new URLSearchParams(String(exchange?.[1]?.body));
    expect(exchangeBody.get("client_label")).toBe("Find X9 Pro");
    expect(exchangeBody.get("client_device_type")).toBe("mobile");
    expect(exchangeBody.get("scope")).toBe(AuthPhoneClientScopes.join(" "));
  });

  it("refuses a Bearer answer and revokes that session", async () => {
    const fetchSpy = routeFetch({
      "/.well-known/t3/environment": () => json(200, DESCRIPTOR),
      "/oauth/token": () => json(200, { ...TOKEN, token_type: "Bearer" }),
      "/api/auth/session/revoke": () => json(200, { revoked: true }),
    });
    const failure = await pair(
      {
        httpBaseUrl: BASE,
        wsBaseUrl: "wss://relay.example.test/",
        credential: "one-time",
      },
      "Find X9 Pro",
    ).catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(DpopRequiredError);
    expect(failureFor(failure)).toBe("not-secure");

    const revoke = fetchSpy.mock.calls.find(([target]) =>
      String(target).endsWith("/api/auth/session/revoke"),
    );
    expect(revoke?.[1]?.method).toBe("POST");
    expect(revoke?.[1]?.headers).toMatchObject({ authorization: "Bearer tok-1" });
  });

  it("reports a spent link as signed out", async () => {
    routeFetch({
      "/.well-known/t3/environment": () => json(200, DESCRIPTOR),
      "/oauth/token": () => json(401, { code: "auth_invalid" }),
    });
    const failure = await pair(
      {
        httpBaseUrl: BASE,
        wsBaseUrl: "wss://relay.example.test/",
        credential: "spent",
      },
      "Find X9 Pro",
    ).catch(classifyFailure);
    expect(failure).toEqual({ kind: "authDead", reason: "unauthorized" });
  });
});

describe("openSocketUrl", () => {
  const TICKET = { ticket: "tkt-1", expiresAt: "2026-11-01T16:40:00.000Z" };

  it("mints a fresh ticket on every call", async () => {
    const fetchSpy = routeFetch({
      "/.well-known/t3/environment": () => json(200, DESCRIPTOR),
      "/api/auth/websocket-ticket": () => json(200, TICKET),
    });
    const url = new URL(await openSocketUrl(STORED, "1.66.113"));
    await openSocketUrl(STORED, "1.66.113");
    expect(url.origin).toBe("wss://relay.example.test");
    expect(url.pathname).toBe("/ws");
    expect(url.searchParams.get("wsTicket")).toBe("tkt-1");
    expect(url.searchParams.get("frameDeflate")).toBe("1");
    const ticketCalls = fetchSpy.mock.calls.filter(([target]) =>
      String(target).endsWith("/api/auth/websocket-ticket"),
    );
    expect(ticketCalls).toHaveLength(2);
  });

  it("stops asking for deflated frames when the server turns android-socket-deflate off", async () => {
    routeFetch({
      "/.well-known/t3/environment": () => json(200, DESCRIPTOR),
      "/api/auth/websocket-ticket": () => json(200, TICKET),
    });
    setPerfOff(["android-socket-deflate"]);
    try {
      const url = new URL(await openSocketUrl(STORED, "1.67.71"));
      expect(url.searchParams.has("frameDeflate")).toBe(false);
      expect(url.searchParams.get("wsTicket")).toBe("tkt-1");
    } finally {
      resetPerfOffForTest();
    }
  });

  it("signs the ticket request for a DPoP-bound session with its token and a proof", async () => {
    vi.mocked(createDpopProof).mockClear();
    const fetchSpy = routeFetch({
      "/.well-known/t3/environment": () => json(200, DESCRIPTOR),
      "/api/auth/websocket-ticket": () => json(200, TICKET),
    });

    await openSocketUrl({ ...STORED, authMethod: "dpop" }, "1.66.113");

    const ticketCall = fetchSpy.mock.calls.find(([target]) =>
      String(target).endsWith("/api/auth/websocket-ticket"),
    );
    const init = ticketCall?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ authorization: "DPoP tok-1", dpop: "test-proof" });
    expect(createDpopProof).toHaveBeenCalledTimes(1);
    expect(createDpopProof).toHaveBeenCalledWith({
      method: "POST",
      url: "https://relay.example.test/api/auth/websocket-ticket",
      accessToken: "tok-1",
    });
  });

  it("keeps a bearer session on the plain bearer header with no proof", async () => {
    vi.mocked(createDpopProof).mockClear();
    const fetchSpy = routeFetch({
      "/.well-known/t3/environment": () => json(200, DESCRIPTOR),
      "/api/auth/websocket-ticket": () => json(200, TICKET),
    });

    await openSocketUrl(STORED, "1.66.113");

    const ticketCall = fetchSpy.mock.calls.find(([target]) =>
      String(target).endsWith("/api/auth/websocket-ticket"),
    );
    const ticketInit = ticketCall?.[1] as RequestInit | undefined;
    expect(ticketInit?.headers).toEqual({ authorization: "Bearer tok-1" });
    expect(createDpopProof).not.toHaveBeenCalled();
  });

  it("signs out when the address now belongs to a different server", async () => {
    routeFetch({
      "/.well-known/t3/environment": () => json(200, { ...DESCRIPTOR, environmentId: "env-2" }),
      "/api/auth/websocket-ticket": () => json(200, TICKET),
    });
    const failure = await openSocketUrl(STORED, "1.66.113").catch(classifyFailure);
    expect(failure).toEqual({ kind: "authDead", reason: "environment-mismatch" });
  });

  it("keeps the link when the descriptor is a Cloudflare error page", async () => {
    routeFetch({
      "/.well-known/t3/environment": () => new Response("<html>1033</html>", { status: 530 }),
      "/api/auth/websocket-ticket": () => json(200, TICKET),
    });
    const failure = await openSocketUrl(STORED, "1.66.113").catch(classifyFailure);
    expect(failure).toEqual({ kind: "unreachable" });
  });

  // The descriptor's answer is held back until `release`, and every request is logged in order.
  const heldDescriptor = (descriptor: unknown) => {
    const order: Array<string> = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL | string) => {
        const path = new URL(String(url)).pathname;
        order.push(path);
        if (path === "/.well-known/t3/environment") {
          await held;
          order.push("answered");
          return json(200, descriptor);
        }
        return json(200, TICKET);
      }),
    );
    return { order, release: () => release() };
  };

  it("asks for the ticket beside the environment check, and uses it once the check passed", async () => {
    const { order, release } = heldDescriptor(DESCRIPTOR);
    const opened = openSocketUrl(STORED, "1.67.71");
    await vi.waitFor(() =>
      expect(order).toEqual(["/.well-known/t3/environment", "/api/auth/websocket-ticket"]),
    );
    release();
    expect(new URL(await opened).searchParams.get("wsTicket")).toBe("tkt-1");
    expect(order).toEqual([
      "/.well-known/t3/environment",
      "/api/auth/websocket-ticket",
      "answered",
    ]);
  });

  it("never uses a ticket minted beside a check that finds another server", async () => {
    const { order, release } = heldDescriptor({ ...DESCRIPTOR, environmentId: "env-2" });
    const opened = openSocketUrl(STORED, "1.67.71").catch(classifyFailure);
    await vi.waitFor(() => expect(order).toHaveLength(2));
    release();
    expect(await opened).toEqual({ kind: "authDead", reason: "environment-mismatch" });
  });

  it("with android-parallel-socket-ticket off, asks for the ticket only after the check", async () => {
    setPerfOff(["android-parallel-socket-ticket"]);
    try {
      const { order, release } = heldDescriptor(DESCRIPTOR);
      const opened = openSocketUrl(STORED, "1.67.71");
      await vi.waitFor(() => expect(order).toEqual(["/.well-known/t3/environment"]));
      release();
      expect(new URL(await opened).searchParams.get("wsTicket")).toBe("tkt-1");
      expect(order).toEqual([
        "/.well-known/t3/environment",
        "answered",
        "/api/auth/websocket-ticket",
      ]);
    } finally {
      resetPerfOffForTest();
    }
  });
});

describe("inspectServer", () => {
  it("uses the hbots version from client-compat instead of the upstream descriptor version", async () => {
    routeFetch({
      "/.well-known/t3/environment": () => json(200, { ...DESCRIPTOR, serverVersion: "0.1.9" }),
      "/api/personal/client-compat": () => json(200, { serverVersion: "1.67.45", android: null }),
    });
    const identity = await inspectServer({
      httpBaseUrl: BASE,
      wsBaseUrl: "wss://relay.example.test/",
      credential: "one-time",
    });
    expect(identity.serverVersion).toBe("1.67.45");
  });

  it("falls back to the descriptor version when client-compat is unavailable", async () => {
    routeFetch({
      "/.well-known/t3/environment": () => json(200, { ...DESCRIPTOR, serverVersion: "0.1.9" }),
      "/api/personal/client-compat": () => new Response("Not Found", { status: 404 }),
    });
    const identity = await inspectServer({
      httpBaseUrl: BASE,
      wsBaseUrl: "wss://relay.example.test/",
      credential: "one-time",
    });
    expect(identity.serverVersion).toBe("0.1.9");
  });
});
