import type { AssetResource } from "@t3tools/contracts";
import { ThreadId } from "@t3tools/contracts";
import {
  assetUrlStateFromResult,
  EMPTY_ASSET_URL_ATOM,
} from "@t3tools/client-runtime/state/assets";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { fetch as expoFetch } from "expo/fetch";
import { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";

import type { ChatEnvironment } from "../chat/chatEnvironment";
import type { FileOpenRequest } from "../chat/fileOpenRequest";
import type { NativePersonal } from "../personal/nativePersonalClient";
import { tokens } from "../shell/tokens";
import { decodeTextHead, PreviewTooLargeError, readTextHead } from "./boundedPreview";
import {
  FILE_PREVIEW_TOO_LARGE_TEXT,
  IMAGE_PREVIEW_MAX_BYTES,
  VIDEO_PREVIEW_MAX_BYTES,
  VIDEO_TOO_LARGE_TEXT,
  filePreviewErrorText,
  filePreviewRoute,
  filePreviewState,
  imageSizeVerdict,
  textPreviewRows,
  type FilePreviewSource,
  type FileTextRead,
  type ImageSizeRead,
} from "./filePreviewModel";
import { SheetShell } from "./SheetShell";
import { VideoPreview } from "./VideoPreview";
import { ZoomableImage } from "./ZoomableImage";

const TEXT_READ_TIMEOUT_MS = 15_000;
const TEXT_READ_BYTES = 1024 * 1024;
/** Above this many characters the sheet draws lines lazily. */
const LAZY_TEXT_CHARS = 20_000;
const IMAGE_SIZE_TIMEOUT_MS = 15_000;
/** The image box and the video's ceiling: 480 px, or 60% of a short or landscape window. */
const PREVIEW_BOX_MAX_HEIGHT = 480;
const PREVIEW_BOX_SCREEN_SHARE = 0.6;

type TextFetchState =
  | {
      readonly url: string;
      readonly status: "ready";
      readonly text: string;
      readonly truncated: boolean;
    }
  | { readonly url: string; readonly status: "binary" }
  | { readonly url: string; readonly status: "too-large" }
  | { readonly url: string; readonly status: "error" }
  | { readonly url: string; readonly status: "timed-out" };

/** Downloads at most 1 MiB by range. A server that ignores the range is
 * bounded by the bytes it sends: the reader aborts as soon as a chunk would
 * pass the cap, and closing the sheet aborts too. A retry mints a fresh URL. */
function useFileText(url: string | null): FileTextRead {
  const [state, setState] = useState<TextFetchState | null>(null);
  useEffect(() => {
    if (url === null) return;
    let active = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TEXT_READ_TIMEOUT_MS);
    expoFetch(url, {
      signal: controller.signal,
      headers: {
        Range: `bytes=0-${TEXT_READ_BYTES - 1}`,
        "Cache-Control": "no-cache",
      },
    })
      .then(async (response) => {
        // An empty file cannot satisfy the range; it is simply empty.
        if (response.status === 416) return { bytes: new Uint8Array(), truncated: false };
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return readTextHead(response, TEXT_READ_BYTES, controller);
      })
      .then((head) => {
        if (!active) return;
        try {
          const decoded = decodeTextHead(head);
          setState({ url, status: "ready", text: decoded.text, truncated: decoded.truncated });
        } catch {
          setState({ url, status: "binary" });
        }
      })
      .catch((error: unknown) => {
        if (!active) return;
        if (error instanceof PreviewTooLargeError) controller.abort();
        setState({
          url,
          status:
            error instanceof PreviewTooLargeError
              ? "too-large"
              : controller.signal.aborted
                ? "timed-out"
                : "error",
        });
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      active = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [url]);

  if (url === null || state === null || state.url !== url) return { _tag: "Pending" };
  switch (state.status) {
    case "ready":
      return { _tag: "Loaded", text: state.text, truncated: state.truncated };
    case "binary":
      return { _tag: "Binary" };
    case "too-large":
      return { _tag: "TooLarge" };
    case "error":
      return { _tag: "Failed" };
    case "timed-out":
      return { _tag: "TimedOut" };
  }
}

type ImageSizeState =
  | { readonly url: string; readonly status: "ready" }
  | { readonly url: string; readonly status: "too-large"; readonly bytes: number | null }
  | { readonly url: string; readonly status: "failed" };

/**
 * Checks the file's declared size before the view loads it. An image over the cap never reaches
 * the decoder, and for an image an unknown size counts as a failure: a full download is what an
 * unbounded image would crash. A video streams by range, so an unknown size may still play.
 */
function useDeclaredSize(
  url: string | null,
  maxBytes: number,
  // An image must declare a size under the cap before it decodes. A video streams by range, so only a
  // confirmed length over the cap refuses it; an unknown length or a failed check lets it play.
  mode: "strict" | "lenient",
): ImageSizeRead {
  const [state, setState] = useState<ImageSizeState | null>(null);
  useEffect(() => {
    if (url === null) return;
    let active = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), IMAGE_SIZE_TIMEOUT_MS);
    fetch(url, { method: "HEAD", signal: controller.signal, cache: "no-store" })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const contentLength = response.headers.get("content-length");
        const verdict = imageSizeVerdict(contentLength, maxBytes);
        if (verdict === "too-large") {
          const parsed = contentLength === null ? Number.NaN : Number(contentLength);
          return {
            status: "too-large" as const,
            bytes: Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null,
          };
        }
        if (verdict === "ready") return { status: "ready" as const };
        throw new Error("No declared size");
      })
      .then((result) => {
        if (!active) return;
        setState(
          result.status === "too-large"
            ? { url, status: "too-large", bytes: result.bytes }
            : { url, status: result.status },
        );
      })
      .catch(() => {
        if (active) setState({ url, status: mode === "lenient" ? "ready" : "failed" });
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      active = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [url, maxBytes, mode]);

  if (url === null || state === null || state.url !== url) return { _tag: "Pending" };
  switch (state.status) {
    case "ready":
      return { _tag: "Ready" };
    case "too-large":
      return { _tag: "TooLarge", bytes: state.bytes };
    case "failed":
      return { _tag: "Failed" };
  }
}

/**
 * The chat's file sheet. A bot's message links the file, and the server grants
 * that one read because the message links it. Every route mints a per-message
 * asset URL; text then downloads and decodes it, images show it inline with
 * pinch-to-zoom, and videos stream from it by byte range into the player.
 */
export function FilePreviewSheet({
  native,
  chat,
  visible,
  threadId,
  request,
  onClose,
}: {
  readonly native: NativePersonal;
  readonly chat: ChatEnvironment;
  readonly visible: boolean;
  readonly threadId: string;
  readonly request: FileOpenRequest | null;
  readonly onClose: () => void;
}) {
  const route = request === null ? "unsupported" : filePreviewRoute(request.path);
  const window = useWindowDimensions();
  const boxHeight = Math.min(
    PREVIEW_BOX_MAX_HEIGHT,
    Math.round(window.height * PREVIEW_BOX_SCREEN_SHARE),
  );
  const resource = useMemo<AssetResource | null>(
    () =>
      visible && request !== null
        ? {
            _tag: "message-file",
            threadId: ThreadId.make(threadId),
            messageId: request.messageId,
            path: request.path,
            disposition: route === "image" || route === "video" ? "inline" : "download",
          }
        : null,
    [request, route, threadId, visible],
  );
  const urlAtom = useMemo(
    () =>
      resource === null
        ? EMPTY_ASSET_URL_ATOM
        : chat.assets.createUrl({
            environmentId: native.environmentId,
            input: { resource },
          }),
    [chat.assets, native.environmentId, resource],
  );
  const asset = assetUrlStateFromResult(useAtomValue(urlAtom), native.httpBaseUrl);
  const refreshAsset = useAtomRefresh(urlAtom);

  const textUrl = route === "text" && asset._tag === "Success" ? asset.url : null;
  const read = useFileText(textUrl);
  const imageUrl = route === "image" && asset._tag === "Success" ? asset.url : null;
  const imageSize = useDeclaredSize(imageUrl, IMAGE_PREVIEW_MAX_BYTES, "strict");
  const videoUrl = route === "video" && asset._tag === "Success" ? asset.url : null;
  const videoSize = useDeclaredSize(videoUrl, VIDEO_PREVIEW_MAX_BYTES, "lenient");

  // Retry mints a new signed URL; its token differs, so the text effect runs again.
  const retry = () => refreshAsset();

  const source: FilePreviewSource =
    route === "text"
      ? { _tag: "Text", asset, read }
      : route === "image"
        ? { _tag: "Image", asset, size: imageSize }
        : route === "video"
          ? { _tag: "Video", asset, size: videoSize }
          : { _tag: "Unsupported", asset };
  const preview = filePreviewState({ path: request?.path ?? null, source });

  const path = request?.path ?? null;
  const name = path === null ? "" : (path.split(/[\\/]/).at(-1) ?? path);

  const content = (() => {
    switch (preview._tag) {
      case "Loading":
        return (
          <View style={styles.center}>
            <ActivityIndicator color={tokens.textSecondary} />
          </View>
        );
      case "Text":
        return (
          <TextPreview text={preview.text} truncated={read._tag === "Loaded" && read.truncated} />
        );
      case "Image":
        return <ZoomableImage uri={preview.url} accessibilityLabel={name} height={boxHeight} />;
      case "Video":
        // A retry mints a new URL, so the key gives the new one a fresh player.
        return (
          <VideoPreview
            key={preview.url}
            url={preview.url}
            name={name}
            maxHeight={boxHeight}
            hls={preview.streamMode === "hls"}
            sizeBytes={preview.sizeBytes ?? null}
            onRetry={retry}
          />
        );
      case "VideoTooLarge":
        return (
          <Text style={styles.notice} accessibilityRole="alert">
            {VIDEO_TOO_LARGE_TEXT}
          </Text>
        );
      case "TooLarge":
        return (
          <Text style={styles.notice} accessibilityRole="alert">
            {FILE_PREVIEW_TOO_LARGE_TEXT}
          </Text>
        );
      case "Unsupported":
        return (
          <Text style={styles.notice} accessibilityRole="alert">
            This file can&apos;t be shown on the phone.
          </Text>
        );
      case "Denied":
        return (
          <Text style={styles.notice} accessibilityRole="alert">
            This file holds credentials or machine state, so it is never shown.
          </Text>
        );
      case "Error":
        return (
          <View style={styles.center}>
            <Text style={styles.error} accessibilityRole="alert">
              {filePreviewErrorText(preview.reason)}
            </Text>
            <Pressable onPress={retry} accessibilityRole="button" style={styles.retry}>
              <Text style={styles.retryText}>Try again</Text>
            </Pressable>
          </View>
        );
      default:
        return assertNever(preview);
    }
  })();

  return (
    <SheetShell visible={visible} title={name} onClose={onClose}>
      <View style={styles.body}>
        <Text style={styles.path} numberOfLines={2}>
          {path ?? ""}
        </Text>
        {content}
      </View>
    </SheetShell>
  );
}

function assertNever(value: never): never {
  throw new Error(`Unhandled file preview state: ${JSON.stringify(value)}`);
}

/** A short file keeps the sheet's height. A large one, or one with a very long
 * line, draws wrapped rows lazily so no Text node lays out a huge line. */
function TextPreview({ text, truncated }: { readonly text: string; readonly truncated: boolean }) {
  const rows = useMemo(() => textPreviewRows(text), [text]);
  const wraps = useMemo(() => rows.length !== text.split("\n").length, [rows, text]);
  const notice = truncated ? (
    <Text style={styles.truncated}>Showing the first 1 MB of this file.</Text>
  ) : null;
  if (text.length <= LAZY_TEXT_CHARS && !wraps) {
    return (
      <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
        <Text style={styles.code} selectable>
          {text}
        </Text>
        {notice}
      </ScrollView>
    );
  }
  return (
    <FlatList
      style={[styles.scroll, styles.lazyScroll]}
      contentContainerStyle={styles.scrollContent}
      data={rows}
      keyExtractor={(_row, index) => String(index)}
      renderItem={({ item }) => (
        <Text style={styles.code} selectable>
          {item.length === 0 ? " " : item}
        </Text>
      )}
      initialNumToRender={40}
      maxToRenderPerBatch={40}
      windowSize={9}
      ListFooterComponent={notice}
    />
  );
}

const styles = StyleSheet.create({
  body: { padding: 12, gap: 10, maxHeight: 620 },
  path: { color: tokens.textTertiary, fontSize: 12, lineHeight: 17 },
  center: { paddingVertical: 32, alignItems: "center", gap: 12 },
  notice: { color: tokens.textSecondary, fontSize: 14, lineHeight: 20, textAlign: "center" },
  error: { color: tokens.error, fontSize: 14, lineHeight: 20, textAlign: "center" },
  retry: {
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    justifyContent: "center",
  },
  retryText: { color: tokens.text, fontSize: 15, fontWeight: "500" },
  scroll: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    backgroundColor: tokens.bg,
  },
  scrollContent: { padding: 12 },
  lazyScroll: { height: 520 },
  code: { color: tokens.text, fontSize: 13, lineHeight: 19, fontFamily: "monospace" },
  truncated: {
    color: tokens.textTertiary,
    fontSize: 12,
    lineHeight: 17,
    paddingTop: 10,
  },
});
