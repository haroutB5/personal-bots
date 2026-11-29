import * as NodeZlib from "node:zlib";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

import {
  deflateLargeSocketFrames,
  deflateSocketFrame,
  inflateSocketFrame,
  inflateSocketFrames,
} from "./socketFrameDeflate.ts";
import { joinSocketFrameParts, splitLargeSocketFrames } from "./socketFrameParts.ts";

const deflate = (text: string) => NodeZlib.deflateRawSync(Buffer.from(text, "utf8"));
const inflate = (bytes: Uint8Array) => NodeZlib.inflateRawSync(bytes).toString("utf8");

const configLike = (rows: number) =>
  JSON.stringify({
    _tag: "Exit",
    requestId: "7",
    exit: {
      _tag: "Success",
      value: Array.from({ length: rows }, (_, index) => ({
        command: `thread.jump.${index % 9}`,
        key: `mod+${index % 9}`,
        when: "!terminalFocus && !composerFocus — ünïcödé 🚀",
      })),
    },
  });

// One in-memory socket: what the wrapped writer sends is recorded and what is queued is pulled.
const memorySocket = (incoming: ReadonlyArray<string | Uint8Array>) => {
  const written: Array<string | Uint8Array> = [];
  const socket = Socket.make({
    reader: Effect.succeed({
      upgrade: () => Effect.void,
      pull: Effect.sync(() => {
        const [first, ...rest] = incoming;
        if (first === undefined) throw new Error("nothing queued");
        return [first, ...rest] as const;
      }),
    }),
    writer: Effect.succeed({
      write: (chunk) =>
        Effect.sync(() => {
          if (typeof chunk === "string" || chunk instanceof Uint8Array) written.push(chunk);
        }),
      writeAll: (chunks) => Effect.sync(() => void written.push(...chunks)),
    }),
  });
  return { socket, written };
};

describe("socketFrameDeflate", () => {
  it("deflates a large frame into a smaller binary frame that inflates back exactly", () => {
    const frame = configLike(400);
    const packed = deflateSocketFrame(frame, deflate);
    expect(packed).toBeInstanceOf(Uint8Array);
    expect((packed as Uint8Array)[0]).toBe(1);
    expect((packed as Uint8Array).length).toBeLessThan(Buffer.byteLength(frame) / 5);
    expect(inflateSocketFrame(packed, inflate)).toBe(frame);
  });

  it("keeps small frames and frames deflate cannot shrink as text", () => {
    const small = '{"_tag":"Pong"}';
    expect(deflateSocketFrame(small, deflate)).toBe(small);
    // Under 1024 chars it stays text even though deflate would shrink it well.
    const compressible = JSON.stringify({ _tag: "Chunk", values: "ab".repeat(480) });
    expect(compressible.length).toBeLessThan(1024);
    expect(deflate(compressible).length).toBeLessThan(compressible.length / 10);
    expect(deflateSocketFrame(compressible, deflate)).toBe(compressible);
    const atFloor = "x".repeat(1024);
    expect(deflateSocketFrame(atFloor, deflate)).toBeInstanceOf(Uint8Array);
    const noise = JSON.stringify(
      Array.from({ length: 300 }, (_, index) => ((index * 2654435761) >>> 0).toString(36)),
    );
    expect(deflateSocketFrame(noise, () => new Uint8Array(noise.length - 1))).toBe(noise);
    expect(
      deflateSocketFrame(noise, () => {
        throw new Error("zlib down");
      }),
    ).toBe(noise);
  });

  it("passes text, other binary frames and corrupt deflated frames through untouched", () => {
    const other = new Uint8Array([7, 1, 2]);
    const corrupt = new Uint8Array([1, 0xff, 0xff, 0xff]);
    expect(inflateSocketFrame("plain", inflate)).toBe("plain");
    expect(inflateSocketFrame(other, inflate)).toBe(other);
    expect(inflateSocketFrame(new Uint8Array(0), inflate)).toEqual(new Uint8Array(0));
    expect(inflateSocketFrame(corrupt, inflate)).toBe(corrupt);
  });

  it.effect("the server wrapper deflates large writes and the client wrapper restores them", () =>
    Effect.gen(function* () {
      const large = configLike(200);
      const server = memorySocket([]);
      const writer = yield* deflateLargeSocketFrames(server.socket, deflate).writer;
      yield* writer.write('{"_tag":"Pong"}');
      yield* writer.write(large);
      yield* writer.writeAll([large, "small"]);
      expect(server.written.map((frame) => typeof frame)).toEqual([
        "string",
        "object",
        "object",
        "string",
      ]);

      const client = memorySocket(server.written);
      const reader = yield* inflateSocketFrames(client.socket, inflate).reader;
      expect(yield* reader.pull).toEqual(['{"_tag":"Pong"}', large, large, "small"]);
    }).pipe(Effect.scoped),
  );

  it.effect("composes with frame parts: each part is deflated and joined back whole", () =>
    Effect.gen(function* () {
      const huge = configLike(3000);
      expect(huge.length).toBeGreaterThan(200_000);
      const server = memorySocket([]);
      const writer = yield* splitLargeSocketFrames(deflateLargeSocketFrames(server.socket, deflate))
        .writer;
      yield* writer.write(huge);
      expect(server.written.length).toBeGreaterThan(1);
      expect(server.written.every((frame) => frame instanceof Uint8Array)).toBe(true);

      const client = memorySocket(server.written);
      const reader = yield* joinSocketFrameParts(inflateSocketFrames(client.socket, inflate))
        .reader;
      const frames = yield* reader.pull;
      expect(frames.at(-1)).toBe(huge);
    }).pipe(Effect.scoped),
  );
});
