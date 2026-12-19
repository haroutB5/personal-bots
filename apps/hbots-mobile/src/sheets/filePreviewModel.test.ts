import type { AssetUrlState } from "@t3tools/client-runtime/state/assets";
import { describe, expect, it } from "vite-plus/test";

import {
  FILE_PREVIEW_TOO_LARGE_TEXT,
  TEXT_PREVIEW_MAX_ROW_CHARS,
  filePreviewErrorText,
  filePreviewRoute,
  filePreviewState,
  formatVideoSize,
  imageSizeVerdict,
  isPlayableVideoAttachment,
  isVideoPath,
  textPreviewRows,
  videoErrorKind,
  videoHlsUrlFromAssetUrl,
  VIDEO_PREVIEW_MAX_BYTES,
  VIDEO_TOO_LARGE_TEXT,
  type FilePreviewSource,
  type FileTextRead,
  type ImageSizeRead,
} from "./filePreviewModel.ts";

const success = (url: string): AssetUrlState => ({
  _tag: "Success",
  url,
  expiresAt: 4_000_000_000_000,
});

const textSource = (asset: AssetUrlState, read: FileTextRead): FilePreviewSource => ({
  _tag: "Text",
  asset,
  read,
});

const imageSource = (
  asset: AssetUrlState,
  size: ImageSizeRead = { _tag: "Ready" },
): FilePreviewSource => ({ _tag: "Image", asset, size });

const videoSource = (
  asset: AssetUrlState,
  size: ImageSizeRead = { _tag: "Ready" },
): FilePreviewSource => ({ _tag: "Video", asset, size });

const state = (path: string | null, source: FilePreviewSource) =>
  filePreviewState({ path, source });

describe("filePreviewRoute", () => {
  it("sends text, markdown and source files to the text route", () => {
    expect(filePreviewRoute("NOTES.md")).toBe("text");
    expect(filePreviewRoute("/home/harout/run/result.json")).toBe("text");
    expect(filePreviewRoute("apps/hbots-mobile/src/parity.ts")).toBe("text");
  });

  it("sends raster images to the image route", () => {
    expect(filePreviewRoute("shot.png")).toBe("image");
    expect(filePreviewRoute("photo.JPEG")).toBe("image");
  });

  it("sends mp4, m4v, mov and webm clips to the video route", () => {
    for (const path of [
      "qa/closecall-in-near-baseline.mp4",
      "a.M4V",
      "/home/h/clip.mov",
      "b.webm",
    ]) {
      expect(filePreviewRoute(path), path).toBe("video");
      expect(isVideoPath(path), path).toBe(true);
    }
    expect(isVideoPath("clip.mp4.txt")).toBe(false);
    expect(filePreviewRoute("old.avi")).toBe("unsupported");
  });

  it("leaves anything else unsupported", () => {
    expect(filePreviewRoute("archive.zip")).toBe("unsupported");
    expect(filePreviewRoute("binary")).toBe("unsupported");
  });
});

