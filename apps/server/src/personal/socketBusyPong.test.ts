// The /ws busy pong (1.67.73): while a big reply leaves the server, a pong goes out every
// 32 KB so the phone's OkHttp ping is answered even when its own pong is queued behind the
// download. Kept under src/personal so the server-tests gate runs it.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

import { splitSocketFrame } from "@t3tools/shared/socketFrameParts";

import { BUSY_PONG_EVERY_BYTES, pongWhileBusy, socketFrameWrapper } from "../socketFrames.ts";
import { SERVER_PERF_OFF_ENV } from "./perfFlags.ts";

const PONG = "<pong>";

// One in-memory socket: what reaches the wire, data and pongs, in the order written.
const recorder = () => {
  const wire: Array<string | Uint8Array> = [];
  const socket = Socket.make({
    reader: Effect.succeed({ upgrade: () => Effect.void, pull: Effect.never }),
    writer: Effect.succeed({
      write: (chunk) =>
        Effect.sync(() => {
          wire.push(Socket.isCloseEvent(chunk) ? "<close>" : chunk);
        }),
      writeAll: (chunks) => Effect.sync(() => void wire.push(...chunks)),
    }),
  });
  return { socket, wire, sendPong: () => void wire.push(PONG) };
};

const kb = (n: number, fill = "a") => fill.repeat(n * 1024);

describe("pongWhileBusy", () => {
  it.effect("sends nothing extra for small replies", () =>
    Effect.gen(function* () {
      const r = recorder();
      const writer = yield* pongWhileBusy(r.socket, r.sendPong).writer;
      yield* writer.write('{"_tag":"Pong"}');
      yield* writer.write(kb(4));
      yield* writer.write(new Uint8Array(1024));
      expect(r.wire.filter((c) => c === PONG)).toHaveLength(0);
      expect(r.wire).toHaveLength(3);
    }),
  );

  it.effect("slips a pong between frames once 32 KB has gone out, never inside one", () =>
    Effect.gen(function* () {
      const r = recorder();
      const writer = yield* pongWhileBusy(r.socket, r.sendPong).writer;
      const reply = kb(400, "x");
      const parts = splitSocketFrame(reply);
      yield* writer.writeAll(parts);
      const data = r.wire.filter((c) => c !== PONG);
      // Every part arrives whole and in order; pongs only sit between them.
      expect(data).toEqual(parts);
      // Parts are 48 KB, over the 32 KB mark, so a pong goes before every part but the first.
      expect(parts[0].length).toBeGreaterThan(BUSY_PONG_EVERY_BYTES);
      expect(r.wire.filter((c) => c === PONG)).toHaveLength(parts.length - 1);
      expect(r.wire[0]).not.toBe(PONG);
      // No two pongs in a row: at most one per stretch of data.
      for (let i = 1; i < r.wire.length; i += 1) {
        expect(r.wire[i] === PONG && r.wire[i - 1] === PONG).toBe(false);
      }
    }),
  );

  it.effect("counts bytes across single writes too", () =>
    Effect.gen(function* () {
      const r = recorder();
      const writer = yield* pongWhileBusy(r.socket, r.sendPong, 10).writer;
      for (const chunk of ["12345", "67890", "abc", "defghijk", "z"]) yield* writer.write(chunk);
      // 10 bytes out after "67890", 21 after "defghijk": a pong before "abc" and before "z".
      expect(r.wire).toEqual(["12345", "67890", PONG, "abc", "defghijk", PONG, "z"]);
    }),
  );

  it.effect("never pongs after the socket was closed", () =>
    Effect.gen(function* () {
      const r = recorder();
      const writer = yield* pongWhileBusy(r.socket, r.sendPong, 4).writer;
      yield* writer.write("aaaaaa");
      yield* writer.write(new Socket.CloseEvent(1000, "bye"));
      yield* writer.write("bbbbbb");
      yield* writer.write("cccccc");
      expect(r.wire).toEqual(["aaaaaa", "<close>", "bbbbbb", "cccccc"]);
    }),
  );
});

describe("socketFrameWrapper busy pong", () => {
  // 300 KB that deflate cannot shrink much: pongs follow what goes on the wire.
  const reply = NodeCrypto.randomBytes(225 * 1024).toString("base64");
  const sendAndCount = (query: string, env: Record<string, string> = {}) =>
    Effect.gen(function* () {
      const r = recorder();
      const wrap = socketFrameWrapper(new URLSearchParams(query), env, r.sendPong);
      if (wrap === null) return { pongs: 0, wrapped: false };
      const writer = yield* wrap(r.socket).writer;
      yield* writer.write(reply);
      return { pongs: r.wire.filter((c) => c === PONG).length, wrapped: true };
    });

  it.effect("only for phone sockets (frameParts), and PB_PERF_OFF turns it off", () =>
    Effect.gen(function* () {
      expect((yield* sendAndCount("frameParts=1")).pongs).toBeGreaterThanOrEqual(6);
      expect((yield* sendAndCount("frameParts=1&frameDeflate=1")).pongs).toBeGreaterThanOrEqual(4);
      // A deflate-only (web) socket and a plain socket never get one.
      expect((yield* sendAndCount("frameDeflate=1")).pongs).toBe(0);
      expect(yield* sendAndCount("")).toEqual({ pongs: 0, wrapped: false });
      expect(
        (yield* sendAndCount("frameParts=1", { [SERVER_PERF_OFF_ENV]: "socket-busy-pong" })).pongs,
      ).toBe(0);
    }),
  );

  it.effect("keeps the old wrapper when no pong sender is given", () =>
    Effect.gen(function* () {
      const r = recorder();
      const writer = yield* socketFrameWrapper(new URLSearchParams("frameParts=1"), {})!(r.socket)
        .writer;
      yield* writer.write(kb(300, "y"));
      expect(r.wire.length).toBeGreaterThan(5);
    }),
  );
});
