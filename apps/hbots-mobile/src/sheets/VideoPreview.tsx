import { useEvent } from "expo";
import { useVideoPlayer, VideoView, type VideoPlayer, type VideoSource } from "expo-video";
import { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";

import { tokens } from "../shell/tokens";
import { IconVolume, IconVolumeOff } from "../ui/icons";
import {
  VIDEO_LOAD_FAILED_HINT,
  VIDEO_LOAD_FAILED_TITLE,
  VIDEO_UNPLAYABLE_HINT,
  VIDEO_UNPLAYABLE_TITLE,
  formatVideoSize,
  videoErrorKind,
} from "./filePreviewModel";
import { videoBoxHeight } from "./videoLayout";

/**
 * Plays one video from a signed asset URL. The player streams it: it asks the server for byte
 * ranges as it plays and seeks, so the file is never held whole in memory. Nothing plays until
 * the play button is pressed. The native controls give play/pause, the seek bar and fullscreen;
 * the row underneath adds mute, which those controls lack.
 */
export function VideoPreview({
  url,
  name,
  maxHeight,
  hls = false,
  sizeBytes = null,
  onRetry,
}: {
  readonly url: string;
  readonly name: string;
  readonly maxHeight: number;
  readonly hls?: boolean;
  readonly sizeBytes?: number | null;
  readonly onRetry: () => void;
}) {
  // No caching: a 1-hour signed URL changes on every mint, so a cache entry would never be reused.
  const source = useMemo<VideoSource>(
    () => ({ uri: url, useCaching: false, ...(hls ? { contentType: "hls" as const } : {}) }),
    [hls, url],
  );
  const player = useVideoPlayer(source, (created) => {
    created.loop = false;
    created.muted = false;
  });
  const { status, error } = useEvent(player, "statusChange", {
    status: player.status,
    error: undefined,
  });
  const { muted } = useEvent(player, "mutedChange", { muted: player.muted });
  const { videoTrack } = useEvent(player, "videoTrackChange", {
    videoTrack: player.videoTrack,
  });
  const [width, setWidth] = useState(0);
  const height = videoBoxHeight({
    width,
    maxHeight,
    track: videoTrack?.size ?? null,
  });

  if (status === "error") {
    // The native error text is not shown: it can quote the signed URL.
    const unplayable = videoErrorKind(error?.message) === "unplayable";
    return (
      <View style={styles.failed} accessibilityRole="alert">
        <Text style={styles.failedTitle}>
          {unplayable ? VIDEO_UNPLAYABLE_TITLE : VIDEO_LOAD_FAILED_TITLE}
        </Text>
        <Text style={styles.failedHint}>
          {unplayable ? VIDEO_UNPLAYABLE_HINT : VIDEO_LOAD_FAILED_HINT}
        </Text>
        <Pressable onPress={onRetry} accessibilityRole="button" style={styles.retry}>
          <Text style={styles.retryText}>Try again</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View>
      <View
        style={[styles.box, { height }]}
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      >
        <VideoView
          player={player}
          style={StyleSheet.absoluteFill}
          nativeControls
          contentFit="contain"
          fullscreenOptions={{ enable: true }}
          accessibilityLabel={`Video ${name}`}
        />
        {status === "loading" ? (
          <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.loading]}>
            <ActivityIndicator color={tokens.textSecondary} />
          </View>
        ) : null}
      </View>
      <View style={[styles.row, hls ? styles.rowSpread : null]}>
        {hls ? (
          <Text style={styles.streamBadge} numberOfLines={1}>
            {sizeBytes !== null
              ? `Streaming 720p · ${formatVideoSize(sizeBytes)}`
              : "Streaming 720p"}
          </Text>
        ) : null}
        <Pressable
          onPress={() => {
            toggleMuted(player);
          }}
          accessibilityRole="switch"
          accessibilityLabel="Mute"
          accessibilityState={{ checked: muted }}
          style={({ pressed }) => [styles.mute, pressed ? styles.mutePressed : null]}
        >
          {muted ? (
            <IconVolumeOff size={18} color={tokens.textSecondary} strokeWidth={1.75} />
          ) : (
            <IconVolume size={18} color={tokens.textSecondary} strokeWidth={1.75} />
          )}
          <Text style={styles.muteText}>{muted ? "Muted" : "Sound on"}</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** The player is a native object; setting `muted` is how expo-video changes it. */
function toggleMuted(player: VideoPlayer): void {
  player.muted = !player.muted;
}

const styles = StyleSheet.create({
  box: {
    width: "100%",
    overflow: "hidden",
    borderRadius: 12,
    backgroundColor: "#000",
  },
  loading: { alignItems: "center", justifyContent: "center" },
  row: { flexDirection: "row", justifyContent: "flex-end", alignItems: "center", paddingTop: 8 },
  rowSpread: { justifyContent: "space-between" },
  streamBadge: { color: tokens.textTertiary, fontSize: 12, flexShrink: 1, marginRight: 8 },
  mute: {
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  mutePressed: { backgroundColor: "rgba(255,255,255,0.06)" },
  muteText: { color: tokens.textSecondary, fontSize: 14 },
  failed: { paddingVertical: 28, alignItems: "center", gap: 8 },
  failedTitle: { color: tokens.text, fontSize: 16, fontWeight: "600", textAlign: "center" },
  failedHint: { color: tokens.textSecondary, fontSize: 14, lineHeight: 20, textAlign: "center" },
  retry: {
    marginTop: 6,
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    justifyContent: "center",
  },
  retryText: { color: tokens.text, fontSize: 15, fontWeight: "500" },
});
