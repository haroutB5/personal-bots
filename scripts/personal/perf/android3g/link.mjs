// hbots perf: a slow-link proxy for the Android 3G journeys (android3g/run.sh).
//
//   node link.mjs --listen 34672 --target 34671 --control 34673 [--down-kbps 400] [--up-kbps 400] [--rtt 400]
//
// It sits between the quick tunnel (cloudflared) and the throwaway server, so every byte the
// phone and the server exchange crosses it: HTTP requests, the event streams and the
// WebSocket. The emulator's own `network speed/delay umts` does not slow its traffic
// (measured: 400 KB in 50 ms with umts set, on Wi-Fi and on mobile data), hence this.
// Each direction is one link shared by every connection: a chunk waits for the bytes ahead
// of it at the link's speed, then half the round trip. The defaults are the web slow3g
// settings (400 kbps each way, 400 ms round trip), so Android and web numbers compare.
// The phone's own leg to the Cloudflare edge is not slowed (its TLS handshakes stay fast),
// so these are lab numbers that undercount a real 3G phone.
//
// Shaping starts OFF (setup and pairing run at full speed). Control (127.0.0.1 only):
//   GET  /stats          {t, shaping, up, down, requests: [...]}, times in ms on this proxy's clock
//   POST /shape?on=0|1   turn shaping off or on
//   POST /stall?on=1     the link goes silent: every byte either way is lost and nothing closes
//                        (a dead tunnel, a lift, a train), the case where a missing timeout hangs
//   POST /stall?on=0     the link is back; each connection that lost bytes is reset, as a phone's
//                        are after it changes network, so the app has to notice and reconnect
// A request is {id, conn, at, method, path, ws, ask, status, firstByteMs, doneMs, upBytes, downBytes,
// timeline}: `ask` its header names (values only for the few in SHOWN_ASK, never credentials),
// `at` is when its first byte reached the proxy, firstByteMs/doneMs when the first/last
// answer byte left it for the phone (after the slow link), timeline [[ms, bytes so far], ...]
// for the first 400 deliveries, head (an HTTP answer's status line and headers, cookies left
// out). A path keeps its query keys, never their values (a ticket must not reach a log), except
// `history`. GET /frames lists every WebSocket message the server sent: {t, req, size (on the
// wire), op, rsv1, raw (inflated size), head (its first 160 characters, inflated; throwaway QA
// data only), rpc (its RPC envelopes: kind, request id, chunk value type)}, GET /sent the
// phone's messages the same way (its requests carry the RPC's tag),
// and GET /deliveries?since=MS every answer slice that left for the phone: [t, bytes, req].
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeZlib from "node:zlib";

const args = {};
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index];
  if (!key.startsWith("--") || process.argv[index + 1] === undefined) {
    console.error(`link: bad argument ${key}`);
    process.exit(2);
  }
  args[key.slice(2)] = process.argv[index + 1];
}
const LISTEN = Number(args.listen);
const TARGET = Number(args.target);
const CONTROL = Number(args.control);
if (![LISTEN, TARGET, CONTROL].every((port) => Number.isInteger(port) && port > 1024)) {
  console.error(
    "usage: link.mjs --listen P --target P --control P [--down-kbps N] [--up-kbps N] [--rtt MS]",
  );
  process.exit(2);
}
if ([LISTEN, TARGET, CONTROL].includes(38472)) {
  console.error("link: 38472 is the live server");
  process.exit(2);
}
const DOWN_BPS = (Number(args["down-kbps"] ?? 400) * 1000) / 8;
const UP_BPS = (Number(args["up-kbps"] ?? 400) * 1000) / 8;
const HALF_RTT = Number(args.rtt ?? 400) / 2;
const SLICE = 2048;
const TIMELINE_MAX = 400;
const T0 = performance.now();
const now = () => performance.now() - T0;

