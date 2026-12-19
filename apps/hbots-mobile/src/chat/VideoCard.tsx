import type { ChatAttachment } from "@t3tools/contracts";
import { assetUrlStateFromResult } from "@t3tools/client-runtime/state/assets";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { videoMimeType } from "@t3tools/shared/video";
import { memo, useCallback, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";

import type { ChatEnvironment } from "./chatEnvironment";
import { useMarkInteractiveTouch } from "./messageTouch";
import type { NativePersonal } from "../personal/nativePersonalClient";
import { tokens } from "../shell/tokens";
import {
  VIDEO_PREVIEW_MAX_BYTES,
  VIDEO_TOO_LARGE_TEXT,
  filePreviewErrorText,
  videoHlsUrlFromAssetUrl,
} from "../sheets/filePreviewModel";
import { SheetShell } from "../sheets/SheetShell";
import { VideoPreview } from "../sheets/VideoPreview";
import { IconPlayerPlayFilled, IconVideo } from "../ui/icons";

const VIDEO_MAX_HEIGHT = 480;

/**
 * A video in a chat message: a dark 16:9 card with a play button and the file's name. It loads
 * nothing while the list scrolls (no player, no frame decode); a tap opens the player.
 */
export const VideoPosterCard = memo(function VideoPosterCard({
  name,
  onPress,
}: {
  readonly name: string;
  readonly onPress: (() => void) | undefined;
}) {
  const markInteractive = useMarkInteractiveTouch();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Play video ${name}`}
      onPressIn={markInteractive}
      onPress={onPress}
      style={({ pressed }) => [styles.card, pressed ? styles.cardPressed : null]}
    >
      <View style={styles.play}>
        <IconPlayerPlayFilled size={24} color={tokens.primaryText} />
      </View>
      <View style={styles.label}>
        <IconVideo size={14} color={tokens.textSecondary} strokeWidth={1.75} />
        <Text style={styles.name} numberOfLines={1}>
          {name}
        </Text>
      </View>
    </Pressable>
  );
});

type FileAttachment = Exclude<ChatAttachment, { readonly type: "image" }>;

/**
 * A video sent as an attachment. The card opens a sheet with the player; the attachment's URL is
 * minted only once the sheet opens, so a long chat of videos mints nothing while it scrolls.
 */
export function VideoAttachmentCard({
  native,
  chat,
  attachment,
}: {
  readonly native: NativePersonal;
  readonly chat: ChatEnvironment;
  readonly attachment: FileAttachment;
}) {
  const [open, setOpen] = useState(false);
  // The sheet (and its gesture and keyboard hooks) is created on the first tap, so a chat of many
  // videos costs one plain card per row while it scrolls. It stays after that so it can animate
  // out; the player inside exists only while the sheet is open.
  const [opened, setOpened] = useState(false);
  const show = useCallback(() => {
    setOpened(true);
    setOpen(true);
  }, []);
  const hide = useCallback(() => setOpen(false), []);
  return (
    <>
      <VideoPosterCard name={attachment.name} onPress={show} />
      {opened ? (
        <SheetShell visible={open} title={attachment.name} onClose={hide}>
          {open ? (
            <AttachmentVideoBody native={native} chat={chat} attachment={attachment} />
          ) : null}
        </SheetShell>
      ) : null}
    </>
  );
}

function AttachmentVideoBody({
  native,
  chat,
  attachment,
}: {
  readonly native: NativePersonal;
  readonly chat: ChatEnvironment;
  readonly attachment: FileAttachment;
}) {
  const tooLarge = attachment.sizeBytes > VIDEO_PREVIEW_MAX_BYTES;
  // The server serves an attachment inline only for a video type, so a generic type is named
  // from the file's extension; anything else would come back as a download.
  const mimeType =
    videoMimeType({ name: attachment.name, mimeType: attachment.mimeType }) ??
    videoMimeType({ name: attachment.name, mimeType: "" }) ??
    attachment.mimeType;
  const urlAtom = useMemo(
    () =>
      chat.assets.createUrl({
        environmentId: native.environmentId,
        input: {
          resource: {
            _tag: "attachment",
            attachmentId: attachment.id,
            fileName: attachment.name,
            mimeType,
            disposition: "inline",
          },
        },
      }),
    [attachment.id, attachment.name, chat.assets, mimeType, native.environmentId],
  );
  const asset = assetUrlStateFromResult(useAtomValue(urlAtom), native.httpBaseUrl);
  const refresh = useAtomRefresh(urlAtom);

  switch (asset._tag) {
    case "Loading":
      return (
        <View style={styles.center}>
          <ActivityIndicator color={tokens.textSecondary} />
        </View>
      );
    case "Success": {
      const hlsUrl = tooLarge ? videoHlsUrlFromAssetUrl(asset.url) : null;
      if (tooLarge && hlsUrl === null) {
        return (
          <Text style={styles.notice} accessibilityRole="alert">
            {VIDEO_TOO_LARGE_TEXT}
          </Text>
        );
      }
      const playUrl = hlsUrl ?? asset.url;
      return (
        <View style={styles.body}>
          <VideoPreview
            key={playUrl}
            url={playUrl}
            name={attachment.name}
            maxHeight={VIDEO_MAX_HEIGHT}
            hls={hlsUrl !== null}
            sizeBytes={tooLarge ? attachment.sizeBytes : null}
            onRetry={refresh}
          />
        </View>
      );
    }
    default:
      return (
        <View style={styles.center}>
          <Text style={styles.error} accessibilityRole="alert">
            {filePreviewErrorText(asset.notFound === true ? "not-found" : "open-failed")}
          </Text>
          <Pressable onPress={refresh} accessibilityRole="button" style={styles.retry}>
            <Text style={styles.retryText}>Try again</Text>
          </Pressable>
        </View>
      );
  }
}

const styles = StyleSheet.create({
  card: {
    width: 240,
    maxWidth: "100%",
    aspectRatio: 16 / 9,
    marginVertical: 4,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    backgroundColor: "#000",
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  cardPressed: { opacity: 0.8 },
  play: {
    width: 52,
    height: 52,
    borderRadius: 26,
    backgroundColor: tokens.primary,
    alignItems: "center",
    justifyContent: "center",
    paddingLeft: 3,
  },
  label: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    backgroundColor: "rgba(15,15,14,0.82)",
  },
  name: { flexShrink: 1, color: tokens.text, fontSize: 13 },
  body: { padding: 12 },
  center: { paddingVertical: 32, alignItems: "center", gap: 12 },
  notice: {
    color: tokens.textSecondary,
    fontSize: 14,
    lineHeight: 20,
    textAlign: "center",
    padding: 16,
  },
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
});
