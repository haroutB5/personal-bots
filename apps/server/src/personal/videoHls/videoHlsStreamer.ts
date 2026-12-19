// oxlint-disable effecttsgo/global-date -- cache expiry and segment deadlines run outside Effect.
// oxlint-disable effecttsgo/global-timers -- ffprobe timeout and segment polling run outside Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export const PERSONAL_VIDEO_HLS_ROUTE_PREFIX = "/api/personal/video-hls";
export const HLS_SEGMENT_SECONDS = 6;
export const HLS_BURST_SEGMENTS = 10;
export const HLS_MAX_CONCURRENT_WORKERS = 2;
export const HLS_CACHE_IDLE_MS = 5 * 60 * 1000;
export const HLS_CACHE_MAX_BYTES = 256 * 1024 * 1024;
export const HLS_SEGMENT_WAIT_TIMEOUT_MS = 25_000;
const SEGMENT_POLL_MS = 150;
const FFPROBE_TIMEOUT_MS = 10_000;
const MAX_PLAYLIST_SEGMENTS = 10_000;

export type VideoHlsRequest =
  | { readonly kind: "playlist"; readonly token: string; readonly name: string }
  | {
      readonly kind: "segment";
      readonly token: string;
      readonly name: string;
      readonly index: number;
    };

/**
 * Parses `/api/personal/video-hls/<token>/<encodedName>/index.m3u8` or
 * `/api/personal/video-hls/<token>/<encodedName>/seg-<index>.ts`.
 * Rejects extra path segments, empty parts, traversal, and non-integer indices.
 */
export function parseVideoHlsRequestPath(
  pathname: string,
  prefix: string = PERSONAL_VIDEO_HLS_ROUTE_PREFIX,
): VideoHlsRequest | null {
  const base = `${prefix}/`;
  if (!pathname.startsWith(base)) return null;
  const parts = pathname.slice(base.length).split("/");
  if (parts.length !== 3) return null;
  const [token, name, leaf] = parts;
  if (!token || !name || !leaf) return null;
  if (token === "." || token === ".." || name === "." || name === "..") return null;
  if (leaf === "index.m3u8") {
    return { kind: "playlist", token, name };
  }
  const segMatch = /^seg-(\d+)\.ts$/.exec(leaf);
  if (!segMatch) return null;
  const index = Number(segMatch[1]);
  if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_PLAYLIST_SEGMENTS) return null;
  return { kind: "segment", token, name, index };
}

/**
 * Builds a deterministic HLS v3 VOD playlist for a known duration. Every segment
 * URL is relative (`seg-<n>.ts`), so the player reuses the signed token path prefix.
 */
export function buildHlsVodPlaylist(
  durationSeconds: number,
  segmentSeconds: number = HLS_SEGMENT_SECONDS,
): { readonly playlist: string; readonly segmentCount: number } | null {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return null;
  if (!Number.isFinite(segmentSeconds) || segmentSeconds <= 0) return null;
  const segmentCount = Math.max(1, Math.ceil(durationSeconds / segmentSeconds));
  if (segmentCount > MAX_PLAYLIST_SEGMENTS) return null;

  const lines: string[] = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${Math.ceil(segmentSeconds) + 1}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
  ];
  for (let i = 0; i < segmentCount; i += 1) {
    const remaining = durationSeconds - i * segmentSeconds;
    const len =
      i === segmentCount - 1 ? Math.max(0.1, Math.min(segmentSeconds, remaining)) : segmentSeconds;
    lines.push(`#EXTINF:${len.toFixed(3)},`, `seg-${i}.ts`);
  }
  lines.push("#EXT-X-ENDLIST", "");
  return { playlist: lines.join("\n"), segmentCount };
}

