import {
  AuthAccessTokenResult,
  AuthPhoneClientScopes,
  AuthWebSocketTicketResult,
  ExecutionEnvironmentDescriptor,
  environmentShortId,
} from "@t3tools/contracts";
import { appendOrchestrationProtocol } from "@t3tools/client-runtime/connection";
import { SOCKET_FRAME_DEFLATE_QUERY_PARAM } from "@t3tools/shared/socketFrameDeflate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { authorizationHeaders } from "./authorizedRequest";
import { fetchCompat } from "./compat";
import { createDpopProof } from "./dpop";
import { assertSameEnvironment, DpopRequiredError } from "./failure";
import { requestJson } from "./http";
import { androidPerfOptimizationOn } from "./perfFlags";
import type { PairingTarget } from "./pairingLink";
import type { StoredSession } from "./session";
import { revokeRemoteSession } from "./signOut";

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
const decodeToken = Schema.decodeUnknownSync(AuthAccessTokenResult);
const WebSocketTicketWire = Schema.Struct({ ticket: AuthWebSocketTicketResult.fields.ticket });
export const decodeTicket = Schema.decodeUnknownSync(WebSocketTicketWire);

export interface ServerIdentity {
  readonly environmentId: string;
  readonly label: string;
  readonly host: string;
  readonly serverVersion: string;
  readonly shortId: string;
}

async function fetchDescriptor(
  httpBaseUrl: string,
  signal?: AbortSignal,
): Promise<ExecutionEnvironmentDescriptor> {
  const descriptor = await requestJson(
    "descriptor",
    new URL("/.well-known/t3/environment", httpBaseUrl),
    signal === undefined ? {} : { signal },
    5000,
  );
  return decodeDescriptor(descriptor);
}

function identityOf(
  descriptor: ExecutionEnvironmentDescriptor,
  httpBaseUrl: string,
  compatVersion: string | null = null,
): ServerIdentity {
  return {
    environmentId: descriptor.environmentId,
    label: descriptor.label,
    host: new URL(httpBaseUrl).host,
    serverVersion: compatVersion ?? descriptor.serverVersion,
    shortId: descriptor.shortId ?? environmentShortId(descriptor.environmentId),
  };
}

export async function inspectServer(target: PairingTarget): Promise<ServerIdentity> {
  const [descriptor, compat] = await Promise.all([
    fetchDescriptor(target.httpBaseUrl),
    fetchCompat(target.httpBaseUrl),
  ]);
  return identityOf(descriptor, target.httpBaseUrl, compat?.serverVersion ?? null);
}

export async function mintWebSocketTicket(
  session: StoredSession,
  signal?: AbortSignal,
): Promise<string> {
  const ticketUrl = new URL("/api/auth/websocket-ticket", session.httpBaseUrl);
  const ticket = await requestJson(
    "ticket",
    ticketUrl,
    {
      method: "POST",
      headers: await authorizationHeaders(session, "POST", ticketUrl.toString()),
      ...(signal === undefined ? {} : { signal }),
    },
    5000,
  );
  return Redacted.value(decodeTicket(ticket).ticket);
}

export async function openSocketUrl(
  session: StoredSession,
  clientAppVersion: string,
  signal?: AbortSignal,
): Promise<string> {
  const checked = fetchDescriptor(session.httpBaseUrl, signal).then((descriptor) =>
    assertSameEnvironment(session.environmentId, descriptor.environmentId),
  );
  let ticket: string;
  if (androidPerfOptimizationOn("android-parallel-socket-ticket")) {
    // Asked for beside the check, a round trip sooner on a slow link, and used only once the
    // check passed: a check that fails wins over the ticket. The launch's session renew sends
    // the same token without waiting on the check, so this sends it nowhere new.
    const [check, minted] = await Promise.allSettled([
      checked,
      mintWebSocketTicket(session, signal),
    ]);
    if (check.status === "rejected") throw check.reason;
    if (minted.status === "rejected") throw minted.reason;
    ticket = minted.value;
  } else {
    await checked;
    ticket = await mintWebSocketTicket(session, signal);
  }
  const socketUrl = new URL("/ws", session.wsBaseUrl);
  socketUrl.searchParams.set("wsTicket", ticket);
  socketUrl.searchParams.set("clientSurface", "mobile");
  socketUrl.searchParams.set("clientDeviceType", "phone");
  socketUrl.searchParams.set("clientOs", "android");
  socketUrl.searchParams.set("clientAppVersion", clientAppVersion);
  if (androidPerfOptimizationOn("android-socket-deflate")) {
    socketUrl.searchParams.set(SOCKET_FRAME_DEFLATE_QUERY_PARAM, "1");
  }
  return appendOrchestrationProtocol(socketUrl.toString());
}

export async function pair(target: PairingTarget, deviceLabel: string): Promise<StoredSession> {
  const descriptor = await fetchDescriptor(target.httpBaseUrl);
  const tokenUrl = new URL("/oauth/token", target.httpBaseUrl);
  const proof = await createDpopProof({ method: "POST", url: tokenUrl.toString() });
  const label = deviceLabel.trim();
  const token = decodeToken(
    await requestJson("pair", tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", dpop: proof.proof },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: target.credential,
        subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        scope: AuthPhoneClientScopes.join(" "),
        client_label: label,
        client_device_type: "mobile",
        client_os: "android",
      }).toString(),
    }),
  );
  const now = Date.now();
  const issued: StoredSession = {
    environmentId: descriptor.environmentId,
    label: descriptor.label,
    deviceLabel: label,
    httpBaseUrl: target.httpBaseUrl,
    wsBaseUrl: target.wsBaseUrl,
    accessToken: token.access_token,
    authMethod: token.token_type === "DPoP" ? "dpop" : "bearer",
    scope: token.scope,
    expiresAt: now + token.expires_in * 1000,
    pairedAt: now,
  };
  if (token.token_type !== "DPoP") {
    await revokeRemoteSession(issued);
    throw new DpopRequiredError();
  }
  return issued;
}
