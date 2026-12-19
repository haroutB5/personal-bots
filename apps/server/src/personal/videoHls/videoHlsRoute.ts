/**
 * `GET /api/personal/video-hls/<token>/<encodedName>/index.m3u8` and
 * `GET /api/personal/video-hls/<token>/<encodedName>/seg-<index>.ts`:
 * on-demand 720p30 HLS streaming for large videos (> 500 MB) on the phone.
 *
 * Security: every request resolves `<token>/<encodedName>` through the shared
 * `AssetAccess.resolveAsset` verifier (same signed token, expiry, secret
 * denylist, and message-link check as `/api/assets`). Only playable video files
 * (never downloads or non-video files) are accepted.
 */
import { videoMimeType } from "@t3tools/shared/video";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { resolveAsset } from "../../assets/AssetAccess.ts";
import {
  mediaFileRevision,
  openMediaFile,
  readFileRevision,
  streamMediaFile,
} from "../../assets/MediaFile.ts";
import {
  createVideoHlsStreamer,
  parseVideoHlsRequestPath,
  PERSONAL_VIDEO_HLS_ROUTE_PREFIX,
  type VideoHlsStreamer,
} from "./videoHlsStreamer.ts";

const SWEEP_INTERVAL = Duration.seconds(60);

const notFound = () => HttpServerResponse.text("Not Found", { status: 404 });

const resolveVideoFile = (token: string, encodedName: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const asset = yield* resolveAsset(token, encodedName).pipe(Effect.orElseSucceed(() => null));
      if (!asset || asset.kind !== "file") return null;
      if ("download" in asset && asset.download === true) return null;
      const decodedName = yield* Effect.try({
        try: () => decodeURIComponent(encodedName),
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null));
      if (decodedName === null) return null;
      const playableMime = videoMimeType({
        name: decodedName,
        mimeType: "mimeType" in asset && typeof asset.mimeType === "string" ? asset.mimeType : "",
      });
      if (playableMime === null) return null;
      const fileRevision =
        "file" in asset && asset.file
          ? mediaFileRevision(asset.file.info)
          : yield* readFileRevision(asset.path);
      if (fileRevision === null) return null;
      return {
        filePath: asset.path,
        fileRevision,
      };
    }),
  );

export type ResolvedVideoFile = {
  readonly filePath: string;
  readonly fileRevision: string;
};

export const makePersonalVideoHlsRouteLayer = <R>(
  streamer: VideoHlsStreamer,
  resolveVideo: (
    token: string,
    encodedName: string,
  ) => Effect.Effect<ResolvedVideoFile | null, never, R>,
) =>
  HttpRouter.add(
    "GET",
    `${PERSONAL_VIDEO_HLS_ROUTE_PREFIX}/*`,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const pathname = (request.url ?? "").split("?", 1)[0] ?? "";
      const parsed = parseVideoHlsRequestPath(pathname);
      if (parsed === null) return notFound();

      const resolved = yield* resolveVideo(parsed.token, parsed.name);
      if (resolved === null) return notFound();

      if (parsed.kind === "playlist") {
        const result = yield* Effect.promise(() => streamer.getPlaylist(resolved));
        if (result === null) {
          return HttpServerResponse.text("Could not prepare video stream.", { status: 422 });
        }
        return HttpServerResponse.text(result.playlist, {
          status: 200,
          headers: {
            "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      const segment = yield* Effect.promise(() =>
        streamer.getSegment({ ...resolved, index: parsed.index }),
      );
      if (segment === null) return notFound();

      const file = yield* openMediaFile(segment.segmentPath).pipe(Effect.orElseSucceed(() => null));
      if (file === null) return notFound();
      const body = streamMediaFile(file, 0n, file.info.size);
      if (body === null) return notFound();
      return HttpServerResponse.stream(body, {
        status: 200,
        contentLength: Number(file.info.size),
        headers: {
          "Content-Type": "video/mp2t",
          "Cache-Control": "private, max-age=300",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }),
  );

export const personalVideoHlsRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const streamer = createVideoHlsStreamer();
    yield* Effect.addFinalizer(() => Effect.promise(() => streamer.dispose()));
    yield* Effect.promise(() => streamer.sweep()).pipe(
      Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)),
      Effect.forkScoped,
    );
    return makePersonalVideoHlsRouteLayer(streamer, resolveVideoFile);
  }),
);