let shaping = false;
let stalled = false;
/** Open connections, each {client, server, lost}: `lost` once a byte of it was dropped. */
const live = new Set();
const totals = { up: 0, down: 0 };
const requests = [];
/** Every WebSocket frame from the server, and every answer slice sent on to the phone. */
const frames = [];
const deliveries = [];
/** Every WebSocket message the phone sent, the same shape (its requests name the RPC). */
const sent = [];
const LOG_MAX = 200_000;
/** Request headers whose value the log keeps; every other header is logged by name only. */
const SHOWN_ASK = new Set([
  "sec-websocket-extensions",
  "accept-encoding",
  "user-agent",
  "upgrade",
  "connection",
]);

/**
 * The Effect RPC envelopes in one JSON message (one object or a batch array): the phone's
 * {_tag: "Request", id, tag} and acks, the server's {_tag: "Chunk" | "Exit", requestId} with
 * each chunk value's own `_tag` or `type`, so the byte table can name what was sent.
 */
function rpcParts(text, direction) {
  let parsed;
  try {
    parsed = JSON.parse(text.toString("utf8"));
  } catch {
    return [{ kind: "not-json" }];
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.map((entry) => {
    if (entry === null || typeof entry !== "object") return { kind: typeof entry };
    const part = { kind: String(entry._tag ?? "?") };
    if (direction === "up" && entry._tag === "Request") {
      part.id = String(entry.id);
      part.tag = String(entry.tag);
    }
    if (entry.requestId !== undefined) part.id = String(entry.requestId);
    if (Array.isArray(entry.values)) {
      part.values = entry.values.length;
      const first = entry.values[0];
      if (first && typeof first === "object")
        part.value = String(first._tag ?? first.type ?? first.kind ?? "");
    }
    if (entry._tag === "Exit") part.value = String(entry.exit?._tag ?? "");
    return part;
  });
}

/**
 * Reads one direction's WebSocket messages as they pass (the phone's are masked), for the
 * per-kind byte table. `onMessage` gets the message's wire size (every frame of it), its opcode, RSV1
 * (permessage-deflate) and its payload, continuation frames joined.
 */
function frameReader(onMessage) {
  let buffer = Buffer.alloc(0);
  let partial = null;
  return (chunk) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const fin = (buffer[0] & 0x80) !== 0;
      const op = buffer[0] & 0x0f;
      const rsv1 = (buffer[0] & 0x40) !== 0;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const masked = (buffer[1] & 0x80) !== 0;
      if (masked) offset += 4;
      if (buffer.length < offset + length) return;
      let payload = buffer.subarray(offset, offset + length);
      if (masked) {
        const key = buffer.subarray(offset - 4, offset);
        payload = Buffer.from(payload);
        for (let index = 0; index < payload.length; index += 1) payload[index] ^= key[index & 3];
      }
      buffer = buffer.subarray(offset + length);
      if (op >= 8) {
        onMessage({ size: offset + length, op, rsv1, payload });
      } else if (op !== 0 || partial) {
        partial =
          op === 0 && partial
            ? {
                ...partial,
                size: partial.size + offset + length,
                parts: [...partial.parts, payload],
              }
            : { size: offset + length, op, rsv1, parts: [payload] };
        if (fin) {
          onMessage({
            size: partial.size,
            op: partial.op,
            rsv1: partial.rsv1,
            payload: Buffer.concat(partial.parts),
          });
          partial = null;
        }
      }
    }
  };
}

/**
 * Inflates one connection's compressed messages in order. permessage-deflate keeps one
 * window for the whole connection (context takeover), so one raw-inflate stream reads them
 * all: each message gets the empty-block tail back and a sync flush. `done(text)` gets the
 * message's inflated bytes (null when inflating failed, and then for every later message).
 */
function inflater() {
  const stream = NodeZlib.createInflateRaw();
  const waiting = [];
  let out = [];
  let broken = false;
  stream.on("data", (data) => out.push(data));
  stream.on("error", () => {
    broken = true;
    for (const done of waiting.splice(0)) done(null);
  });
  return (payload, done) => {
    if (broken) return done(null);
    waiting.push(done);
    stream.write(Buffer.concat([payload, Buffer.from([0x00, 0x00, 0xff, 0xff])]));
    stream.flush(NodeZlib.constants.Z_SYNC_FLUSH, () => {
      const text = Buffer.concat(out);
      out = [];
      waiting.shift()?.(text);
    });
  };
}

