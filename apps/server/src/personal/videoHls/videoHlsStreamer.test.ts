import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  buildFfmpegHlsBurstArgs,
  buildHlsVodPlaylist,
  createVideoHlsStreamer,
  parseVideoHlsRequestPath,
  type HlsWorkerHandle,
} from "./videoHlsStreamer.ts";

const tempDirs: string[] = [];

const makeTempDir = async (prefix: string) => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await NodeFSP.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("parseVideoHlsRequestPath", () => {
  it("parses playlist and segment paths", () => {
    expect(parseVideoHlsRequestPath("/api/personal/video-hls/tok.1/clip.mp4/index.m3u8")).toEqual({
      kind: "playlist",
      token: "tok.1",
      name: "clip.mp4",
    });
    expect(
      parseVideoHlsRequestPath("/api/personal/video-hls/tok.1/my%20clip.mp4/seg-42.ts"),
    ).toEqual({
      kind: "segment",
      token: "tok.1",
      name: "my%20clip.mp4",
      index: 42,
    });
  });

  it("rejects traversal, wrong prefix, extra segments, and invalid leaves", () => {
    for (const bad of [
      "/api/assets/tok/clip.mp4/index.m3u8",
      "/api/personal/video-hls/tok/clip.mp4",
      "/api/personal/video-hls/tok/clip.mp4/a/index.m3u8",
      "/api/personal/video-hls/../clip.mp4/index.m3u8",
      "/api/personal/video-hls/tok/../index.m3u8",
      "/api/personal/video-hls/tok/clip.mp4/seg--1.ts",
      "/api/personal/video-hls/tok/clip.mp4/seg-99999.ts",
      "/api/personal/video-hls/tok/clip.mp4/other.ts",
    ]) {
      expect(parseVideoHlsRequestPath(bad), bad).toBeNull();
    }
  });
});

describe("buildHlsVodPlaylist", () => {
  it("builds a deterministic VOD playlist covering the full duration", () => {
    const result = buildHlsVodPlaylist(15.5, 6);
    expect(result).not.toBeNull();
    expect(result!.segmentCount).toBe(3);
    expect(result!.playlist).toContain("#EXT-X-PLAYLIST-TYPE:VOD");
    expect(result!.playlist).toContain("#EXTINF:6.000,\nseg-0.ts");
    expect(result!.playlist).toContain("#EXTINF:6.000,\nseg-1.ts");
    expect(result!.playlist).toContain("#EXTINF:3.500,\nseg-2.ts");
    expect(result!.playlist.trimEnd().endsWith("#EXT-X-ENDLIST")).toBe(true);
  });

  it("rejects non-positive or non-finite inputs", () => {
    expect(buildHlsVodPlaylist(0)).toBeNull();
    expect(buildHlsVodPlaylist(-5)).toBeNull();
    expect(buildHlsVodPlaylist(Number.NaN)).toBeNull();
    expect(buildHlsVodPlaylist(10, 0)).toBeNull();
  });
});

describe("buildFfmpegHlsBurstArgs", () => {
  it("builds 720p30 keyframe-aligned burst arguments with optional audio", () => {
    const args = buildFfmpegHlsBurstArgs({
      filePath: "/videos/big.mp4",
      outputDir: "/tmp/hls-cache",
      startIndex: 5,
      burstCount: 10,
      durationSeconds: 180,
      segmentSeconds: 6,
    });
    expect(args).toContain("-ss");
    expect(args[args.indexOf("-ss") + 1]).toBe("30");
    expect(args).toContain("0:a:0?");
    expect(args).toContain("scale=-2:min(720\\,ih)");
    expect(args[args.indexOf("-start_number") + 1]).toBe("5");
    expect(args[args.indexOf("-output_ts_offset") + 1]).toBe("30");
    expect(args[args.indexOf("-hls_flags") + 1]).toBe("temp_file");
  });
});

