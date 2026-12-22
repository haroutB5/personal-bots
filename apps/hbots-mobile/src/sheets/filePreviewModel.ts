import type { AssetUrlState } from "@t3tools/client-runtime/state/assets";

/**
 * What the file sheet shows. One tag per screen state, so the renderer has no
 * combination of loading, error and content flags to reconcile.
 */
export type FilePreviewState =
  | { readonly _tag: "Loading" }
  | { readonly _tag: "Text"; readonly text: string }
  | { readonly _tag: "Image"; readonly url: string }
  | {
      readonly _tag: "Video";
      readonly url: string;
      readonly streamMode?: "direct" | "hls";
      readonly sizeBytes?: number | null;
    }
  | { readonly _tag: "TooLarge" }
  | { readonly _tag: "VideoTooLarge" }
  | { readonly _tag: "Unsupported" }
  | { readonly _tag: "Denied" }
  | { readonly _tag: "Error"; readonly reason: FilePreviewErrorReason };

export type FilePreviewErrorReason =
  | "not-found"
  | "denied-access"
  | "open-failed"
  | "read-failed"
  | "timed-out";

/**
 * How the sheet reads the file it was asked to show. Both routes mint a
 * per-message asset URL; text downloads it and decodes its bytes, images show
 * it inline. The route comes from the path before any request starts.
 */
export type FilePreviewRoute = "text" | "image" | "video" | "unsupported";

/** The text read once the signed URL is minted. */
export type FileTextRead =
  | { readonly _tag: "Pending" }
  | { readonly _tag: "Loaded"; readonly text: string; readonly truncated: boolean }
  | { readonly _tag: "Binary" }
  | { readonly _tag: "TooLarge" }
  | { readonly _tag: "Failed" }
  | { readonly _tag: "TimedOut" };

/** The size check (an image or a video), made before the view starts loading bytes. */
export type ImageSizeRead =
  | { readonly _tag: "Pending" }
  | { readonly _tag: "Ready" }
  | { readonly _tag: "TooLarge"; readonly bytes?: number | null }
  | { readonly _tag: "Failed" };

/** The one source a preview draws from, chosen from the path's route. */
export type FilePreviewSource =
  | { readonly _tag: "Text"; readonly asset: AssetUrlState; readonly read: FileTextRead }
  | {
      readonly _tag: "Image";
      readonly asset: AssetUrlState;
      readonly size: ImageSizeRead;
    }
  | {
      readonly _tag: "Video";
      readonly asset: AssetUrlState;
      readonly size: ImageSizeRead;
    }
  | { readonly _tag: "Unsupported"; readonly asset: AssetUrlState };

/** The sentence both routes show when the file is beyond the phone's preview cap. */
export const FILE_PREVIEW_TOO_LARGE_TEXT = "This file is too large to preview on the phone.";

/** The largest image the phone decodes inline or in the preview sheet. */
export const IMAGE_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;

/** The largest video the phone streams directly. Larger videos switch to on-demand 720p HLS. */
export const VIDEO_PREVIEW_MAX_BYTES = 500 * 1024 * 1024;

export const PERSONAL_VIDEO_HLS_ROUTE_PREFIX = "/api/personal/video-hls";

/**
 * Rewrites a signed asset URL (`.../api/assets/<token>/<name>`) to the server's
 * on-demand HLS playlist URL (`.../api/personal/video-hls/<token>/<name>/index.m3u8`).
 * Returns null if the URL does not match the signed asset route shape.
 */