export function buildFfmpegHlsBurstArgs(input: {
  readonly filePath: string;
  readonly outputDir: string;
  readonly startIndex: number;
  readonly burstCount: number;
  readonly durationSeconds: number;
  readonly segmentSeconds?: number;
}): ReadonlyArray<string> {
  const segSec = input.segmentSeconds ?? HLS_SEGMENT_SECONDS;
  const startSec = input.startIndex * segSec;
  const maxRemaining = Math.max(1, input.durationSeconds - startSec + 0.5);
  const burstSec = Math.min(input.burstCount * segSec, maxRemaining);
  const gop = Math.max(30, Math.round(segSec * 30));
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-ss",
    String(startSec),
    "-i",
    input.filePath,
    "-t",
    burstSec.toFixed(3),
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-vf",
    "scale=-2:min(720\\,ih)",
    "-r",
    "30",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "23",
    "-maxrate",
    "4M",
    "-bufsize",
    "8M",
    "-pix_fmt",
    "yuv420p",
    "-threads",
    "4",
    "-g",
    String(gop),
    "-keyint_min",
    String(gop),
    "-sc_threshold",
    "0",
    "-force_key_frames",
    `expr:gte(t,n_forced*${segSec})`,
    "-c:a",
    "aac",
    "-ac",
    "2",
    "-b:a",
    "128k",
    "-output_ts_offset",
    String(startSec),
    "-f",
    "hls",
    "-hls_time",
    String(segSec),
    "-hls_list_size",
    "0",
    "-start_number",
    String(input.startIndex),
    "-hls_flags",
    "temp_file",
    "-hls_segment_filename",
    NodePath.join(input.outputDir, "seg-%d.ts"),
    NodePath.join(input.outputDir, `burst-${input.startIndex}.m3u8`),
  ];
}

export interface HlsWorkerHandle {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly startedAt: number;
  readonly exited: () => boolean;
  readonly kill: () => void;
}

export interface VideoHlsStreamerOptions {
  readonly cacheRoot?: string;
  readonly segmentSeconds?: number;
  readonly burstSegments?: number;
  readonly maxConcurrentWorkers?: number;
  readonly idleMs?: number;
  readonly maxCacheBytes?: number;
  readonly waitTimeoutMs?: number;
  readonly nowMs?: () => number;
  readonly probeDuration?: (filePath: string) => Promise<number | null>;
  readonly spawnWorker?: (input: {
    readonly filePath: string;
    readonly outputDir: string;
    readonly startIndex: number;
    readonly burstCount: number;
    readonly durationSeconds: number;
    readonly segmentSeconds: number;
  }) => HlsWorkerHandle;
}

interface StreamSession {
  readonly key: string;
  readonly dir: string;
  readonly durationSeconds: number;
  readonly segmentCount: number;
  lastAccessedAt: number;
  worker: HlsWorkerHandle | null;
}

const defaultProbeDuration = (filePath: string): Promise<number | null> =>
  new Promise((resolve) => {
    const child = NodeChildProcess.spawn(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        filePath,
      ],
      { shell: false, stdio: ["ignore", "pipe", "ignore"] },
    );
    let out = "";
    let settled = false;
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // already exited
      }
      finish(null);
    }, FFPROBE_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      if (out.length < 256) out += chunk.toString("utf8");
    });
    child.on("error", () => finish(null));
    child.on("exit", (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      const parsed = Number.parseFloat(out.trim());
      finish(Number.isFinite(parsed) && parsed > 0 ? parsed : null);
    });
  });

const defaultSpawnWorker = (input: {
  readonly filePath: string;
  readonly outputDir: string;
  readonly startIndex: number;
  readonly burstCount: number;
  readonly durationSeconds: number;
  readonly segmentSeconds: number;
}): HlsWorkerHandle => {
  const args = buildFfmpegHlsBurstArgs(input);
  let child: NodeChildProcess.ChildProcess | null = null;
  let hasExited = false;
  try {
    child = NodeChildProcess.spawn("ffmpeg", args, {
      shell: false,
      stdio: ["ignore", "ignore", "ignore"],
    });
    if (child.pid !== undefined) {
      try {
        NodeOS.setPriority(child.pid, 10);
      } catch {
        // non-fatal if OS rejects nice adjustment
      }
    }
    child.on("error", () => {
      hasExited = true;
    });
    child.on("exit", () => {
      hasExited = true;
    });
  } catch {
    hasExited = true;
  }
  return {
    startIndex: input.startIndex,
    endIndex: input.startIndex + input.burstCount - 1,
    startedAt: Date.now(),
    exited: () => hasExited,
    kill: () => {
      if (child === null || hasExited) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // already exited
      }
    },
  };
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const fileSizeIfPresent = async (filePath: string): Promise<number | null> => {
  try {
    const info = await NodeFSP.stat(filePath);
    return info.isFile() && info.size > 0 ? info.size : null;
  } catch {
    return null;
  }
};