describe("filePreviewState", () => {
  it("is loading until a file is picked", () => {
    expect(state(null, textSource(success("https://x/a.md"), { _tag: "Pending" }))).toEqual({
      _tag: "Loading",
    });
  });

  it("waits for the signed URL before reading", () => {
    expect(state("NOTES.md", textSource({ _tag: "Loading" }, { _tag: "Pending" }))).toEqual({
      _tag: "Loading",
    });
  });

  it("shows text once the URL is minted and the bytes decode", () => {
    expect(
      state(
        "NOTES.md",
        textSource(success("https://x/a.md"), { _tag: "Loaded", text: "hi", truncated: false }),
      ),
    ).toEqual({ _tag: "Text", text: "hi" });
  });

  it("shows the image once the URL is minted and its size is safe", () => {
    expect(state("shot.png", imageSource(success("https://x/a.png")))).toEqual({
      _tag: "Image",
      url: "https://x/a.png",
    });
    expect(state("shot.png", imageSource(success("https://x/a.png"), { _tag: "Pending" }))).toEqual(
      { _tag: "Loading" },
    );
  });

  it("refuses a text body or an image past the phone's preview cap", () => {
    expect(state("NOTES.md", textSource(success("https://x/a.md"), { _tag: "TooLarge" }))).toEqual({
      _tag: "TooLarge",
    });
    expect(
      state("shot.png", imageSource(success("https://x/a.png"), { _tag: "TooLarge" })),
    ).toEqual({ _tag: "TooLarge" });
    expect(FILE_PREVIEW_TOO_LARGE_TEXT).toBe("This file is too large to preview on the phone.");
  });

  it("plays a video directly once the URL is minted and its size is under the cap", () => {
    expect(state("clip.mp4", videoSource({ _tag: "Loading" }))).toEqual({ _tag: "Loading" });
    expect(state("clip.mp4", videoSource(success("https://x/c.mp4"), { _tag: "Pending" }))).toEqual(
      { _tag: "Loading" },
    );
    expect(state("clip.mp4", videoSource(success("https://x/c.mp4")))).toEqual({
      _tag: "Video",
      url: "https://x/c.mp4",
      streamMode: "direct",
    });
  });

  it("streams a video over the cap via HLS when it is a signed asset URL, and falls back otherwise", () => {
    expect(VIDEO_PREVIEW_MAX_BYTES).toBe(500 * 1024 * 1024);
    expect(VIDEO_TOO_LARGE_TEXT).toContain("too large");
    expect(
      state(
        "big.mp4",
        videoSource(success("https://host.test/api/assets/tok123/big.mp4"), {
          _tag: "TooLarge",
          bytes: 9_591_209_168,
        }),
      ),
    ).toEqual({
      _tag: "Video",
      url: "https://host.test/api/personal/video-hls/tok123/big.mp4/index.m3u8",
      streamMode: "hls",
      sizeBytes: 9_591_209_168,
    });
    expect(
      state("clip.mp4", videoSource(success("https://x/c.mp4"), { _tag: "TooLarge" })),
    ).toEqual({ _tag: "VideoTooLarge" });
    expect(state("clip.mp4", videoSource(success("https://x/c.mp4"), { _tag: "Failed" }))).toEqual({
      _tag: "Error",
      reason: "read-failed",
    });
  });

  it("reports a refused video link the same way as any other file", () => {
    expect(state("~/.ssh/a.mp4", videoSource({ _tag: "Failure", protectedFile: true }))).toEqual({
      _tag: "Denied",
    });
    expect(state("gone.mp4", videoSource({ _tag: "Failure", notFound: true }))).toEqual({
      _tag: "Error",
      reason: "not-found",
    });
  });

  it("reports a failed image size check as a read failure", () => {
    expect(state("shot.png", imageSource(success("https://x/a.png"), { _tag: "Failed" }))).toEqual({
      _tag: "Error",
      reason: "read-failed",
    });
  });

  it("shows the protected state for a credential file", () => {
    const asset: AssetUrlState = { _tag: "Failure", protectedFile: true };
    expect(state("NOTES.md", textSource(asset, { _tag: "Pending" }))).toEqual({ _tag: "Denied" });
    expect(state("shot.png", imageSource(asset))).toEqual({ _tag: "Denied" });
  });

  it("says not found for a path the server cannot see", () => {
    const asset: AssetUrlState = { _tag: "Failure", notFound: true };
    expect(state("NOTES.md", textSource(asset, { _tag: "Pending" }))).toEqual({
      _tag: "Error",
      reason: "not-found",
    });
  });

  it("says the connection is denied when the session lacks the scope", () => {
    const asset: AssetUrlState = { _tag: "Failure", deniedAccess: true };
    expect(state("NOTES.md", textSource(asset, { _tag: "Pending" }))).toEqual({
      _tag: "Error",
      reason: "denied-access",
    });
  });

  it("calls any other mint failure an open failure", () => {
    expect(state("NOTES.md", textSource({ _tag: "Failure" }, { _tag: "Pending" }))).toEqual({
      _tag: "Error",
      reason: "open-failed",
    });
  });

  it("marks non-UTF-8 or binary bytes as not showable", () => {
    expect(state("NOTES.md", textSource(success("https://x/a.md"), { _tag: "Binary" }))).toEqual({
      _tag: "Unsupported",
    });
  });

  it("separates a failed download from a timed-out one", () => {
    expect(state("NOTES.md", textSource(success("https://x/a.md"), { _tag: "Failed" }))).toEqual({
      _tag: "Error",
      reason: "read-failed",
    });
    expect(state("NOTES.md", textSource(success("https://x/a.md"), { _tag: "TimedOut" }))).toEqual({
      _tag: "Error",
      reason: "timed-out",
    });
  });

  it("leaves an unsupported type unsupported once the mint succeeds", () => {
    expect(
      state("archive.zip", { _tag: "Unsupported", asset: success("https://x/a.zip") }),
    ).toEqual({
      _tag: "Unsupported",
    });
    expect(state("archive.zip", { _tag: "Unsupported", asset: { _tag: "Loading" } })).toEqual({
      _tag: "Loading",
    });
  });

  it("still reports a protected or missing file with no phone preview", () => {
    expect(
      state("config", {
        _tag: "Unsupported",
        asset: { _tag: "Failure", protectedFile: true },
      }),
    ).toEqual({ _tag: "Denied" });
    expect(
      state("config", { _tag: "Unsupported", asset: { _tag: "Failure", notFound: true } }),
    ).toEqual({ _tag: "Error", reason: "not-found" });
  });
});

