import { MessageId, ThreadId } from "@t3tools/contracts";
import { assetUrlStateFromResult } from "@t3tools/client-runtime/state/assets";
import { useAtomValue } from "@effect/atom-react";
import { memo, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Image, Pressable, StyleSheet, Text } from "react-native";

import type { ChatEnvironment } from "./chatEnvironment";
import { inlineImageFrame } from "./inlineImageLayout";
import { useMarkInteractiveTouch } from "./messageTouch";
import type { NativePersonal } from "../personal/nativePersonalClient";
import { tokens } from "../shell/tokens";
import { IMAGE_PREVIEW_MAX_BYTES, imageSizeVerdict } from "../sheets/filePreviewModel";
import { IconPhoto } from "../ui/icons";

const IMAGE_SIZE_TIMEOUT_MS = 15_000;

export interface MessageMediaContext {
  readonly native: NativePersonal;
  readonly chat: ChatEnvironment;
  readonly threadId: string;
  readonly messageId: string;
}

type SizeCheckState =
  | { readonly url: string; readonly status: "ready" }
  | { readonly url: string; readonly status: "failed" };

/**
 * Verifies the image's Content-Length before handing the signed URL to Android's image decoder,
 * matching FilePreviewSheet so an oversized file falls back to a chip instead of decoding whole.
 */
function useInlineImageSizeCheck(url: string | null): "pending" | "ready" | "failed" {
  const [state, setState] = useState<SizeCheckState | null>(null);
  useEffect(() => {
    if (url === null) return;
    let active = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), IMAGE_SIZE_TIMEOUT_MS);
    fetch(url, { method: "HEAD", signal: controller.signal, cache: "no-store" })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const verdict = imageSizeVerdict(
          response.headers.get("content-length"),
          IMAGE_PREVIEW_MAX_BYTES,
        );
        return verdict === "ready" ? "ready" : "failed";
      })
      .then((status) => {
        if (active) setState({ url, status });
      })
      .catch(() => {
        if (active) setState({ url, status: "failed" });
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      active = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [url]);

  if (url === null || state === null || state.url !== url) return "pending";
  return state.status;
}

/**
 * An image linked or embedded in an assistant message: loads and displays inline automatically,
 * sized from the server's reported header dimensions. Tapping opens the full zoomable preview
 * sheet; if the file is missing, protected, oversized or unreadable, falls back to a tappable
 * file chip so the sheet can still report why.
 */
export const MessageImageCard = memo(function MessageImageCard({
  media,
  path,
  name,
  label,
  onPress,
}: {
  readonly media: MessageMediaContext;
  readonly path: string;
  readonly name: string;
  readonly label: string;
  readonly onPress: (() => void) | undefined;
}) {
  const markInteractive = useMarkInteractiveTouch();
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const urlAtom = useMemo(
    () =>
      media.chat.assets.createUrl({
        environmentId: media.native.environmentId,
        input: {
          resource: {
            _tag: "message-file",
            threadId: ThreadId.make(media.threadId),
            messageId: MessageId.make(media.messageId),
            path,
            disposition: "inline",
          },
        },
      }),
    [media.chat.assets, media.messageId, media.native.environmentId, media.threadId, path],
  );
  const asset = assetUrlStateFromResult(useAtomValue(urlAtom), media.native.httpBaseUrl);
  const signedUrl = asset._tag === "Success" ? asset.url : null;
  const sizeCheck = useInlineImageSizeCheck(signedUrl);

  const fallbackChip = (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={`Open ${name}`}
      onPressIn={markInteractive}
      onPress={onPress}
      style={({ pressed }) => [styles.chipButton, pressed ? styles.chipPressed : null]}
    >
      <IconPhoto size={15} color={tokens.textSecondary} strokeWidth={1.75} />
      <Text style={styles.chipName} numberOfLines={1}>
        {name}
      </Text>
    </Pressable>
  );

  if (asset._tag === "Failure" || sizeCheck === "failed") {
    return fallbackChip;
  }
  if (signedUrl !== null && failedUrl === signedUrl) {
    return fallbackChip;
  }

  const frame = inlineImageFrame(asset._tag === "Success" ? asset.imageDimensions : undefined);
  const ready = signedUrl !== null && sizeCheck === "ready";

  return (
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={label || name}
      onPressIn={markInteractive}
      onPress={onPress}
      style={({ pressed }) => [
        styles.card,
        { width: frame.width, height: frame.height },
        pressed ? styles.cardPressed : null,
      ]}
    >
      {ready ? (
        <Image
          source={{ uri: signedUrl }}
          style={StyleSheet.absoluteFill}
          resizeMode="contain"
          resizeMethod="resize"
          fadeDuration={120}
          accessibilityLabel={label || name}
          onError={() => setFailedUrl(signedUrl)}
        />
      ) : (
        <ActivityIndicator size="small" color={tokens.textSecondary} />
      )}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  card: {
    maxWidth: "100%",
    marginVertical: 4,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    backgroundColor: tokens.bg,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  cardPressed: { opacity: 0.85 },
  chipButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    maxWidth: "100%",
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    backgroundColor: tokens.fillMuted,
  },
  chipPressed: { opacity: 0.72 },
  chipName: { color: tokens.textSecondary, fontSize: 13, flexShrink: 1 },
});
