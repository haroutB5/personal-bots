import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

// Old clients omit this; old servers ignore it and send text frames as before.
export const SOCKET_FRAME_DEFLATE_QUERY_PARAM = "frameDeflate";

// Cloudflare drops Sec-WebSocket-Extensions from the upgrade, so permessage-deflate is
// never agreed through the tunnel and JSON crosses it uncompressed. Smaller frames gain little.
const DEFLATE_MIN_CHARS = 1024;

// The JSON serialisation only writes text frames, so a binary frame starting with this
// byte is always a deflated one. The rest of the frame is raw DEFLATE of the UTF-8 text.
const DEFLATED_FRAME = 0x01;

/** Raw DEFLATE (no zlib or gzip header) of the frame's UTF-8 text. */
export type DeflateFrameText = (text: string) => Uint8Array;
/** The inverse of {@link DeflateFrameText}. May throw on bytes that are not raw DEFLATE. */
export type InflateFrameText = (deflated: Uint8Array) => string;

/** Keeps the frame as text when it is small, or when deflating it saves nothing. */
export function deflateSocketFrame(
  frame: string,
  deflate: DeflateFrameText,
  minChars = DEFLATE_MIN_CHARS,
): string | Uint8Array {
  if (frame.length < minChars) return frame;
  let body: Uint8Array;
  try {
    body = deflate(frame);
  } catch {
    return frame;
  }
  // A frame's UTF-8 size is at least its length in UTF-16 code units.
  if (body.length + 1 >= frame.length) return frame;
  const out = new Uint8Array(body.length + 1);
  out[0] = DEFLATED_FRAME;
  out.set(body, 1);
  return out;
}

/** Text and other binary frames pass through. A frame that fails to inflate is passed on as it came. */
export function inflateSocketFrame(
  frame: string | Uint8Array,
  inflate: InflateFrameText,
): string | Uint8Array {
  if (typeof frame === "string" || frame.length === 0 || frame[0] !== DEFLATED_FRAME) {
    return frame;
  }
  try {
    return inflate(frame.subarray(1));
  } catch {
    // The JSON parser then rejects it, as it would any corrupt frame.
    return frame;
  }
}

/**
 * Server side: sends large text frames deflated, as binary frames. Wrap it inside
 * splitLargeSocketFrames when both are asked for, so each part is deflated on its own.
 */
export function deflateLargeSocketFrames(
  socket: Socket.Socket,
  deflate: DeflateFrameText,
): Socket.Socket {
  const pack = (chunk: string | Uint8Array) =>
    typeof chunk === "string" ? deflateSocketFrame(chunk, deflate) : chunk;
  return Socket.make({
    reader: socket.reader,
    writer: Effect.map(socket.writer, (writer) => ({
      write: (chunk) =>
        typeof chunk === "string" ? writer.write(pack(chunk)) : writer.write(chunk),
      writeAll: (chunks) => writer.writeAll(Arr.map(chunks, pack)),
    })),
  });
}

/** Client side: turns deflated binary frames back into the text frames the server wrote. */
export function inflateSocketFrames(
  socket: Socket.Socket,
  inflate: InflateFrameText,
): Socket.Socket {
  return Socket.make({
    reader: Effect.map(socket.reader, (reader) => ({
      upgrade: reader.upgrade,
      pull: Effect.map(
        reader.pull,
        Arr.map((frame) => inflateSocketFrame(frame, inflate)),
      ),
    })),
    writer: socket.writer,
  });
}
