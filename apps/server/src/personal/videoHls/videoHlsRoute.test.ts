import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { makePersonalVideoHlsRouteLayer, type ResolvedVideoFile } from "./videoHlsRoute.ts";
import {
  createVideoHlsStreamer,
  PERSONAL_VIDEO_HLS_ROUTE_PREFIX,
  type HlsWorkerHandle,
} from "./videoHlsStreamer.ts";

const disposers: Array<() => Promise<void>> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
  for (const dir of tempDirs.splice(0)) {
    await NodeFSP.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

const TS_BYTES = Uint8Array.from({ length: 4096 }, (_, i) => (i % 188 === 0 ? 0x47 : i % 251));

const setup = async (
  resolve: (token: string, name: string) => ResolvedVideoFile | null,
  probeDuration: (filePath: string) => Promise<number | null> = async () => 12,
) => {
  const cacheRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hbots-hls-route-"));
  tempDirs.push(cacheRoot);

  const streamer = createVideoHlsStreamer({
    cacheRoot,
    segmentSeconds: 6,
    burstSegments: 2,
    waitTimeoutMs: 2_000,
    probeDuration,
    spawnWorker: ({ outputDir, startIndex, burstCount }): HlsWorkerHandle => {
      let exited = false;
      void (async () => {
        for (let i = startIndex; i < startIndex + burstCount; i += 1) {
          await NodeFSP.writeFile(NodePath.join(outputDir, `seg-${i}.ts`), TS_BYTES);
        }
        exited = true;
      })();
      return {
        startIndex,
        endIndex: startIndex + burstCount - 1,
        startedAt: 1_000,
        exited: () => exited,
        kill: () => {
          exited = true;
        },
      };
    },
  });

  const routeLayer = makePersonalVideoHlsRouteLayer(streamer, (token, name) =>
    Effect.succeed(resolve(token, name)),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    routeLayer.pipe(Layer.provideMerge(Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer))),
    { disableLogger: true },
  );
  disposers.push(async () => {
    await dispose();
    await streamer.dispose();
  });
  return { handler };
};

describe("personalVideoHlsRouteLayer", () => {
  it("serves an HLS VOD playlist and MPEG-TS segments for a resolved video", async () => {
    const { handler } = await setup((token, name) =>
      token === "valid-tok" && name === "clip.mp4"
        ? { filePath: "/videos/clip.mp4", fileRevision: "rev-1" }
        : null,
    );

    const m3u8 = await handler(
      new Request(`http://t3.test${PERSONAL_VIDEO_HLS_ROUTE_PREFIX}/valid-tok/clip.mp4/index.m3u8`),
    );
    expect(m3u8.status).toBe(200);
    expect(m3u8.headers.get("content-type")).toContain("application/vnd.apple.mpegurl");
    expect(m3u8.headers.get("cache-control")).toBe("private, no-store");
    expect(m3u8.headers.get("x-content-type-options")).toBe("nosniff");
    const playlistBody = await m3u8.text();
    expect(playlistBody).toContain("#EXTM3U");
    expect(playlistBody).toContain("seg-0.ts");
    expect(playlistBody).toContain("seg-1.ts");

    const seg = await handler(
      new Request(`http://t3.test${PERSONAL_VIDEO_HLS_ROUTE_PREFIX}/valid-tok/clip.mp4/seg-0.ts`),
    );
    expect(seg.status).toBe(200);
    expect(seg.headers.get("content-type")).toBe("video/mp2t");
    expect(seg.headers.get("content-length")).toBe(String(TS_BYTES.byteLength));
    const bytes = new Uint8Array(await seg.arrayBuffer());
    expect(bytes.byteLength).toBe(TS_BYTES.byteLength);
    expect(bytes[0]).toBe(0x47);
  });

  it("returns 404 for invalid tokens, malformed paths, and out-of-range segments", async () => {
    let resolveCalls = 0;
    const { handler } = await setup((token, name) => {
      resolveCalls += 1;
      return token === "valid-tok" && name === "clip.mp4"
        ? { filePath: "/videos/clip.mp4", fileRevision: "rev-1" }
        : null;
    });

    const badLeaf = await handler(
      new Request(`http://t3.test${PERSONAL_VIDEO_HLS_ROUTE_PREFIX}/valid-tok/clip.mp4/other.txt`),
    );
    expect(badLeaf.status).toBe(404);
    expect(resolveCalls).toBe(0);

    const badToken = await handler(
      new Request(`http://t3.test${PERSONAL_VIDEO_HLS_ROUTE_PREFIX}/bad-tok/clip.mp4/index.m3u8`),
    );
    expect(badToken.status).toBe(404);

    const oobSeg = await handler(
      new Request(`http://t3.test${PERSONAL_VIDEO_HLS_ROUTE_PREFIX}/valid-tok/clip.mp4/seg-99.ts`),
    );
    expect(oobSeg.status).toBe(404);
  });

  it("returns 422 when probing the source video duration fails", async () => {
    const { handler } = await setup(
      () => ({ filePath: "/videos/broken.mp4", fileRevision: "rev-bad" }),
      async () => null,
    );

    const res = await handler(
      new Request(`http://t3.test${PERSONAL_VIDEO_HLS_ROUTE_PREFIX}/tok/broken.mp4/index.m3u8`),
    );
    expect(res.status).toBe(422);
  });
});