/** One direction of the link: the absolute time a `size`-byte slice sent now arrives. */
function link(bytesPerSecond) {
  let freeAt = 0;
  return (size) => {
    const at = now();
    if (!shaping) return at;
    const start = Math.max(at, freeAt);
    freeAt = start + (size / bytesPerSecond) * 1000;
    return freeAt + HALF_RTT;
  };
}
const downLink = link(DOWN_BPS);
const upLink = link(UP_BPS);

/**
 * Forwards chunks to `socket`, each slice at its arrival time and never before the one ahead.
 * `end()` ends the socket once the last slice is out.
 */
function forwarder(socket, arrival, onSlice, pair) {
  let lastDue = 0;
  const push = (chunk) => {
    if (stalled) {
      pair.lost = true;
      return;
    }
    for (let offset = 0; offset < chunk.length; offset += SLICE) {
      const slice = chunk.subarray(offset, offset + SLICE);
      const due = Math.max(arrival(slice.length), lastDue);
      lastDue = due;
      onSlice(slice, due);
      const wait = due - now();
      if (wait <= 0) socket.write(slice);
      else setTimeout(() => socket.writable && socket.write(slice), wait);
    }
  };
  const end = () =>
    setTimeout(() => socket.writable && socket.end(), Math.max(0, lastDue - now()) + 5);
  return { push, end };
}

function safePath(raw) {
  const query = raw.indexOf("?");
  if (query === -1) return raw;
  const params = new URLSearchParams(raw.slice(query + 1));
  const shown = [...params.keys()].map((key) =>
    key === "history" ? `${key}=${params.get(key)}` : `${key}=…`,
  );
  return `${raw.slice(0, query)}?${shown.join("&")}`;
}

const REQUEST_LINE = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\S+) HTTP\/1\.[01]\r\n/;
const STATUS_LINE = /^HTTP\/1\.[01] (\d{3})/;
let connections = 0;

NodeNet.createServer({ allowHalfOpen: true }, (client) => {
  const conn = connections++;
  const server = NodeNet.connect({ port: TARGET, host: "127.0.0.1", allowHalfOpen: true });
  client.setNoDelay(true);
  server.setNoDelay(true);
  const pair = { client, server, lost: false };
  live.add(pair);
  const forget = () => live.delete(pair);
  client.on("close", forget);
  server.on("close", forget);
  // cloudflared speaks plain HTTP/1.1 to its origin and never pipelines: a request starts once
  // the answer before it is complete, so answer bytes belong to the newest request, and a
  // 101 turns the connection into that WebSocket for good.
  let current = null;
  let upgraded = false;
  let wsEntry = null;
  const record = (list, direction) => {
    const inflate = inflater();
    return frameReader(({ size, op, rsv1, payload }) => {
      if (list.length >= LOG_MAX) return;
      const frame = {
        t: Math.round(now()),
        req: wsEntry?.id ?? null,
        size,
        op,
        rsv1,
        raw: payload.length,
        head: "",
        rpc: [],
      };
      list.push(frame);
      if (op > 2) return;
      const read = (text) => {
        frame.raw = text.length;
        frame.head = text.subarray(0, 160).toString("utf8");
        frame.rpc = rpcParts(text, direction);
      };
      if (!rsv1) return read(payload);
      inflate(payload, (text) => (text === null ? (frame.raw = null) : read(text)));
    });
  };
  const readFrame = record(frames, "down");
  const readSent = record(sent, "up");
  const toServer = forwarder(
    server,
    upLink,
    (slice) => {
      totals.up += slice.length;
      if (!upgraded) {
        const head = slice.subarray(0, SLICE).toString("latin1");
        const match = REQUEST_LINE.exec(head);
        if (match) {
          current = {
            id: requests.length,
            conn,
            at: Math.round(now()),
            method: match[1],
            path: safePath(match[2]),
            ws: /\r\nupgrade: *websocket\r\n/i.test(head),
            // The request's header names, and the values of the few that decide the answer's shape.
            ask: head
              .split("\r\n\r\n")[0]
              .split("\r\n")
              .slice(1)
              .map((line) => {
                const name = line.slice(0, line.indexOf(":")).trim().toLowerCase();
                return SHOWN_ASK.has(name)
                  ? `${name}: ${line.slice(line.indexOf(":") + 1).trim()}`
                  : name;
              }),
            status: null,
            firstByteMs: null,
            doneMs: null,
            upBytes: 0,
            downBytes: 0,
            timeline: [],
          };
          requests.push(current);
        }
      }
      if (current) current.upBytes += slice.length;
      if (upgraded && current === wsEntry) readSent(slice);
    },
    pair,
  );
  const toClient = forwarder(
    client,
    downLink,
    (slice, due) => {
      totals.down += slice.length;
      if (current === null) return;
      if (deliveries.length < LOG_MAX) deliveries.push([Math.round(due), slice.length, current.id]);
      const ms = Math.round(due - current.at);
      if (upgraded && current === wsEntry) {
        readFrame(slice);
      } else if (current.firstByteMs === null) {
        current.firstByteMs = ms;
        const text = slice.toString("latin1");
        const status = STATUS_LINE.exec(text);
        current.status = status ? Number(status[1]) : null;
        const end = text.indexOf("\r\n\r\n");
        current.head = (end === -1 ? text : text.slice(0, end))
          .split("\r\n")
          .filter((line) => !/^(set-cookie|authorization|dpop)\s*:/i.test(line))
          .join("\n");
        if (current.status === 101) {
          upgraded = true;
          wsEntry = current;
          if (end !== -1 && end + 4 < slice.length) readFrame(slice.subarray(end + 4));
        }
      }
      current.downBytes += slice.length;
      current.doneMs = ms;
      if (current.timeline.length < TIMELINE_MAX) current.timeline.push([ms, current.downBytes]);
    },
    pair,
  );
  client.on("data", toServer.push);
  server.on("data", toClient.push);
  client.on("end", toServer.end);
  server.on("end", toClient.end);
  const kill = () => {
    client.destroy();
    server.destroy();
  };
  client.on("error", kill);
  server.on("error", kill);
}).listen(LISTEN, "127.0.0.1");