describe("textPreviewRows", () => {
  it("keeps ordinary lines as they are", () => {
    expect(textPreviewRows("one\ntwo\n")).toEqual(["one", "two", ""]);
  });

  it("splits a line longer than the row cap", () => {
    const line = "x".repeat(TEXT_PREVIEW_MAX_ROW_CHARS * 2 + 1);
    const rows = textPreviewRows(line);
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.length <= TEXT_PREVIEW_MAX_ROW_CHARS)).toBe(true);
    expect(rows.join("")).toBe(line);
  });

  it("splits the one-megabyte line that used to hang the sheet", () => {
    const line = "a".repeat(1024 * 1024);
    const rows = textPreviewRows(line);
    expect(rows.length).toBeGreaterThan(500);
    expect(rows.every((row) => row.length <= TEXT_PREVIEW_MAX_ROW_CHARS)).toBe(true);
    expect(rows.join("")).toBe(line);
  });

  it("moves an emoji that spans the row boundary whole to the next row", () => {
    const emoji = "\u{1F600}";
    const line = `${"a".repeat(TEXT_PREVIEW_MAX_ROW_CHARS - 1)}${emoji}${"b".repeat(10)}`;
    const rows = textPreviewRows(line);
    expect(rows).toEqual(["a".repeat(TEXT_PREVIEW_MAX_ROW_CHARS - 1), `${emoji}${"b".repeat(10)}`]);
    expect(rows.join("")).toBe(line);
  });

  it("never leaves half a surrogate pair in any row of a long emoji line", () => {
    const line = "\u{1F600}".repeat(5_000);
    const rows = textPreviewRows(line);
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      expect(row.length).toBeLessThanOrEqual(TEXT_PREVIEW_MAX_ROW_CHARS);
      expect(row.isWellFormed()).toBe(true);
    }
    expect(rows.join("")).toBe(line);
  });

  it("leaves an empty file as one empty row", () => {
    expect(textPreviewRows("")).toEqual([""]);
  });
});

describe("imageSizeVerdict", () => {
  it("passes a declared size at or under the cap", () => {
    expect(imageSizeVerdict("20971520", 20 * 1024 * 1024)).toBe("ready");
    expect(imageSizeVerdict("0", 20 * 1024 * 1024)).toBe("ready");
  });

  it("refuses a declared size over the cap", () => {
    expect(imageSizeVerdict("20971521", 20 * 1024 * 1024)).toBe("too-large");
  });

  it("treats a missing or unusable length as unknown, not a pass", () => {
    expect(imageSizeVerdict(null, 20 * 1024 * 1024)).toBe("unknown");
    expect(imageSizeVerdict("", 20 * 1024 * 1024)).toBe("unknown");
    expect(imageSizeVerdict("-1", 20 * 1024 * 1024)).toBe("unknown");
    expect(imageSizeVerdict("12.5", 20 * 1024 * 1024)).toBe("unknown");
    expect(imageSizeVerdict("huge", 20 * 1024 * 1024)).toBe("unknown");
  });
});