describe("createVideoHlsStreamer", () => {
  it("caches probes, reuses active bursts, restarts on seek, and cleans up on sweep/dispose", async () => {
    const cacheRoot = await makeTempDir("hbots-hls-unit-");
    let now = 1_000;
    let probeCalls = 0;
    const spawned: Array<{
      readonly startIndex: number;
      readonly burstCount: number;
      killed: boolean;
      exited: boolean;
    }> = [];

    const streamer = createVideoHlsStreamer({
      cacheRoot,
      segmentSeconds: 6,
      burstSegments: 3,
      maxConcurrentWorkers: 1,
      idleMs: 10_000,
      maxCacheBytes: 1_024,
      waitTimeoutMs: 2_000,
      nowMs: () => now,
      probeDuration: async () => {
        probeCalls += 1;
        return 60;
      },
      spawnWorker: ({ outputDir, startIndex, burstCount }): HlsWorkerHandle => {
        const record = { startIndex, burstCount, killed: false, exited: false };
        spawned.push(record);
        // Write the burst's segments asynchronously.
        void (async () => {
          for (let i = startIndex; i < startIndex + burstCount; i += 1) {
            await NodeFSP.writeFile(
              NodePath.join(outputDir, `seg-${i}.ts`),
              Buffer.alloc(32, 0x47),
            );
          }
          record.exited = true;
        })();
        return {
          startIndex,
          endIndex: startIndex + burstCount - 1,
          startedAt: now,
          exited: () => record.exited,
          kill: () => {
            record.killed = true;
            record.exited = true;
          },
        };
      },
    });

    const p1 = await streamer.getPlaylist({ filePath: "/v/a.mp4", fileRevision: "rev-a" });
    const p2 = await streamer.getPlaylist({ filePath: "/v/a.mp4", fileRevision: "rev-a" });
    expect(p1?.segmentCount).toBe(10);
    expect(p2?.segmentCount).toBe(10);
    expect(probeCalls).toBe(1);

    const s0 = await streamer.getSegment({ filePath: "/v/a.mp4", fileRevision: "rev-a", index: 0 });
    const s1 = await streamer.getSegment({ filePath: "/v/a.mp4", fileRevision: "rev-a", index: 1 });
    expect(s0?.sizeBytes).toBe(32);
    expect(s1?.sizeBytes).toBe(32);
    expect(spawned).toHaveLength(1);

    // Seeking outside the burst spawns a new worker starting at index 6.
    const s6 = await streamer.getSegment({ filePath: "/v/a.mp4", fileRevision: "rev-a", index: 6 });
    expect(s6?.sizeBytes).toBe(32);
    expect(spawned).toHaveLength(2);
    expect(spawned[1]?.startIndex).toBe(6);

    // Out-of-range segment returns null.
    expect(
      await streamer.getSegment({ filePath: "/v/a.mp4", fileRevision: "rev-a", index: 99 }),
    ).toBeNull();

    // Idle sweep evicts the session directory after idleMs. A real worker is dead once killed; the
    // fake one keeps writing, so let it finish first.
    await expect.poll(() => spawned[1]?.exited).toBe(true);
    now += 15_000;
    await streamer.sweep();
    const afterSweep = await NodeFSP.readdir(cacheRoot);
    expect(afterSweep).toEqual([]);

    await streamer.dispose();
  });

  it("evicts least-recently-used sessions when cache exceeds maxCacheBytes", async () => {
    const cacheRoot = await makeTempDir("hbots-hls-cap-");
    let now = 1_000;

    const streamer = createVideoHlsStreamer({
      cacheRoot,
      segmentSeconds: 6,
      burstSegments: 1,
      idleMs: 60_000,
      maxCacheBytes: 100,
      waitTimeoutMs: 2_000,
      nowMs: () => now,
      probeDuration: async () => 12,
      spawnWorker: ({ outputDir, startIndex }): HlsWorkerHandle => {
        let done = false;
        void NodeFSP.writeFile(
          NodePath.join(outputDir, `seg-${startIndex}.ts`),
          Buffer.alloc(80, 0x47),
        ).then(() => {
          done = true;
        });
        return {
          startIndex,
          endIndex: startIndex,
          startedAt: now,
          exited: () => done,
          kill: () => {
            done = true;
          },
        };
      },
    });

    await streamer.getSegment({ filePath: "/v/1.mp4", fileRevision: "rev-1", index: 0 });
    now += 100;
    await streamer.getSegment({ filePath: "/v/2.mp4", fileRevision: "rev-2", index: 0 });
    expect(await NodeFSP.readdir(cacheRoot)).toHaveLength(2);

    await streamer.sweep();
    expect(await NodeFSP.readdir(cacheRoot)).toHaveLength(1);

    await streamer.dispose();
  });

  it("transcodes a real synthetic MP4 into valid HLS playlist and MPEG-TS segment", async () => {
    const probeCheck = NodeChildProcess.spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
    if (probeCheck.status !== 0) return;

    const workDir = await makeTempDir("hbots-hls-real-");
    const samplePath = NodePath.join(workDir, "sample.mp4");
    const cacheRoot = NodePath.join(workDir, "cache");

    const gen = NodeChildProcess.spawnSync(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc=duration=8:size=320x240:rate=30",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=8",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        samplePath,
      ],
      { stdio: "ignore" },
    );
    expect(gen.status).toBe(0);

    const streamer = createVideoHlsStreamer({
      cacheRoot,
      segmentSeconds: 4,
      burstSegments: 2,
    });
    try {
      const playlist = await streamer.getPlaylist({
        filePath: samplePath,
        fileRevision: "real-sample-1",
      });
      expect(playlist).not.toBeNull();
      expect(playlist!.segmentCount).toBe(2);
      expect(playlist!.playlist).toContain("seg-0.ts");
      expect(playlist!.playlist).toContain("seg-1.ts");

      const seg0 = await streamer.getSegment({
        filePath: samplePath,
        fileRevision: "real-sample-1",
        index: 0,
      });
      expect(seg0).not.toBeNull();
      expect(seg0!.sizeBytes).toBeGreaterThan(1_000);
      const header = await NodeFSP.readFile(seg0!.segmentPath);
      // Every MPEG-TS packet starts with sync byte 0x47.
      expect(header[0]).toBe(0x47);
    } finally {
      await streamer.dispose();
    }
  });
});
