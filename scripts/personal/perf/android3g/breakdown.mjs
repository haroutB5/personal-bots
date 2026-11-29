// hbots perf: what each Android 3G journey downloaded, by HTTP request and by WebSocket RPC.
//
//   node breakdown.mjs <evidence dir 3g-...>     (run.sh writes it to breakdown.md)
//
// Reads android3g.json (each journey's window on the proxy's clock) and the proxy's logs:
// link-stats.json (requests), link-frames.json (the server's WebSocket messages) and
// link-sent.json (the phone's, whose Request envelopes name each RPC id). A server message is
// charged to the RPC its requestId belongs to, split by its first chunk value's type, at its
// size on the wire (after permessage-deflate) and inflated. Median over runs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: breakdown.mjs <evidence dir>");
  process.exit(2);
}
const read = (name) => JSON.parse(NodeFS.readFileSync(NodePath.join(dir, name), "utf8"));
const result = read("android3g.json");
const stats = read("link-stats.json");
const frames = read("link-frames.json");
const sent = read("link-sent.json");

/** `${socket}:${id}` -> the RPC tag the phone asked for. */
const tags = new Map();
for (const message of sent) {
  for (const part of message.rpc ?? [])
    if (part.kind === "Request") tags.set(`${message.req}:${part.id}`, part.tag);
}

function kindOf(frame) {
  if (frame.op === 9 || frame.op === 10) return "ws ping/pong";
  if (frame.op === 8) return "ws close";
  const parts = frame.rpc ?? [];
  if (parts.length === 0) return frame.raw === null ? "unreadable (inflate failed)" : "other";
  const named = parts.map((part) => {
    if (part.id === undefined) return part.kind;
    const tag = tags.get(`${frame.req}:${part.id}`) ?? `request ${part.id}`;
    return part.kind === "Chunk" ? `${tag} ${part.value ?? ""}`.trim() : `${tag} ${part.kind}`;
  });
  return [...new Set(named)].join(" + ");
}

const median = (list) => {
  const sorted = [...list].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const kb = (bytes) => (bytes / 1024).toFixed(1);

if (!Array.isArray(result.runs) || result.runs.length === 0) {
  console.log(`# Bytes by kind, ${NodePath.basename(dir)}: no journey ran`);
  process.exit(0);
}
const journeys = [...new Set(result.runs.flatMap((run) => Object.keys(run)))].filter((journey) =>
  result.runs.some((run) => Array.isArray(run[journey]?.win)),
);
const out = [
  `# Bytes by kind, ${NodePath.basename(dir)} (median of ${result.runs.length} runs, KB)`,
  "",
];
for (const journey of journeys) {
  const rows = new Map();
  const add = (run, key, wire, raw, count = 1) => {
    const row = rows.get(key) ?? { wire: [], raw: [], n: [] };
    row.wire[run] = (row.wire[run] ?? 0) + wire;
    row.raw[run] = (row.raw[run] ?? 0) + raw;
    row.n[run] = (row.n[run] ?? 0) + count;
    rows.set(key, row);
  };
  result.runs.forEach((run, index) => {
    const win = run[journey]?.win;
    if (!Array.isArray(win)) return;
    const [from, to] = win;
    for (const request of stats.requests) {
      if (request.ws) continue;
      const at = request.at;
      if (at < from || at > to) continue;
      add(index, `http ${request.method} ${request.path}`, request.downBytes, request.downBytes);
    }
    for (const frame of frames) {
      if (frame.t < from || frame.t > to) continue;
      add(index, `ws ${kindOf(frame)}`, frame.size, frame.raw ?? frame.size);
    }
  });
  const ranked = [...rows.entries()]
    .map(([key, row]) => {
      const fill = (list) => result.runs.map((_, index) => list[index] ?? 0);
      return {
        key,
        wire: median(fill(row.wire)),
        raw: median(fill(row.raw)),
        n: median(fill(row.n)),
      };
    })
    .filter((row) => row.wire > 0)
    .sort((a, b) => b.wire - a.wire);
  const total = ranked.reduce((sum, row) => sum + row.wire, 0);
  out.push(
    `## ${journey}: ${kb(total)} KB on the wire`,
    "",
    "| What | Count | Wire KB | Inflated KB | Share |",
    "| --- | --- | --- | --- | --- |",
  );
  for (const row of ranked.slice(0, 15)) {
    out.push(
      `| ${row.key} | ${row.n} | ${kb(row.wire)} | ${kb(row.raw)} | ${total ? Math.round((row.wire / total) * 100) : 0}% |`,
    );
  }
  if (ranked.length > 15)
    out.push(
      `| (${ranked.length - 15} more kinds) | | ${kb(ranked.slice(15).reduce((sum, row) => sum + row.wire, 0))} | | |`,
    );
  out.push("");
}
const ws = stats.requests.filter((request) => request.ws && request.status === 101);
const extensions = [
  ...new Set(
    ws.map(
      (request) =>
        (request.head ?? "").split("\n").find((line) => /^sec-websocket-extensions/i.test(line)) ??
        "no extension",
    ),
  ),
];
out.push(`WebSocket upgrades: ${ws.length}; ${extensions.join("; ")}`);
const encodings = new Map();
for (const request of stats.requests) {
  if (request.ws) continue;
  const line =
    (request.head ?? "").split("\n").find((entry) => /^content-encoding/i.test(entry)) ??
    "identity";
  encodings.set(line, (encodings.get(line) ?? 0) + 1);
}
out.push(
  `HTTP answers by encoding: ${[...encodings].map(([line, count]) => `${line} x${count}`).join(", ")}`,
);
console.log(out.join("\n"));
