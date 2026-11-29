import * as NodeZlib from "node:zlib";

import {
  SOCKET_FRAME_DEFLATE_QUERY_PARAM,
  deflateLargeSocketFrames,
  deflateSocketFrame,
  type DeflateFrameText,
} from "@t3tools/shared/socketFrameDeflate";
import {
  SOCKET_FRAME_PARTS_QUERY_PARAM,
  splitLargeSocketFrames,
} from "@t3tools/shared/socketFrameParts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";

import { serverPerfOptimizationOn } from "./personal/perfFlags.ts";

const deflateFrameText: DeflateFrameText = (text) =>
  NodeZlib.deflateRawSync(Buffer.from(text, "utf8"));

/**
 * From this size a frame is deflated on zlib's thread pool instead of the event loop, so a
 * big snapshot does not hold up every other socket and request while it is compressed.
 */
export const DEFLATE_OFF_LOOP_MIN_CHARS = 32 * 1024;
/** Parts of one split frame deflated at once (libuv's pool has four threads by default). */
const OFF_LOOP_CONCURRENCY = 4;

const deflateOffLoop = (text: string): Effect.Effect<Uint8Array, Error> =>
  Effect.callback<Uint8Array, Error>((resume) => {
    NodeZlib.deflateRaw(Buffer.from(text, "utf8"), (error, body) => {
      resume(error === null ? Effect.succeed(body) : Effect.fail(error));
    });
  });

type Chunk = string | Uint8Array;

/**
 * deflateLargeSocketFrames with the large frames deflated off the event loop. Writes still
 * leave in the order they were asked for, one at a time: a frame being deflated is never
 * overtaken by a later one, and nothing lands between the parts of a split frame.
 */
export function deflateLargeSocketFramesOffLoop(
  socket: Socket.Socket,
  minChars = DEFLATE_OFF_LOOP_MIN_CHARS,
): Socket.Socket {
  const inOrder = Semaphore.makeUnsafe(1);
  const isLarge = (chunk: Chunk): chunk is string =>
    typeof chunk === "string" && chunk.length >= minChars;
  const packNow = (chunk: Chunk): Chunk =>
    typeof chunk === "string" ? deflateSocketFrame(chunk, deflateFrameText) : chunk;
  // The same packing (marker byte, kept as text when deflate saves nothing or fails).
  const pack = (chunk: Chunk): Effect.Effect<Chunk> =>
    isLarge(chunk)
      ? Effect.match(deflateOffLoop(chunk), {
          onFailure: () => chunk,
          onSuccess: (body) => deflateSocketFrame(chunk, () => body),
        })
      : Effect.succeed(packNow(chunk));
  return Socket.make({
    reader: socket.reader,
    writer: Effect.map(socket.writer, (writer) => ({
      write: (chunk) =>
        inOrder.withPermits(1)(
          typeof chunk === "string" || chunk instanceof Uint8Array
            ? Effect.flatMap(pack(chunk), (packed) => writer.write(packed))
            : writer.write(chunk),
        ),
      writeAll: (chunks) =>
        inOrder.withPermits(1)(
          chunks.some(isLarge)
            ? Effect.flatMap(
                Effect.forEach(chunks, pack, { concurrency: OFF_LOOP_CONCURRENCY }),
                (packed) =>
                  Arr.isReadonlyArrayNonEmpty(packed) ? writer.writeAll(packed) : Effect.void,
              )
            : writer.writeAll(Arr.map(chunks, packNow)),
        ),
    })),
  });
}

/**
 * What the /ws socket's frames go through, from the client's query: parts first, then
 * each part deflated, so the client inflates before it joins. `null` keeps the socket as is.
 */
export function socketFrameWrapper(
  params: URLSearchParams,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ((socket: Socket.Socket) => Socket.Socket) | null {
  const split = params.has(SOCKET_FRAME_PARTS_QUERY_PARAM);
  const deflate =
    params.has(SOCKET_FRAME_DEFLATE_QUERY_PARAM) && serverPerfOptimizationOn("socket-deflate", env);
  if (!split && !deflate) return null;
  const offLoop = serverPerfOptimizationOn("socket-deflate-off-loop", env);
  return (socket) => {
    const deflated = !deflate
      ? socket
      : offLoop
        ? deflateLargeSocketFramesOffLoop(socket)
        : deflateLargeSocketFrames(socket, deflateFrameText);
    return split ? splitLargeSocketFrames(deflated) : deflated;
  };
}