NodeHttp.createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  response.setHeader("content-type", "application/json");
  if (request.method === "GET" && url.pathname === "/stats") {
    response.end(JSON.stringify({ t: Math.round(now()), shaping, stalled, ...totals, requests }));
    return;
  }
  if (request.method === "GET" && url.pathname === "/frames") {
    const since = Number(url.searchParams.get("since") ?? 0);
    response.end(JSON.stringify(frames.filter((frame) => frame.t >= since)));
    return;
  }
  if (request.method === "GET" && url.pathname === "/sent") {
    const since = Number(url.searchParams.get("since") ?? 0);
    response.end(JSON.stringify(sent.filter((frame) => frame.t >= since)));
    return;
  }
  if (request.method === "GET" && url.pathname === "/deliveries") {
    const since = Number(url.searchParams.get("since") ?? 0);
    response.end(JSON.stringify(deliveries.filter((entry) => entry[0] >= since)));
    return;
  }
  if (request.method === "GET" && url.pathname === "/now") {
    response.end(JSON.stringify({ t: Math.round(now()), shaping, stalled, open: live.size }));
    return;
  }
  if (request.method === "POST" && url.pathname === "/stall") {
    stalled = url.searchParams.get("on") === "1";
    let reset = 0;
    if (!stalled) {
      for (const pair of live) {
        if (!pair.lost) continue;
        pair.client.destroy();
        pair.server.destroy();
        live.delete(pair);
        reset += 1;
      }
    }
    response.end(JSON.stringify({ t: Math.round(now()), stalled, reset }));
    return;
  }
  if (request.method === "POST" && url.pathname === "/shape") {
    shaping = url.searchParams.get("on") === "1";
    response.end(JSON.stringify({ t: Math.round(now()), shaping }));
    return;
  }
  response.statusCode = 404;
  response.end("{}");
}).listen(CONTROL, "127.0.0.1");

console.log(
  `link: ${LISTEN} -> ${TARGET}, ${(DOWN_BPS * 8) / 1000} kbps down, ${(UP_BPS * 8) / 1000} kbps up, ${HALF_RTT * 2} ms rtt when shaping, control ${CONTROL}`,
);