export function videoHlsUrlFromAssetUrl(assetUrl: string): string | null {
  try {
    const parsed = new URL(assetUrl);
    const marker = "/api/assets/";
    const idx = parsed.pathname.indexOf(marker);
    if (idx === -1) return null;
    const prefix = parsed.pathname.slice(0, idx);
    const tail = parsed.pathname.slice(idx + marker.length);
    const parts = tail.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    parsed.pathname = `${prefix}${PERSONAL_VIDEO_HLS_ROUTE_PREFIX}/${parts[0]}/${parts[1]}/index.m3u8`;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Human-readable file size for the streaming badge ("9.6 GB", "640 MB"). */
export function formatVideoSize(bytes: number): string {
  const gb = bytes / 1_000_000_000;
  if (gb >= 1) return `${gb >= 10 ? Math.round(gb) : gb.toFixed(1)} GB`;
  const mb = bytes / 1_000_000;
  return `${Math.max(1, Math.round(mb))} MB`;
}

/** What the sheet says for a video past the cap. */
export const VIDEO_TOO_LARGE_TEXT =
  "This video is too large to play on the phone (over 500 MB). Open it on your computer instead.";

/** What the player says when the phone cannot decode the file (codec, container, broken file). */
export const VIDEO_UNPLAYABLE_TITLE = "Can't play this video";
export const VIDEO_UNPLAYABLE_HINT =
  "The phone can't decode this file. Open it on your computer instead.";

/** The longest row the sheet draws. A single long line is split before layout. */
export const VIDEO_LOAD_FAILED_TITLE = "Couldn't load the video";
export const VIDEO_LOAD_FAILED_HINT =
  "The connection dropped or the link expired. Try again to get a fresh link.";

/**
 * Why the player stopped, from its error text. The text itself is never shown: the native error
 * can quote the signed URL. A decoder or container error means the phone cannot play the file;
 * an HTTP status, a refused connection or a timeout means it could not fetch it, which a fresh
 * link (Try again) can fix.
 */
export function videoErrorKind(message: string | undefined): "unplayable" | "load-failed" {
  const text = message ?? "";
  if (/extractor|decoder|mediacodec|renderer|unrecognized|unsupported|format/i.test(text)) {
    return "unplayable";
  }
  if (/response code|unable to connect|connect|timed? ?out|network|source error|http/i.test(text)) {
    return "load-failed";
  }
  return "unplayable";
}

export const TEXT_PREVIEW_MAX_ROW_CHARS = 2_000;

/**
 * What a HEAD answer says about an image. A missing or malformed length is
 * unknown, never a pass: the image view would otherwise download it whole.
 */
export function imageSizeVerdict(
  contentLength: string | null,
  maxBytes: number,
): "ready" | "too-large" | "unknown" {
  if (contentLength === null || contentLength.trim() === "") return "unknown";
  const bytes = Number(contentLength);
  if (!Number.isSafeInteger(bytes) || bytes < 0) return "unknown";
  return bytes > maxBytes ? "too-large" : "ready";
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

/**
 * The rows the sheet draws. Newlines split first, then any line over the row
 * cap splits into chunks of at most the cap, so no single Text node lays out a huge line.
 * Joining the rows loses the inserted breaks only, never a character.
 */
export function textPreviewRows(text: string): string[] {
  const rows: string[] = [];
  for (const line of text.split("\n")) {
    if (line.length <= TEXT_PREVIEW_MAX_ROW_CHARS) {
      rows.push(line);
      continue;
    }
    let index = 0;
    while (index < line.length) {
      let end = Math.min(index + TEXT_PREVIEW_MAX_ROW_CHARS, line.length);
      // A cut between the halves of a surrogate pair shows two broken glyphs
      // where one emoji stood, so the pair moves whole to the next row.
      if (end < line.length && isHighSurrogate(line.charCodeAt(end - 1))) end -= 1;
      rows.push(line.slice(index, end));
      index = end;
    }
  }
  return rows;
}

export interface FilePreviewInput {
  readonly path: string | null;
  readonly source: FilePreviewSource;
}

const TEXT_EXTENSIONS =
  /\.(?:txt|md|markdown|json|jsonc|ts|tsx|js|jsx|css|scss|html|xml|yml|yaml|toml|ini|cfg|log|sh|bash|zsh|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|sql|env)$/i;
const IMAGE_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|bmp)$/i;
/** The containers Android's player opens. Other video types (avi, mkv) stay unsupported. */
const VIDEO_EXTENSIONS = /\.(?:mp4|m4v|mov|webm)$/i;

/** Whether a linked path or a file name is an image the phone shows inline. */
export function isImagePath(path: string): boolean {
  return IMAGE_EXTENSIONS.test(path.trim());
}

/** Whether a linked path or a file name is a video the phone plays. */
export function isVideoPath(path: string): boolean {
  return VIDEO_EXTENSIONS.test(path.trim());
}

/** Whether a chat attachment is a video the phone plays: a video type and a playable name. */
export function isPlayableVideoAttachment(attachment: {
  readonly type: string;
  readonly name: string;
  readonly mimeType: string;
}): boolean {
  if (attachment.type === "image") return false;
  // Older rows can lack a type; the schema requires one now, but a missing one is just unknown.
  const declared = typeof attachment.mimeType === "string" ? attachment.mimeType : "";
  const mime = declared.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (PLAYABLE_VIDEO_MIME_TYPES.has(mime)) return true;
  return (mime === "" || mime === "application/octet-stream") && isVideoPath(attachment.name);
}

const PLAYABLE_VIDEO_MIME_TYPES = new Set([
  "video/mp4",
  "video/x-m4v",
  "video/quicktime",
  "video/webm",
]);

export function filePreviewRoute(path: string): FilePreviewRoute {
  if (TEXT_EXTENSIONS.test(path)) return "text";
  if (IMAGE_EXTENSIONS.test(path)) return "image";
  if (isVideoPath(path)) return "video";
  return "unsupported";
}

/** A refused mint carries the reason; every reason gets its own sentence. */
function assetFailureState(asset: AssetUrlState): FilePreviewState | null {
  if (asset._tag === "Loading") return { _tag: "Loading" };
  if (asset._tag === "Success") return null;
  if (asset.protectedFile === true) return { _tag: "Denied" };
  if (asset.notFound === true) return { _tag: "Error", reason: "not-found" };
  if (asset.deniedAccess === true) return { _tag: "Error", reason: "denied-access" };
  return { _tag: "Error", reason: "open-failed" };
}

export function filePreviewState(input: FilePreviewInput): FilePreviewState {
  // The sheet is closed until a file is picked.
  if (input.path === null) return { _tag: "Loading" };
  switch (input.source._tag) {
    case "Unsupported": {
      // The type has no phone preview, but the mint still reports a protected
      // or missing file before the sheet calls it unsupported.
      const failure = assetFailureState(input.source.asset);
      return failure ?? { _tag: "Unsupported" };
    }
    case "Image": {
      const failure = assetFailureState(input.source.asset);
      if (failure !== null) return failure;
      if (input.source.asset._tag !== "Success") return { _tag: "Loading" };
      switch (input.source.size._tag) {
        case "Pending":
          return { _tag: "Loading" };
        case "Ready":
          return { _tag: "Image", url: input.source.asset.url };
        case "TooLarge":
          return { _tag: "TooLarge" };
        case "Failed":
          return { _tag: "Error", reason: "read-failed" };
        default: {
          const unreachable: never = input.source.size;
          return unreachable;
        }
      }
    }
    case "Video": {
      const failure = assetFailureState(input.source.asset);
      if (failure !== null) return failure;
      if (input.source.asset._tag !== "Success") return { _tag: "Loading" };
      switch (input.source.size._tag) {
        case "Pending":
          return { _tag: "Loading" };
        case "Ready":
          return { _tag: "Video", url: input.source.asset.url, streamMode: "direct" };
        case "TooLarge": {
          const hlsUrl = videoHlsUrlFromAssetUrl(input.source.asset.url);
          if (hlsUrl !== null) {
            return {
              _tag: "Video",
              url: hlsUrl,
              streamMode: "hls",
              sizeBytes: input.source.size.bytes ?? null,
            };
          }
          return { _tag: "VideoTooLarge" };
        }
        case "Failed":
          return { _tag: "Error", reason: "read-failed" };
        default: {
          const unreachable: never = input.source.size;
          return unreachable;
        }
      }
    }
    case "Text": {
      const failure = assetFailureState(input.source.asset);
      if (failure !== null) return failure;
      switch (input.source.read._tag) {
        case "Pending":
          return { _tag: "Loading" };
        case "Loaded":
          return { _tag: "Text", text: input.source.read.text };
        case "Binary":
          return { _tag: "Unsupported" };
        case "TooLarge":
          return { _tag: "TooLarge" };
        case "Failed":
          return { _tag: "Error", reason: "read-failed" };
        case "TimedOut":
          return { _tag: "Error", reason: "timed-out" };
        default: {
          const unreachable: never = input.source.read;
          return unreachable;
        }
      }
    }
  }
}

export function filePreviewErrorText(reason: FilePreviewErrorReason): string {
  switch (reason) {
    case "not-found":
      return "That file isn't there any more.";
    case "denied-access":
      return "This connection isn't allowed to open that file.";
    case "open-failed":
      return "Couldn't open that file.";
    case "read-failed":
      return "Couldn't read that file.";
    case "timed-out":
      return "That file took too long to read.";
    default: {
      const unreachable: never = reason;
      return unreachable;
    }
  }
}
