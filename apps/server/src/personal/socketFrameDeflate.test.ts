// The phone's socket frames, both ends: packages/shared's deflate and parts, and the server's
// wrapper. Kept under src/personal so the server-tests gate runs it (no gate runs the shared
// package's own tests); the import graph selects it when either side changes.
import * as NodeZlib from "node:zlib";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

import {
  deflateLargeSocketFrames,
  deflateSocketFrame,
  inflateSocketFrame,
  inflateSocketFrames,
} from "@t3tools/shared/socketFrameDeflate";
import { joinSocketFrameParts, splitLargeSocketFrames } from "@t3tools/shared/socketFrameParts";

import {
  DEFLATE_OFF_LOOP_MIN_CHARS,
  deflateLargeSocketFramesOffLoop,
  socketFrameWrapper,
} from "../socketFrames.ts";
import { SERVER_PERF_OFF_ENV } from "./perfFlags.ts";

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

/** Whether the event loop got a turn (a setImmediate ran) while `effect` was running. */
const loopTurnedDuring = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    let turned = false;
    const handle = setImmediate(() => {
      turned = true;
    });
    yield* effect;
    clearImmediate(handle);
    return turned;
  });

/** Every frame the client side reads back from what the server wrote, inflated and joined. */
const readBack = (written: ReadonlyArray<string | Uint8Array>) =>
  Effect.gen(function* () {
    const client = memorySocket(written);
    const reader = yield* joinSocketFrameParts(inflateSocketFrames(client.socket, inflate)).reader;
    return (yield* reader.pull).filter((frame) => frame !== '{"_tag":"Pong"}');
  });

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

describe("socketFrames: large frames deflated off the event loop", () => {
  it.live("the loop keeps turning while a big frame is compressed, and it reads back exactly", () =>
    Effect.gen(function* () {
      const huge = configLike(12_000);
      expect(huge.length).toBeGreaterThan(1_000_000);
      const offLoop = memorySocket([]);
      const offWriter = yield* deflateLargeSocketFramesOffLoop(offLoop.socket).writer;
      expect(yield* loopTurnedDuring(offWriter.write(huge))).toBe(true);
      expect(yield* readBack(offLoop.written)).toEqual([huge]);
      // The event-loop wrapper holds the loop for the whole frame.
      const onLoop = memorySocket([]);
      const onWriter = yield* deflateLargeSocketFrames(onLoop.socket, deflate).writer;
      expect(yield* loopTurnedDuring(onWriter.write(huge))).toBe(false);
      // Both send the same bytes.
      expect(offLoop.written).toEqual(onLoop.written);
    }).pipe(Effect.scoped),
  );

  it.live(
    "packs every frame as the event-loop wrapper does: small, mid, large, incompressible",
    () =>
      Effect.gen(function* () {
        // Text deflate cannot shrink below its length in characters: kept as text.
        let seed = 2_463_534_242;
        const noise = Array.from({ length: DEFLATE_OFF_LOOP_MIN_CHARS + 100 }, () => {
          seed ^= seed << 13;
          seed ^= seed >>> 17;
          seed ^= seed << 5;
          return String.fromCharCode(0x4e00 + ((seed >>> 0) % 20_000));
        }).join("");
        const frames = [
          '{"_tag":"Pong"}',
          configLike(20),
          configLike(400),
          "y".repeat(DEFLATE_OFF_LOOP_MIN_CHARS),
          noise,
        ];
        expect(frames[2]!.length).toBeGreaterThan(DEFLATE_OFF_LOOP_MIN_CHARS);
        const offLoop = memorySocket([]);
        const onLoop = memorySocket([]);
        const offWriter = yield* deflateLargeSocketFramesOffLoop(offLoop.socket).writer;
        const onWriter = yield* deflateLargeSocketFrames(onLoop.socket, deflate).writer;
        for (const frame of frames) {
          yield* offWriter.write(frame);
          yield* onWriter.write(frame);
        }
        yield* offWriter.writeAll([frames[1]!, frames[2]!, frames[3]!]);
        yield* onWriter.writeAll([frames[1]!, frames[2]!, frames[3]!]);
        expect(offLoop.written).toEqual(onLoop.written);
        expect(offLoop.written.map((frame) => typeof frame)).toEqual([
          "string",
          "object",
          "object",
          "object",
          "string",
          "object",
          "object",
          "object",
        ]);
      }).pipe(Effect.scoped),
  );

  it.live("a small frame written while a big one is compressed still goes after it", () =>
    Effect.gen(function* () {
      const big = configLike(2_000);
      const server = memorySocket([]);
      const writer = yield* deflateLargeSocketFramesOffLoop(server.socket).writer;
      yield* Effect.all([writer.write(big), writer.write("small"), writer.write(big)], {
        concurrency: "unbounded",
      });
      expect(server.written.map((frame) => typeof frame)).toEqual(["object", "string", "object"]);
      expect(yield* readBack(server.written)).toEqual([big, "small", big]);
    }).pipe(Effect.scoped),
  );

  it.live("nothing lands between the parts of a split frame, whatever else is written", () =>
    Effect.gen(function* () {
      const huge = configLike(6_000);
      const server = memorySocket([]);
      const writer = yield* splitLargeSocketFrames(deflateLargeSocketFramesOffLoop(server.socket))
        .writer;
      yield* Effect.all(
        [writer.write(huge), writer.write("between?"), writer.writeAll([huge, "after"])],
        { concurrency: "unbounded" },
      );
      expect(server.written.length).toBeGreaterThan(10);
      expect(yield* readBack(server.written)).toEqual([huge, "between?", huge, "after"]);
    }).pipe(Effect.scoped),
  );

  it.live("socketFrameWrapper deflates off the loop unless PB_PERF_OFF names it", () =>
    Effect.gen(function* () {
      const huge = configLike(12_000);
      const params = new URLSearchParams("frameParts=1&frameDeflate=1");
      const turned = (env: Record<string, string>) =>
        Effect.gen(function* () {
          const server = memorySocket([]);
          const wrap = socketFrameWrapper(params, env)!;
          const writer = yield* wrap(server.socket).writer;
          const loop = yield* loopTurnedDuring(writer.write(huge));
          expect(yield* readBack(server.written)).toEqual([huge]);
          return loop;
        });
      expect(yield* turned({})).toBe(true);
      expect(yield* turned({ [SERVER_PERF_OFF_ENV]: "socket-deflate-off-loop" })).toBe(false);
    }).pipe(Effect.scoped),
  );
});
