import * as NodeZlib from "node:zlib";

import {
  SOCKET_FRAME_DEFLATE_QUERY_PARAM,
  deflateLargeSocketFrames,
  type DeflateFrameText,
} from "@t3tools/shared/socketFrameDeflate";
import {
  SOCKET_FRAME_PARTS_QUERY_PARAM,
  splitLargeSocketFrames,
} from "@t3tools/shared/socketFrameParts";
import type * as Socket from "effect/socket/Socket";

import { serverPerfOptimizationOn } from "./personal/perfFlags.ts";

const deflateFrameText: DeflateFrameText = (text) =>
  NodeZlib.deflateRawSync(Buffer.from(text, "utf8"));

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
  return (socket) => {
    const deflated = deflate ? deflateLargeSocketFrames(socket, deflateFrameText) : socket;
    return split ? splitLargeSocketFrames(deflated) : deflated;
  };
}