describe("filePreviewErrorText", () => {
  it("gives not-found and denied-access their own sentences", () => {
    const notFound = filePreviewErrorText("not-found");
    const denied = filePreviewErrorText("denied-access");
    expect(notFound).toBe("That file isn't there any more.");
    expect(denied).toBe("This connection isn't allowed to open that file.");
    expect(notFound).not.toBe(denied);
    expect(notFound).not.toBe("Couldn't read that file.");
    expect(denied).not.toBe("Couldn't read that file.");
  });
});

describe("isPlayableVideoAttachment", () => {
  const file = (name: string, mimeType: string, type = "file") => ({ type, name, mimeType });

  it("plays the video types the phone decodes", () => {
    for (const mimeType of [
      "video/mp4",
      "video/quicktime",
      "video/webm",
      "VIDEO/MP4; codecs=avc1",
    ]) {
      expect(isPlayableVideoAttachment(file("x", mimeType)), mimeType).toBe(true);
    }
  });

  it("falls back to the name only when the type is unknown", () => {
    expect(isPlayableVideoAttachment(file("clip.mp4", "application/octet-stream"))).toBe(true);
    expect(isPlayableVideoAttachment(file("clip.mp4", ""))).toBe(true);
    expect(isPlayableVideoAttachment(file("clip.mp4", "application/pdf"))).toBe(false);
    expect(isPlayableVideoAttachment(file("notes.bin", "application/octet-stream"))).toBe(false);
  });

  it("leaves images and other video types to their own rows", () => {
    expect(isPlayableVideoAttachment(file("a.mp4", "video/mp4", "image"))).toBe(false);
    expect(isPlayableVideoAttachment(file("old.avi", "video/x-msvideo"))).toBe(false);
  });
});

describe("videoErrorKind", () => {
  it("calls decoder and container errors unplayable", () => {
    for (const message of [
      "Source error None of the available extractors (Mp4Extractor, ...) could read the stream.",
      "MediaCodecVideoRenderer error, index=0, format=Format(1, null, video/hevc)",
      "Decoder init failed: c2.android.hevc.decoder",
      undefined,
      "",
    ]) {
      expect(videoErrorKind(message), String(message)).toBe("unplayable");
    }
  });

  it("calls a failed fetch a load failure that a fresh link can fix", () => {
    for (const message of [
      "Source error Response code: 404",
      "Source error Unable to connect to the server",
      "Source error Read timed out",
    ]) {
      expect(videoErrorKind(message), message).toBe("load-failed");
    }
  });
});

describe("videoHlsUrlFromAssetUrl", () => {
  it("rewrites a signed asset URL to the personal HLS playlist URL", () => {
    expect(videoHlsUrlFromAssetUrl("https://bots.example/api/assets/abc.sig/clip.mp4")).toBe(
      "https://bots.example/api/personal/video-hls/abc.sig/clip.mp4/index.m3u8",
    );
    expect(
      videoHlsUrlFromAssetUrl("https://bots.example/sub/api/assets/tok/my%20clip.mp4?v=1"),
    ).toBe("https://bots.example/sub/api/personal/video-hls/tok/my%20clip.mp4/index.m3u8?v=1");
  });

  it("returns null for URLs that are not signed single-file asset URLs", () => {
    expect(videoHlsUrlFromAssetUrl("https://bots.example/clip.mp4")).toBeNull();
    expect(videoHlsUrlFromAssetUrl("https://bots.example/api/assets/only-token")).toBeNull();
    expect(videoHlsUrlFromAssetUrl("https://bots.example/api/assets/tok/a/b.mp4")).toBeNull();
    expect(videoHlsUrlFromAssetUrl("not a url")).toBeNull();
  });
});

describe("formatVideoSize", () => {
  it("formats gigabytes and megabytes concisely", () => {
    expect(formatVideoSize(9_591_209_168)).toBe("9.6 GB");
    expect(formatVideoSize(12_400_000_000)).toBe("12 GB");
    expect(formatVideoSize(640_000_000)).toBe("640 MB");
  });
});
