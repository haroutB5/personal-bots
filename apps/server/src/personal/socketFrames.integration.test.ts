// /ws frames end to end for the phone (frameParts, frameDeflate). Kept under src/personal so
// the server-tests gate runs it.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { AuthStandardClientScopes, ORCHESTRATION_PROTOCOL_QUERY_PARAM } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpServer } from "effect/http";

import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { layerMakeServer } from "../server.ts";
import { SERVER_PERF_OFF_ENV } from "./perfFlags.ts";
import { inflateSocketFrame } from "@t3tools/shared/socketFrameDeflate";
import * as NodeDiagnosticsChannel from "node:diagnostics_channel";
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";

const configWith = (keybindings?: string) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      if (keybindings !== undefined) {
        yield* Effect.sync(() => NodeFS.writeFileSync(config.keybindingsConfigPath, keybindings));
      }
      return {
        ...config,
        mode: "web" as const,
        startupPresentation: "headless" as const,
        noBrowser: true,
        host: "127.0.0.1",
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-frames-integration-" })),
  );

const serverWith = (keybindings?: string) =>
  layerMakeServer.pipe(
    Layer.provide(configWith(keybindings)),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
const layerTestServer = serverWith();
// The default config is about 47 KB since 1.68.0, under one 48 KB part, so the busy-pong
// server saves enough keybindings to send its config in several parts on any machine.
const layerBigConfigServer = serverWith(
  JSON.stringify(
    Array.from({ length: 400 }, (_, index) => ({
      key: "mod+j",
      command: "terminal.toggle",
      when: `terminalFocus && !busyPongFiller${index}`,
    })),
  ),
);

type Reply = {
  readonly binary: boolean;
  readonly wireBytes: number;
  readonly frames: number;
  readonly json: string;
};

const GET_CONFIG = JSON.stringify({
  _tag: "Request",
  id: 21,
  tag: "server.getConfig",
  payload: {},
  headers: [],
});
const PING = JSON.stringify({ _tag: "Ping" });

// Sends one message over a fresh socket, as the phone does, and resolves with the first
// frame whose text includes `answer` (the getConfig Exit, or the Pong).
const askOnce = (url: string, message: string, answer: string) =>
  Effect.promise(
    (signal) =>
      new Promise<Reply>((resolve, reject) => {
        const socket = new WebSocket(url);
        socket.binaryType = "arraybuffer";
        // The timeout below interrupts this promise; the socket closes with it.
        signal.addEventListener("abort", () => socket.close());
        // With frameParts, every part but the last starts with a record separator.
        let pending = "";
        let binary = false;
        let wireBytes = 0;
        let frames = 0;
        socket.addEventListener("open", () => socket.send(message));
        socket.addEventListener("message", (event) => {
          const raw: unknown = event.data;
          const frame = typeof raw === "string" ? raw : new Uint8Array(raw as ArrayBuffer);
          const text = inflateSocketFrame(frame, (bytes) =>
            NodeZlib.inflateRawSync(bytes).toString("utf8"),
          );
          if (typeof text !== "string") return;
          binary ||= typeof raw !== "string";
          wireBytes += typeof raw === "string" ? Buffer.byteLength(raw) : frame.length;
          frames += 1;
          if (text.startsWith("\u001e")) {
            pending += text.slice(1);
            return;
          }
          const whole = pending + text;
          pending = "";
          if (!whole.includes(answer)) {
            binary = false;
            wireBytes = 0;
            frames = 0;
            return;
          }
          socket.close();
          resolve({ binary, wireBytes, frames, json: whole });
        });
        socket.addEventListener("error", () => reject(new Error("socket error")));
      }),
  ).pipe(Effect.timeout("20 seconds"));
const getConfigOnce = (url: string) => askOnce(url, GET_CONFIG, '"_tag":"Exit"');

it.live(
  "frameDeflate: /ws deflates only large frames, only for clients that ask, and the switch turns it off",
  () =>
    Effect.gen(function* () {
      const services = yield* Layer.build(layerTestServer);
      const origin = HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address);
      const sessions = Context.get(services, SessionStore.SessionStore);
      const wsOrigin = origin.replace(/^http/, "ws");
      const phone = yield* sessions.issue({
        method: "bearer-access-token",
        subject: "one-time-token",
        scopes: AuthStandardClientScopes,
        ttl: Duration.days(1),
        renewal: "sliding",
        client: { label: "frames-phone", deviceType: "mobile", os: "android" },
      });
      const socketUrl = (extra: string) =>
        Effect.gen(function* () {
          const ticket = yield* sessions.issueWebSocketToken(phone.sessionId, { audience: "rpc" });
          return `${wsOrigin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=2&wsTicket=${encodeURIComponent(ticket.token)}${extra}`;
        });

      // An old phone never sends frameDeflate, so it must keep getting plain text frames.
      const plain = yield* getConfigOnce(yield* socketUrl(""));
      const oldPhoneWithParts = yield* getConfigOnce(yield* socketUrl("&frameParts=1"));
      const deflated = yield* getConfigOnce(yield* socketUrl("&frameDeflate=1"));
      const deflatedWithParts = yield* getConfigOnce(
        yield* socketUrl("&frameParts=1&frameDeflate=1"),
      );
      // A small frame gains nothing from deflate, so it stays text even when the phone asks.
      const pong = yield* askOnce(yield* socketUrl("&frameDeflate=1"), PING, '"_tag":"Pong"');
      const previous = process.env[SERVER_PERF_OFF_ENV];
      process.env[SERVER_PERF_OFF_ENV] = "socket-deflate";
      const switchedOff = yield* getConfigOnce(yield* socketUrl("&frameDeflate=1")).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (previous === undefined) delete process.env[SERVER_PERF_OFF_ENV];
            else process.env[SERVER_PERF_OFF_ENV] = previous;
          }),
        ),
      );

      expect(plain.binary).toBe(false);
      expect(JSON.parse(plain.json)).toMatchObject({ _tag: "Exit", requestId: 21 });
      expect(oldPhoneWithParts.binary).toBe(false);
      expect(switchedOff.binary).toBe(false);
      expect(pong).toEqual({ binary: false, wireBytes: 15, frames: 1, json: '{"_tag":"Pong"}' });
      expect(deflated.binary).toBe(true);
      expect(deflatedWithParts.binary).toBe(true);
      // Provider and usage timestamps move between calls; the rest of the config does not.
      const config = (reply: Reply) =>
        (JSON.parse(reply.json) as { exit: { value: Record<string, unknown> } }).exit.value;
      expect(Object.keys(config(deflated))).toEqual(Object.keys(config(plain)));
      expect(config(deflated).keybindings).toEqual(config(plain).keybindings);
      expect(config(deflated).settings).toEqual(config(plain).settings);
      expect(Object.keys(config(deflatedWithParts))).toEqual(Object.keys(config(plain)));
      // Each call reads the providers' state at that moment, so compare a reply with itself.
      expect(deflated.wireBytes).toBeLessThan(Buffer.byteLength(deflated.json) / 3);
      expect(plain.wireBytes).toBe(Buffer.byteLength(plain.json));
    }).pipe(Effect.scoped, Effect.provide(NetService.layer)),
);