const directorySizeBytes = async (dir: string): Promise<number> => {
  try {
    const names = await NodeFSP.readdir(dir);
    let total = 0;
    for (const name of names) {
      try {
        const info = await NodeFSP.stat(NodePath.join(dir, name));
        if (info.isFile()) total += info.size;
      } catch {
        // file removed concurrently
      }
    }
    return total;
  } catch {
    return 0;
  }
};

export interface VideoHlsStreamer {
  readonly getPlaylist: (input: {
    readonly filePath: string;
    readonly fileRevision: string;
  }) => Promise<{
    readonly playlist: string;
    readonly durationSeconds: number;
    readonly segmentCount: number;
  } | null>;
  readonly getSegment: (input: {
    readonly filePath: string;
    readonly fileRevision: string;
    readonly index: number;
  }) => Promise<{ readonly segmentPath: string; readonly sizeBytes: number } | null>;
  readonly sweep: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

/**
 * On-demand HLS transcoder for large videos (> 500 MB). Transcodes 60-second bursts
 * of 6-second 720p30 H.264/AAC MPEG-TS segments into a bounded temp cache, keeping
 * seeking instant and CPU/disk usage strictly capped.
 */
export function createVideoHlsStreamer(options: VideoHlsStreamerOptions = {}): VideoHlsStreamer {
  const cacheRoot =
    options.cacheRoot ?? NodePath.join(NodeOS.tmpdir(), `hbots-video-hls-${process.pid}`);
  const segmentSeconds = options.segmentSeconds ?? HLS_SEGMENT_SECONDS;
  const burstSegments = options.burstSegments ?? HLS_BURST_SEGMENTS;
  const maxConcurrentWorkers = options.maxConcurrentWorkers ?? HLS_MAX_CONCURRENT_WORKERS;
  const idleMs = options.idleMs ?? HLS_CACHE_IDLE_MS;
  const maxCacheBytes = options.maxCacheBytes ?? HLS_CACHE_MAX_BYTES;
  const waitTimeoutMs = options.waitTimeoutMs ?? HLS_SEGMENT_WAIT_TIMEOUT_MS;
  const nowMs = options.nowMs ?? (() => Date.now());
  const probeDuration = options.probeDuration ?? defaultProbeDuration;
  const spawnWorker = options.spawnWorker ?? defaultSpawnWorker;

  const sessions = new Map<string, StreamSession>();
  const pendingProbes = new Map<string, Promise<StreamSession | null>>();
  let disposed = false;

  const keyForRevision = (fileRevision: string) =>
    NodeCrypto.createHash("sha256").update(fileRevision).digest("hex").slice(0, 24);

  const ensureSession = async (input: {
    readonly filePath: string;
    readonly fileRevision: string;
  }): Promise<StreamSession | null> => {
    if (disposed) return null;
    const key = keyForRevision(input.fileRevision);
    const existing = sessions.get(key);
    if (existing !== undefined) {
      existing.lastAccessedAt = nowMs();
      return existing;
    }
    const inflight = pendingProbes.get(key);
    if (inflight !== undefined) return inflight;

    const promise = (async (): Promise<StreamSession | null> => {
      const durationSeconds = await probeDuration(input.filePath);
      if (durationSeconds === null || disposed) return null;
      const built = buildHlsVodPlaylist(durationSeconds, segmentSeconds);
      if (built === null) return null;
      const rawDir = NodePath.join(cacheRoot, key);
      await NodeFSP.mkdir(rawDir, { recursive: true });
      const dir = await NodeFSP.realpath(rawDir).catch(() => rawDir);
      const session: StreamSession = {
        key,
        dir,
        durationSeconds,
        segmentCount: built.segmentCount,
        lastAccessedAt: nowMs(),
        worker: null,
      };
      sessions.set(key, session);
      return session;
    })().finally(() => {
      pendingProbes.delete(key);
    });
    pendingProbes.set(key, promise);
    return promise;
  };

  const enforceWorkerCap = (excludeKey: string) => {
    const running = [...sessions.values()]
      .filter((s) => s.key !== excludeKey && s.worker !== null && !s.worker.exited())
      .toSorted((a, b) => a.lastAccessedAt - b.lastAccessedAt);
    while (running.length >= maxConcurrentWorkers) {
      const oldest = running.shift();
      if (oldest === undefined) break;
      oldest.worker?.kill();
      oldest.worker = null;
    }
  };

  const ensureBurstFor = (session: StreamSession, filePath: string, index: number) => {
    const active = session.worker;
    if (
      active !== null &&
      !active.exited() &&
      index >= active.startIndex &&
      index <= active.endIndex
    ) {
      return active;
    }
    if (active !== null && !active.exited()) {
      active.kill();
    }
    enforceWorkerCap(session.key);
    const burstCount = Math.min(burstSegments, session.segmentCount - index);
    const worker = spawnWorker({
      filePath,
      outputDir: session.dir,
      startIndex: index,
      burstCount,
      durationSeconds: session.durationSeconds,
      segmentSeconds,
    });
    session.worker = worker;
    return worker;
  };

  const getPlaylist: VideoHlsStreamer["getPlaylist"] = async (input) => {
    const session = await ensureSession(input);
    if (session === null) return null;
    const built = buildHlsVodPlaylist(session.durationSeconds, segmentSeconds);
    if (built === null) return null;
    return {
      playlist: built.playlist,
      durationSeconds: session.durationSeconds,
      segmentCount: built.segmentCount,
    };
  };

  const getSegment: VideoHlsStreamer["getSegment"] = async (input) => {
    const session = await ensureSession(input);
    if (session === null) return null;
    if (input.index < 0 || input.index >= session.segmentCount) return null;
    session.lastAccessedAt = nowMs();

    const segmentPath = NodePath.join(session.dir, `seg-${input.index}.ts`);
    const cachedSize = await fileSizeIfPresent(segmentPath);
    if (cachedSize !== null) {
      return { segmentPath, sizeBytes: cachedSize };
    }

    const worker = ensureBurstFor(session, input.filePath, input.index);
    const deadline = nowMs() + waitTimeoutMs;
    while (!disposed) {
      const size = await fileSizeIfPresent(segmentPath);
      if (size !== null) {
        session.lastAccessedAt = nowMs();
        return { segmentPath, sizeBytes: size };
      }
      if (worker.exited()) {
        // One final check after exit for the last segment renamed at process close.
        const finalSize = await fileSizeIfPresent(segmentPath);
        return finalSize === null ? null : { segmentPath, sizeBytes: finalSize };
      }
      if (nowMs() >= deadline) return null;
      await sleep(SEGMENT_POLL_MS);
    }
    return null;
  };

  const removeSession = async (session: StreamSession) => {
    session.worker?.kill();
    session.worker = null;
    sessions.delete(session.key);
    await NodeFSP.rm(session.dir, { recursive: true, force: true }).catch(() => undefined);
  };

  const sweep: VideoHlsStreamer["sweep"] = async () => {
    const now = nowMs();
    const expired: StreamSession[] = [];
    for (const session of sessions.values()) {
      if (session.worker !== null && session.worker.exited()) {
        session.worker = null;
      }
      if (now - session.lastAccessedAt >= idleMs) {
        expired.push(session);
      }
    }
    for (const session of expired) {
      await removeSession(session);
    }
    // Bound total cache size by evicting least-recently-used sessions.
    const entries: Array<{ readonly session: StreamSession; readonly bytes: number }> = [];
    let totalBytes = 0;
    for (const session of sessions.values()) {
      const bytes = await directorySizeBytes(session.dir);
      totalBytes += bytes;
      entries.push({ session, bytes });
    }
    if (totalBytes <= maxCacheBytes) return;
    entries.sort((a, b) => a.session.lastAccessedAt - b.session.lastAccessedAt);
    for (const entry of entries) {
      if (totalBytes <= maxCacheBytes) break;
      await removeSession(entry.session);
      totalBytes -= entry.bytes;
    }
  };

  const dispose: VideoHlsStreamer["dispose"] = async () => {
    disposed = true;
    for (const session of sessions.values()) {
      session.worker?.kill();
      session.worker = null;
    }
    sessions.clear();
    await NodeFSP.rm(cacheRoot, { recursive: true, force: true }).catch(() => undefined);
  };

  return { getPlaylist, getSegment, sweep, dispose };
}