it.live(
  "busy pong: a phone socket hears a pong between the parts of a big reply, and the frames stay whole (1.67.73)",
  () =>
    Effect.gen(function* () {
      const services = yield* Layer.build(layerBigConfigServer);
      const origin = HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address);
      const sessions = Context.get(services, SessionStore.SessionStore);
      const wsOrigin = origin.replace(/^http/, "ws");
      const phone = yield* sessions.issue({
        method: "bearer-access-token",
        subject: "one-time-token",
        scopes: AuthStandardClientScopes,
        ttl: Duration.days(1),
        renewal: "sliding",
        client: { label: "frames-phone", deviceType: "mobile", os: "android" },
      });
      const socketUrl = (extra: string) =>
        Effect.gen(function* () {
          const ticket = yield* sessions.issueWebSocketToken(phone.sessionId, { audience: "rpc" });
          return `${wsOrigin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=2&wsTicket=${encodeURIComponent(ticket.token)}${extra}`;
        });
      // Node's WebSocket (undici) reports each pong it reads on this channel.
      let pongs = 0;
      const onPong = () => {
        pongs += 1;
      };
      NodeDiagnosticsChannel.subscribe("undici:websocket:pong", onPong);
      const counted = (extra: string) =>
        Effect.gen(function* () {
          pongs = 0;
          const reply = yield* getConfigOnce(yield* socketUrl(extra));
          return { reply, pongs };
        });
      const withParts = yield* counted("&frameParts=1").pipe(
        Effect.ensuring(
          Effect.sync(() => NodeDiagnosticsChannel.unsubscribe("undici:websocket:pong", onPong)),
        ),
      );
      NodeDiagnosticsChannel.subscribe("undici:websocket:pong", onPong);
      const noParts = yield* counted("");
      const previous = process.env[SERVER_PERF_OFF_ENV];
      process.env[SERVER_PERF_OFF_ENV] = "socket-busy-pong";
      const switchedOff = yield* counted("&frameParts=1").pipe(
        Effect.ensuring(
          Effect.sync(() => {
            NodeDiagnosticsChannel.unsubscribe("undici:websocket:pong", onPong);
            if (previous === undefined) delete process.env[SERVER_PERF_OFF_ENV];
            else process.env[SERVER_PERF_OFF_ENV] = previous;
          }),
        ),
      );

      // The config's size depends on the machine (97 KB to 167 KB seen), so the pongs are
      // counted against the parts that actually came: one between each two.
      const parts = withParts.reply.frames;
      expect(parts).toBeGreaterThanOrEqual(2);
      // The whole reply still reads back: every pong landed between two frames.
      expect(JSON.parse(withParts.reply.json)).toMatchObject({ _tag: "Exit", requestId: 21 });
      expect(withParts.pongs).toBeGreaterThanOrEqual(parts - 1);
      expect(noParts.pongs).toBe(0);
      expect(switchedOff.pongs).toBe(0);
      expect(JSON.parse(switchedOff.reply.json)).toMatchObject({ _tag: "Exit", requestId: 21 });
    }).pipe(Effect.scoped, Effect.provide(NetService.layer)),
);
