import {
  approvalThreadIdOf,
  buildBotSummaries,
  filterBotSummaries,
  isBotWorking,
  partitionPinnedSummaries,
  type BotSummary,
} from "@hbots/personal-client/bots/botSummaries";
import { threadIdsWaitingOnBackground } from "@hbots/personal-client/conversation/delegationModel";
import { useCtoTilePublisher } from "../tile/ctoTile";
import {
  buildChatsSnapshot,
  partitionPinnedSnapshotRows,
  readChatsSnapshot,
  writeChatsSnapshot,
  type ChatsSnapshot,
} from "@hbots/personal-client/bots/chatsSnapshot";
import { formatRelativeTime } from "@hbots/personal-client/bots/relativeTime";
import { previewOf, snapshotPreviewLabel } from "@hbots/personal-client/bots/botRowModel";
import { unreadChatsByBot, unreadChatsLabel } from "@hbots/personal-client/bots/unreadChats";
import { useChatSeenState } from "../bots/useThreadsClocks";
import {
  currentProgressNote,
  currentTurnHasToolStep,
} from "@hbots/personal-client/bots/workingProgress";
import {
  isBotPinned,
  PersonalBotId,
  ThreadId,
  type PersonalBot,
  type PersonalBotNotificationMute,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useIsFocused } from "@react-navigation/native";
import { IconHierarchy, IconPlus, IconSearch, IconSettings } from "../ui/icons";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AccessibilityInfo,
  Animated,
  Easing,
  KeyboardAvoidingView,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";

import type { NativePersonal } from "../personal/nativePersonalClient";
import { reportPerf } from "../crash/crashReporter";
import { processStartAt } from "../personal/processStart";
import { noteStartMark, takeStartReport } from "../personal/startPerf";
import { useBotShells } from "../personal/useBotShells";
import { mergePersonalGroups } from "@hbots/personal-client/groups/personalGroups";
import { GroupAvatarCluster } from "../groups/GroupAvatarCluster";
import { botRowStatus } from "../bots/botThreadsModel";
import { groupChatsSections } from "../groups/groupScreenModel";
import { SwipeToDeleteRow } from "../components/SwipeToDeleteRow";
import { closeAllSwipeRows, touchOutsideSwipeRows } from "../components/swipeDeleteRows";
import { BotActionsSheet } from "../sheets/BotActionsSheet";
import { NewChatSheet } from "../sheets/NewChatSheet";
import { RenameChatSheet } from "../sheets/RenameChatSheet";
import { SnoozeSheet } from "../sheets/SnoozeSheet";
import type { ChatEnvironment } from "../chat/chatEnvironment";
import type { UpdateSnapshot } from "../updater";
import { useReducedMotion } from "../motion/useReducedMotion";
import { BotAvatar } from "./BotAvatar";
import { InAppBannerHost } from "./InAppBannerHost";
import type { InAppBannerFeed } from "./inAppBannerFeed";
import { NewItemsSheet } from "./NewItemsSheet";
import { botsHomeState, botTapTarget, groupsSectionVisible } from "./botsHomeState";
import {
  clampDragDx,
  classifyRelease,
  DRAG_SLOP_DP,
  dropIndex,
  moveTo,
  PINNED_TILE_STEP,
  type PinnedDrag,
  pinnedRenderOrder,
  pinnedRestX,
  pinnedSettleOffset,
  sameOrder,
} from "./pinnedOrderModel";
import { PersonalOfflineBanner } from "./PersonalOfflineBanner";
import { ServerUpdateBanner } from "./ServerUpdateBanner";
import { UpdatePermissionBanner } from "./UpdatePermissionBanner";
import { PersonalUsageStrip } from "./PersonalUsageStrip";
import { SystemStatsLine } from "./SystemStatsLine";
import { tokens } from "./tokens";
import { useLinkFreshness } from "../chat/useLinkFreshness";
import { useNow } from "../chat/useNow";

const SKELETON_ROWS = 4;
/** A phone that never reaches live data still sends its start marks after this wait. */
const START_REPORT_WAIT_MS = 15_000;

function sendStartReport(): void {
  const body = takeStartReport(processStartAt());
  if (body !== null) reportPerf(body);
}

const LIFT_SCALE = 1.1;
const SETTLE_MS = 180;
const REDUCED_MS = 60;

function pinnedSpring(value: Animated.Value, toValue: number, reduceMotion: boolean) {
  return reduceMotion
    ? Animated.timing(value, { toValue, duration: REDUCED_MS, useNativeDriver: true })
    : Animated.spring(value, {
        toValue,
        stiffness: 420,
        damping: 32,
        mass: 1,
        useNativeDriver: true,
      });
}

function useScreenReader(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let active = true;
    AccessibilityInfo.isScreenReaderEnabled().then(
      (value) => {
        if (active) setEnabled(value);
      },
      () => undefined,
    );
    const subscription = AccessibilityInfo.addEventListener("screenReaderChanged", setEnabled);
    return () => {
      active = false;
      subscription.remove();
    };
  }, []);
  return enabled;
}

function PinnedTile({
  summary,
  now,
  live,
  slot,
  renderIndex,
  count,
  restX,
  reduceMotion,
  onPress,
  onDragState,
  onDrop,
  onMove,
  onOpenActions,
}: {
  readonly summary: BotSummary;
  readonly now: number;
  /** False while the list is a saved copy. */
  readonly live: boolean;
  /** The tile's place in the order on screen. */
  readonly slot: number;
  /** Where the strip mounts this tile; changes only when the mount order is reset. */
  readonly renderIndex: number;
  readonly count: number;
  /** The translateX that puts this tile where it belongs right now (see pinnedRestX). */
  readonly restX: number;
  readonly reduceMotion: boolean;
  readonly onPress: () => void;
  readonly onDragState: (drag: PinnedDrag | null) => void;
  readonly onDrop: (botId: string, to: number) => void;
  readonly onMove: (delta: -1 | 1) => void;
  readonly onOpenActions: () => void;
}) {
  const status = botRowStatus(summary, now, live);
  const badge =
    status.tone === "review"
      ? "attention"
      : !isBotWorking(summary)
        ? null
        : live
          ? "working"
          : "wasWorking";
  const unread = summary.unreadChats ?? 0;
  const botId = summary.bot.botId as string;
  // The responder is created once, so it reads the current props from here.
  const latest = useRef({ onDrop, onDragState, onOpenActions, slot, count, restX, reduceMotion });
  useEffect(() => {
    latest.current = { onDrop, onDragState, onOpenActions, slot, count, restX, reduceMotion };
  });
  // x is the tile's whole sideways position: its slot, the reflow slide and the
  // finger. It is never reset, so a committed reorder has nothing to snap.
  const [x] = useState(() => new Animated.Value(restX));
  const [scale] = useState(() => new Animated.Value(1));
  const [raised, setRaised] = useState(false);
  const lifted = useRef(false);
  const dragging = useRef(false);
  const settling = useRef(false);
  const suppressPress = useRef(false);
  const releaseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fromSlot = useRef(0);
  const hoverSlot = useRef(0);
  const startX = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const springTo = (value: Animated.Value, toValue: number) =>
    pinnedSpring(value, toValue, latest.current.reduceMotion);

  // The mount order was reset (new set of bots, screen hidden or a screen
  // reader on), so the layout moved this view: jump x with it, before paint.
  const mountedAt = useRef(renderIndex);
  useLayoutEffect(() => {
    if (mountedAt.current === renderIndex) return;
    mountedAt.current = renderIndex;
    x.stopAnimation();
    x.setValue(restX);
  }, [x, renderIndex, restX]);

  // Follow the slot and the reflow slide whenever this tile is not in the hand.
  useEffect(() => {
    if (lifted.current || settling.current) return;
    const animation = pinnedSpring(x, restX, reduceMotion);
    animation.start();
    return () => animation.stop();
  }, [x, restX, reduceMotion]);

  const endLift = () => {
    if (releaseTimer.current !== null) {
      clearTimeout(releaseTimer.current);
      releaseTimer.current = null;
    }
    lifted.current = false;
    dragging.current = false;
  };

  // Cancel: the tile and its neighbours spring back and nothing is saved.
  const resetLift = (openActions: boolean) => {
    if (!lifted.current) return;
    endLift();
    springTo(x, startX.current).start();
    springTo(scale, 1).start(() => {
      if (mounted.current && !lifted.current) setRaised(false);
    });
    latest.current.onDragState(null);
    if (openActions) latest.current.onOpenActions();
  };

  // Drop: glide from the finger into the hover slot, then commit the order.
  // The landing x equals pinnedRestX for the new slot, so the commit is still.
  const settle = (from: number, hover: number) => {
    endLift();
    settling.current = true;
    const timing = (value: Animated.Value, toValue: number) =>
      Animated.timing(value, {
        toValue,
        duration: latest.current.reduceMotion ? REDUCED_MS : SETTLE_MS,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      });
    Animated.parallel([
      timing(x, startX.current + pinnedSettleOffset(from, hover)),
      timing(scale, 1),
    ]).start(() => {
      settling.current = false;
      if (!mounted.current) return;
      // One batch: the new order, the cleared drag and the lowered tile.
      latest.current.onDrop(botId, hover);
      latest.current.onDragState(null);
      setRaised(false);
      // If the order did not change after all, restX held: glide back to it.
      setTimeout(() => {
        if (mounted.current && !lifted.current && !settling.current) {
          springTo(x, latest.current.restX).start();
        }
      }, 120);
    });
  };

  const endPress = () => {
    if (!lifted.current || dragging.current) return;
    // A pan grant in this same gesture should win over the sheet.
    if (releaseTimer.current !== null) clearTimeout(releaseTimer.current);
    releaseTimer.current = setTimeout(() => {
      releaseTimer.current = null;
      if (!lifted.current || dragging.current) return;
      resetLift(classifyRelease(0, false) === "sheet");
    }, 0);
  };

  const responder = useRef(
    // eslint-disable-next-line react/refs -- the responder is created once
    PanResponder.create({
      onMoveShouldSetPanResponder: (_event, gesture) =>
        lifted.current && Math.abs(gesture.dx) > DRAG_SLOP_DP,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => {
        dragging.current = true;
        if (releaseTimer.current !== null) {
          clearTimeout(releaseTimer.current);
          releaseTimer.current = null;
        }
      },
      onPanResponderMove: (_event, gesture) => {
        if (!lifted.current) return;
        const dx = clampDragDx(gesture.dx, fromSlot.current, latest.current.count);
        x.setValue(startX.current + dx);
        const hover = dropIndex(dx, PINNED_TILE_STEP, fromSlot.current, latest.current.count);
        // React only hears about the drag when the hover slot changes.
        if (hover !== hoverSlot.current) {
          hoverSlot.current = hover;
          latest.current.onDragState({ from: fromSlot.current, hover });
        }
      },
      onPanResponderRelease: (_event, gesture) => {
        if (!lifted.current) return;
        const from = fromSlot.current;
        const hover = hoverSlot.current;
        if (classifyRelease(gesture.dx, true) === "reorder" && hover !== from) {
          settle(from, hover);
        } else {
          resetLift(false);
        }
      },
      onPanResponderTerminate: () => resetLift(false),
    }),
  ).current;
  return (
    <Animated.View
      style={[
        styles.pinnedTileWrap,
        raised ? styles.pinnedTileWrapRaised : null,
        { transform: [{ translateX: x }, { scale }] },
      ]}
      // eslint-disable-next-line react/refs -- pan handlers are stable for the component lifetime
      {...responder.panHandlers}
    >
      <Pressable
        onPressIn={() => {
          suppressPress.current = false;
        }}
        onPress={() => {
          if (suppressPress.current) return;
          onPress();
        }}
        onLongPress={() => {
          if (settling.current) return;
          suppressPress.current = true;
          lifted.current = true;
          dragging.current = false;
          fromSlot.current = latest.current.slot;
          hoverSlot.current = latest.current.slot;
          startX.current = latest.current.restX;
          x.stopAnimation();
          x.setValue(startX.current);
          setRaised(true);
          springTo(scale, LIFT_SCALE).start();
          latest.current.onDragState({ from: fromSlot.current, hover: hoverSlot.current });
        }}
        onPressOut={endPress}
        delayLongPress={300}
        accessibilityRole="button"
        accessibilityLabel={`${summary.bot.name}${badge === null ? "" : `, ${status.label}`}${unread > 0 ? `, ${unreadChatsLabel(unread)}` : ""}`}
        accessibilityHint="Long press and drag to reorder"
        accessibilityActions={[
          { name: "moveLeft", label: "Move left" },
          { name: "moveRight", label: "Move right" },
        ]}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === "moveLeft") onMove(-1);
          if (event.nativeEvent.actionName === "moveRight") onMove(1);
        }}
        style={styles.tile}
      >
        <View style={styles.tileAvatarBox}>
          <BotAvatar
            shape={summary.bot.avatarShape}
            color={summary.bot.avatarColor}
            size={56}
            label={summary.bot.name}
          />
          {badge !== null ? (
            <View
              style={[
                styles.tileBadge,
                badge === "attention" ? styles.tileBadgeAttention : styles.tileBadgeWorking,
                badge === "wasWorking" ? styles.staleDot : null,
              ]}
            />
          ) : null}
          {unread > 0 ? <View style={styles.tileUnread} /> : null}
        </View>
        <Text style={styles.tileName} numberOfLines={1} maxFontSizeMultiplier={1.3}>
          {summary.bot.name}
        </Text>
        <Text style={styles.tileModel} numberOfLines={1} maxFontSizeMultiplier={1.3}>
          {summary.modelShortLabel ?? " "}
        </Text>
      </Pressable>
    </Animated.View>
  );
}

function BotRow({
  summary,
  now,
  live,
  last,
  onPress,
  onLongPress,
}: {
  readonly summary: BotSummary;
  readonly now: number;
  readonly live: boolean;
  readonly last: boolean;
  readonly onPress: () => void;
  readonly onLongPress: () => void;
}) {
  const status = botRowStatus(summary, now, live);
  const unread = summary.unreadChats ?? 0;
  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      delayLongPress={350}
      accessibilityRole="button"
      accessibilityLabel={`${summary.bot.name}${summary.modelShortLabel === null ? "" : `, ${summary.modelShortLabel}`}, ${status.label}, ${previewOf(summary, () => "Task update")}${unread > 0 ? `, ${unreadChatsLabel(unread)}` : ""}`}
      accessibilityHint="Opens the chat"
      android_ripple={{ color: "rgba(255,255,255,0.08)" }}
      style={[styles.row, last ? styles.rowLast : null]}
    >
      <BotAvatar
        shape={summary.bot.avatarShape}
        color={summary.bot.avatarColor}
        size={56}
        label={summary.bot.name}
      />
      <View style={styles.rowBody}>
        <View style={styles.rowTop}>
          <Text style={styles.rowName} numberOfLines={1} maxFontSizeMultiplier={1.6}>
            {summary.bot.name}
          </Text>
          <View style={[styles.rowExtra, isBotWorking(summary) ? styles.rowExtraDot : null]}>
            {summary.modelShortLabel !== null ? (
              <Text style={styles.rowModel} numberOfLines={1} maxFontSizeMultiplier={1.6}>
                {summary.modelShortLabel}
              </Text>
            ) : null}
            {isBotWorking(summary) ? (
              <View style={[styles.liveDot, live ? null : styles.staleDot]} />
            ) : null}
          </View>
          {summary.lastActivityMs !== null ? (
            <Text style={styles.rowTime} maxFontSizeMultiplier={1.6}>
              {formatRelativeTime(summary.lastActivityMs, now)}
            </Text>
          ) : null}
        </View>
        <View style={styles.rowStatusLine}>
          {status.tone === "waiting" ? <View style={styles.waitingRing} /> : null}
          <Text
            style={[
              styles.rowStatus,
              { color: status.tone === "review" ? tokens.reviewText : tokens.textSecondary },
            ]}
            numberOfLines={1}
            maxFontSizeMultiplier={1.6}
          >
            {status.label}
          </Text>
          {unread > 0 ? (
            <View style={styles.unreadBadge}>
              <Text style={styles.unreadText} maxFontSizeMultiplier={1.3}>
                {unread > 99 ? "99+" : unread}
              </Text>
            </View>
          ) : null}
        </View>
        <Text style={styles.rowPreview} numberOfLines={1} maxFontSizeMultiplier={1.6}>
          {previewOf(summary, () => "Task update")}
        </Text>
      </View>
    </Pressable>
  );
}

function GroupChatRow({
  row,
  live,
  bots,
  onPress,
}: {
  readonly live: boolean;
  readonly row: ReturnType<typeof groupChatsSections>["groups"][number];
  readonly bots: ReadonlyArray<PersonalBot>;
  readonly onPress: () => void;
}) {
  const byId = new Map(bots.map((bot) => [bot.botId as string, bot] as const));
  const members = row.memberIds.flatMap((botId) => {
    const bot = byId.get(botId);
    return bot === undefined ? [] : [bot];
  });
  const statusLabel = row.live && !live ? "Was working" : row.statusLabel;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${row.name}, ${row.subtitle}, ${statusLabel}`}
      style={({ pressed }) => [styles.groupRow, pressed ? styles.groupRowPressed : null]}
    >
      <GroupAvatarCluster bots={members} memberCount={row.memberIds.length} size={40} />
      <View style={styles.groupRowText}>
        <View style={styles.groupRowTitleLine}>
          <Text style={styles.groupRowName} numberOfLines={1}>
            {row.name}
          </Text>
          <Text style={styles.groupRowTime}>{row.timeLabel}</Text>
        </View>
        <Text style={styles.groupRowPreview} numberOfLines={1}>
          {row.preview}
        </Text>
        <View style={styles.groupRowStatusLine}>
          <View
            style={[
              styles.groupStatusDot,
              row.live
                ? live
                  ? styles.groupStatusLive
                  : null
                : row.tone === "review"
                  ? styles.groupStatusReview
                  : null,
            ]}
          />
          <Text style={styles.groupRowStatus} numberOfLines={1}>
            {`${row.subtitle} · ${statusLabel}`}
          </Text>
        </View>
      </View>
    </Pressable>
  );
}

function SnapshotRow({
  row,
  now,
  last,
  onPress,
}: {
  readonly row: ChatsSnapshot["rows"][number];
  readonly now: number;
  readonly last: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${row.name}, ${row.preview.length > 0 ? row.preview : "No chats yet"}`}
      accessibilityHint="Opens the chat"
      android_ripple={{ color: "rgba(255,255,255,0.08)" }}
      style={[styles.row, last ? styles.rowLast : null]}
    >
      <BotAvatar shape={row.avatarShape} color={row.avatarColor} size={56} label={row.name} />
      <View style={styles.rowBody}>
        <View style={styles.rowTop}>
          <Text style={styles.rowName} numberOfLines={1}>
            {row.name}
          </Text>
          {row.previewAtMs !== null ? (
            <Text style={styles.rowTime}>{formatRelativeTime(row.previewAtMs, now)}</Text>
          ) : null}
        </View>
        <Text style={[styles.rowStatus, { color: tokens.textSecondary }]} numberOfLines={1}>
          {row.subtitle}
        </Text>
        <Text style={styles.rowPreview} numberOfLines={1}>
          {row.preview.length > 0 ? row.preview : "No chats yet"}
        </Text>
      </View>
    </Pressable>
  );
}

function Skeleton() {
  return (
    <View style={styles.skeleton}>
      {Array.from({ length: SKELETON_ROWS }, (_, index) => (
        <View key={index} style={styles.row}>
          <View style={styles.skeletonAvatar} />
          <View style={styles.rowBody}>
            <View style={[styles.skeletonLine, { width: "42%" }]} />
            <View style={[styles.skeletonLine, { width: "68%" }]} />
            <View style={[styles.skeletonLine, { width: "80%" }]} />
          </View>
        </View>
      ))}
    </View>
  );
}

interface NewChatTarget {
  readonly botId: string;
  readonly botName: string;
}

export function BotsScreen({
  native,
  chat,
  banners,
  installedVersion,
  update,
  onOpenInstallPermission,
  onOpenChat,
  onOpenChats,
  onOpenGroup,
  onOpenTeam,
  onOpenSettings,
}: {
  readonly native: NativePersonal;
  readonly chat: ChatEnvironment;
  readonly banners: InAppBannerFeed;
  readonly installedVersion: string;
  readonly update: UpdateSnapshot | null;
  readonly onOpenInstallPermission: () => void;
  readonly onOpenChat: (botId: string, threadId: string) => void;
  readonly onOpenChats: (botId: string) => void;
  readonly onOpenGroup: (groupId: string) => void;
  readonly onOpenTeam: () => void;
  readonly onOpenSettings: () => void;
}) {
  const environmentId = native.environmentId;
  const list = native.bots.usePersonalBotsList(environmentId);
  useCtoTilePublisher(list.data?.bots ?? null);
  const routines = native.bots.usePersonalRoutinesList(environmentId);
  // Tasks whose turn ended but that still run on background work: their bot is
  // "Working in background", not "Ready" (1.67.55).
  const taskFeed = native.bots.usePersonalTasks(environmentId);
  const backgroundThreadIds = useMemo(
    () => threadIdsWaitingOnBackground(taskFeed.data === null ? [] : [...taskFeed.data.values()]),
    [taskFeed.data],
  );
  const groupsList = native.groups.usePersonalGroupsList(environmentId);
  const { feed: groupsFeed } = native.groups.usePersonalGroupsFeed(environmentId);
  const providers = native.useProviders();
  const botShells = useBotShells(native, environmentId);
  const live =
    useLinkFreshness(native, { subject: environmentId, synced: botShells.fresh }) === "live";
  const connection = native.useConnectionState();
  const [snapshot, setSnapshot] = useState<ChatsSnapshot | null>(() =>
    readChatsSnapshot(native.client.ports.kv, environmentId),
  );
  const now = useNow();
  const groupSections = useMemo(() => {
    const merged = mergePersonalGroups(groupsList.data, groupsFeed);
    return groupChatsSections({
      groups: merged.groups,
      archivedGroups: merged.archivedGroups,
      rounds: merged.rounds,
      bots: list.data?.bots ?? [],
      nowMs: now,
    });
  }, [groupsFeed, groupsList.data, list.data?.bots, now]);
  const showGroups = groupsSectionVisible({
    groups: groupSections.groups.length,
    archived: groupSections.archived.length,
  });
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [actionBot, setActionBot] = useState<BotSummary | null>(null);
  const [newChatBot, setNewChatBot] = useState<NewChatTarget | null>(null);
  const [renameTarget, setRenameTarget] = useState<BotSummary | null>(null);
  const [snoozeTarget, setSnoozeTarget] = useState<BotSummary | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const archiveThread = native.client.useAtomCommand(native.bots.personalBotArchiveThread, {
    reportFailure: false,
  });
  const deleteThread = native.client.useAtomCommand(native.bots.personalBotDeleteThread, {
    reportFailure: false,
  });
  const updateThreads = native.client.useAtomCommand(native.bots.personalBotUpdateThreads, {
    reportFailure: false,
  });
  const updateBot = native.client.useAtomCommand(native.bots.personalBotUpdate, {
    reportFailure: false,
  });
  const deleteBot = native.client.useAtomCommand(native.bots.personalBotDelete, {
    reportFailure: false,
  });
  const reorderPinned = native.client.useAtomCommand(native.bots.personalBotsReorderPinned, {
    reportFailure: false,
  });
  const [pinnedOrderIds, setPinnedOrderIds] = useState<ReadonlyArray<string> | null>(null);
  const [pinnedDrag, setPinnedDrag] = useState<PinnedDrag | null>(null);
  const pinnedDragging = pinnedDrag !== null;
  const updatePinnedDrag = useCallback((next: PinnedDrag | null) => {
    setPinnedDrag((prev) =>
      prev === next ||
      (prev !== null && next !== null && prev.from === next.from && prev.hover === next.hover)
        ? prev
        : next,
    );
  }, []);

  const focused = useIsFocused();
  useEffect(() => {
    if (!focused) closeAllSwipeRows();
  }, [focused]);
  const reduceMotion = useReducedMotion();
  const screenReader = useScreenReader();

  const sheetOpen =
    actionBot !== null ||
    creating ||
    newChatBot !== null ||
    renameTarget !== null ||
    snoozeTarget !== null;
  useEffect(() => {
    if (sheetOpen) closeAllSwipeRows();
  }, [sheetOpen]);
  const persistedKey = useRef<string | null>(null);
  const refreshedGeneration = useRef<number | null>(null);

  const refreshList = list.refresh;
  useEffect(() => {
    if (
      connection.phase === "connected" &&
      botShells.status === "live" &&
      refreshedGeneration.current !== connection.generation
    ) {
      refreshedGeneration.current = connection.generation;
      refreshList();
    }
  }, [botShells.status, connection.generation, connection.phase, refreshList]);

  const shells = botShells.shells;

  const baseSummaries = useMemo(
    () =>
      list.data === null
        ? []
        : buildBotSummaries({
            bots: list.data.bots,
            links: list.data.threads,
            shells,
            providers,
            routines: routines.data?.routines ?? [],
            backgroundThreadIds,
            nowMs: now,
          }),
    [list.data, now, providers, shells, routines.data, backgroundThreadIds],
  );

  const progressKey = useMemo(
    () =>
      baseSummaries
        .flatMap((summary) =>
          summary.live && summary.liveThread != null
            ? [`${summary.liveThread.id}@${summary.liveThread.updatedAt}`]
            : [],
        )
        .toSorted()
        .join("|"),
    [baseSummaries],
  );
  const progressAtom = useMemo(
    () =>
      progressKey.length === 0
        ? null
        : native.bots.personalBotsWorkingProgress({
            environmentId,
            input: {
              threadIds: progressKey
                .split("|")
                .map((entry) => entry.slice(0, entry.indexOf("@")) as ThreadId),
            },
          }),
    [environmentId, native, progressKey],
  );
  const progressData = native.client.useEnvironmentQuery(progressAtom).data;
  const progress = useMemo(
    () =>
      progressData === null
        ? null
        : new Map(
            progressData.notes.map((entry) => [
              entry.threadId as string,
              { note: entry.note, turnId: entry.turnId, toolStep: entry.toolStep },
            ]),
          ),
    [progressData],
  );
  const notedSummaries = useMemo(
    () =>
      progress === null
        ? baseSummaries
        : baseSummaries.map((summary) => {
            const liveThread = summary.liveThread ?? null;
            if (liveThread === null) return summary;
            const entry = progress.get(liveThread.id);
            const note = currentProgressNote(entry, liveThread);
            const thinking = summary.thinking && !currentTurnHasToolStep(entry, liveThread);
            if (note === undefined && thinking === summary.thinking) return summary;
            return { ...summary, ...(note === undefined ? {} : { progressNote: note }), thinking };
          }),
    [baseSummaries, progress],
  );

  const chatSeen = useChatSeenState();
  const unreadByBot = useMemo(
    () =>
      list.data === null
        ? new Map<string, ReadonlySet<string>>()
        : unreadChatsByBot({
            bots: list.data.bots,
            links: list.data.threads,
            tasks: [],
            shells,
            seen: chatSeen,
          }),
    [list.data, shells, chatSeen],
  );

  const summaries = useMemo(
    () =>
      unreadByBot.size === 0
        ? notedSummaries
        : notedSummaries.map((summary) => {
            const count = unreadByBot.get(summary.bot.botId)?.size ?? 0;
            return count === 0 ? summary : { ...summary, unreadChats: count };
          }),
    [notedSummaries, unreadByBot],
  );

  const visible = useMemo(() => filterBotSummaries(summaries, query), [query, summaries]);
  const split = useMemo(() => partitionPinnedSummaries(visible), [visible]);

  // The strip draws the dragged order at once; the server list clears it once
  // its saved pinOrder matches, so a refresh never snaps the order back.
  const pinnedSummaries = useMemo(() => {
    if (pinnedOrderIds === null) return split.pinned;
    const byId = new Map(split.pinned.map((summary) => [summary.bot.botId as string, summary]));
    const ordered = pinnedOrderIds.flatMap((botId) => {
      const summary = byId.get(botId);
      return summary === undefined ? [] : [summary];
    });
    return [
      ...ordered,
      ...split.pinned.filter((summary) => !pinnedOrderIds.includes(summary.bot.botId)),
    ];
  }, [pinnedOrderIds, split.pinned]);

  useEffect(() => {
    if (pinnedOrderIds === null) return;
    const serverIds = split.pinned.map((summary) => summary.bot.botId as string);
    if (
      serverIds.length === pinnedOrderIds.length &&
      serverIds.every((botId, index) => botId === pinnedOrderIds[index])
    ) {
      // eslint-disable-next-line react/set-state-in-effect -- the refetched list is the acknowledgment
      setPinnedOrderIds(null);
    }
  }, [pinnedOrderIds, split.pinned]);

  const savePinnedOrder = async (
    nextIds: ReadonlyArray<string>,
    previousIds: ReadonlyArray<string>,
  ) => {
    const [first, ...rest] = nextIds;
    if (first === undefined) return;
    setPinnedOrderIds(nextIds);
    const result = await reorderPinned({
      environmentId,
      input: {
        botIds: [PersonalBotId.make(first), ...rest.map((botId) => PersonalBotId.make(botId))],
      },
    });
    if (result._tag !== "Success") {
      setPinnedOrderIds(previousIds);
      setActionError("Couldn't save the order.");
      return;
    }
    setActionError(null);
  };

  // The gesture reads this ref when it ends, so a reorder always starts from
  // the order on screen, not the one from when the tile first mounted.
  const pinnedIdsRef = useRef<ReadonlyArray<string>>([]);
  useEffect(() => {
    pinnedIdsRef.current = pinnedSummaries.map((summary) => summary.bot.botId as string);
  }, [pinnedSummaries]);

  const movePinned = (nextIds: ReadonlyArray<string>, currentIds: ReadonlyArray<string>) => {
    if (nextIds.every((id, index) => id === currentIds[index])) return;
    void savePinnedOrder(nextIds, currentIds);
  };

  const movePinnedByDrag = (botId: string, to: number) => {
    const currentIds = pinnedIdsRef.current;
    const from = currentIds.indexOf(botId);
    if (from < 0) return;
    movePinned(moveTo(currentIds, from, to), currentIds);
  };

  // The strip mounts its tiles in a stable order and places each one with
  // translateX (pinnedRenderOrder), so a reorder never moves a native view and
  // cannot flash. It falls back to the visual order whenever nobody can see the
  // swap: the screen is hidden, or a screen reader needs the traversal order.
  const pinnedVisualIds = useMemo(
    () => pinnedSummaries.map((summary) => summary.bot.botId as string),
    [pinnedSummaries],
  );
  const [pinnedMountIds, setPinnedMountIds] = useState<ReadonlyArray<string>>([]);
  const normalizePinned = (!focused || screenReader) && pinnedDrag === null;
  const pinnedRenderIds = pinnedRenderOrder(pinnedMountIds, pinnedVisualIds, normalizePinned);
  // Stored during render (React's "adjust state on a prop change" pattern).
  if (!sameOrder(pinnedRenderIds, pinnedMountIds)) setPinnedMountIds(pinnedRenderIds);
  const pinnedById = useMemo(
    () =>
      new Map(
        pinnedSummaries.map((summary, slot) => [summary.bot.botId as string, { summary, slot }]),
      ),
    [pinnedSummaries],
  );

  const movePinnedBySlot = (botId: string, delta: -1 | 1) => {
    const currentIds = pinnedIdsRef.current;
    const from = currentIds.indexOf(botId);
    if (from < 0) return;
    movePinned(moveTo(currentIds, from, from + delta), currentIds);
  };

  useEffect(() => {
    if (list.data === null) return;
    const stored = [...split.pinned, ...split.rest].map((summary) => ({
      botId: summary.bot.botId,
      name: summary.bot.name,
      avatarShape: summary.bot.avatarShape,
      avatarColor: summary.bot.avatarColor,
      subtitle: summary.bot.title,
      previewLabel: snapshotPreviewLabel(summary, () => "Task update"),
      previewAtMs: summary.lastActivityMs,
      threadId: summary.newestThread?.id ?? null,
      threadTitle:
        summary.newestMessage?.hidden === true ? null : (summary.newestThread?.title ?? null),
      pinned: isBotPinned(summary.bot),
    }));
    const key = JSON.stringify(stored);
    if (persistedKey.current === key) return;
    persistedKey.current = key;
    const cache = buildChatsSnapshot({
      environmentId,
      savedAtMs: Date.now(),
      rows: stored,
    });
    writeChatsSnapshot(native.client.ports.kv, environmentId, cache);
    setSnapshot(cache);
  }, [environmentId, list.data, native, split]);

  const openBot = (target: NewChatTarget, newestThreadId: string | null) => {
    closeAllSwipeRows();
    const tap = botTapTarget(newestThreadId);
    if (tap.kind === "chat") {
      onOpenChat(target.botId, tap.threadId);
    } else setNewChatBot(target);
  };

  // A row that reads "Needs approval" opens the chat holding the approval
  // (often a task chat, not the newest one), where its card sits at the end.
  const openSummary = (summary: BotSummary) =>
    openBot(
      { botId: summary.bot.botId, botName: summary.bot.name },
      approvalThreadIdOf(summary) ?? summary.newestThread?.id ?? null,
    );

  const newestThreadOf = (summary: BotSummary) => {
    const thread = summary.newestThread;
    if (thread === null) return null;
    const shell = shells.find((candidate) => candidate.id === thread.id) ?? null;
    return shell === null ? null : { shell, threadId: thread.id as string };
  };

  const failureText = (result: { readonly _tag: string }, fallback: string): string | null => {
    if (result._tag === "Success") return null;
    const cause = squashAtomCommandFailure(result as never);
    return cause instanceof Error && cause.message.length > 0 ? cause.message : fallback;
  };

  const togglePin = async (summary: BotSummary) => {
    const target = newestThreadOf(summary);
    if (target === null) return;
    setActionBot(null);
    const result = await updateThreads({
      environmentId,
      input: {
        threadIds: [ThreadId.make(target.threadId)],
        pinned: !target.shell.pinnedAt,
      },
    });
    setActionError(failureText(result, "Couldn't update that chat."));
  };

  const archiveNewest = async (summary: BotSummary) => {
    const target = newestThreadOf(summary);
    if (target === null) return;
    setActionBot(null);
    const result = await archiveThread({
      environmentId,
      input: { threadId: ThreadId.make(target.threadId), archived: true },
    });
    setActionError(failureText(result, "Couldn't archive that chat."));
  };

  const deleteNewest = async (summary: BotSummary) => {
    const target = newestThreadOf(summary);
    if (target === null) return;
    setActionBot(null);
    const ok = await native.client.ports.confirm.confirm({
      title: "Delete this chat?",
      body: "The chat and its messages are removed for good.",
      confirmLabel: "Delete",
      destructive: true,
    });
    if (!ok) return;
    const result = await deleteThread({
      environmentId,
      input: { threadId: ThreadId.make(target.threadId) },
    });
    setActionError(failureText(result, "Couldn't delete that chat."));
  };

  const setMute = async (summary: BotSummary, mute: PersonalBotNotificationMute) => {
    setActionBot(null);
    const result = await updateBot({
      environmentId,
      input: { botId: summary.bot.botId, notificationsMute: mute },
    });
    setActionError(failureText(result, "Couldn't change notifications for that bot."));
  };

  const deleteBotNow = async (summary: BotSummary) => {
    const result = await deleteBot({
      environmentId,
      input: { botId: summary.bot.botId },
    });
    setActionError(failureText(result, "Couldn't delete that bot."));
  };

  const removeBot = async (summary: BotSummary) => {
    const ok = await native.client.ports.confirm.confirm({
      title: `Delete ${summary.bot.name}?`,
      body: `Deletes ${summary.bot.name}, its chats, routines and memory for good. This can't be undone.`,
      confirmLabel: "Delete",
      destructive: true,
    });
    if (!ok) return;
    await deleteBotNow(summary);
  };

  const snapshotSplit = snapshot === null ? null : partitionPinnedSnapshotRows(snapshot.rows);
  const showingSnapshot = list.data === null && snapshot !== null;
  const loaded = list.data !== null;
  const state = botsHomeState({
    loaded,
    failed: list.error !== null,
    hasSnapshot: showingSnapshot,
    visibleCount: visible.length,
    query,
  });

  useEffect(() => {
    if (!showingSnapshot) return;
    const frame = requestAnimationFrame(() => {
      noteStartMark("cachedList");
      setTimeout(sendStartReport, START_REPORT_WAIT_MS);
    });
    return () => cancelAnimationFrame(frame);
  }, [showingSnapshot]);

  useEffect(() => {
    if (!loaded) return;
    const frame = requestAnimationFrame(() => {
      noteStartMark("liveList");
      sendStartReport();
    });
    return () => cancelAnimationFrame(frame);
  }, [loaded]);

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      style={styles.screen}
      onTouchStart={touchOutsideSwipeRows}
    >
      <PersonalOfflineBanner native={native} />
      <ServerUpdateBanner native={native} />
      <UpdatePermissionBanner update={update} onPress={onOpenInstallPermission} />
      <View style={styles.header}>
        <View style={styles.titleRow}>
          <Text style={styles.title} maxFontSizeMultiplier={1.2}>
            Bots
          </Text>
          <Text style={styles.version} maxFontSizeMultiplier={1.2}>
            {`v${installedVersion}`}
          </Text>
        </View>
        <View style={styles.headerActions}>
          <Pressable
            onPress={onOpenTeam}
            accessibilityRole="button"
            accessibilityLabel="Team"
            style={styles.headerButton}
          >
            <IconHierarchy size={22} color={tokens.text} strokeWidth={1.75} />
          </Pressable>
          <Pressable
            onPress={onOpenSettings}
            accessibilityRole="button"
            accessibilityLabel="Settings"
            style={styles.headerButton}
          >
            <IconSettings size={22} color={tokens.text} strokeWidth={1.75} />
          </Pressable>
          <Pressable
            onPress={() => setCreating(true)}
            accessibilityRole="button"
            accessibilityLabel="New"
            style={[styles.headerButton, styles.newButton]}
          >
            <IconPlus size={22} color={tokens.primaryText} strokeWidth={1.75} />
          </Pressable>
        </View>
      </View>

      <SystemStatsLine native={native} />

      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        onScrollBeginDrag={closeAllSwipeRows}
      >
        <PersonalUsageStrip native={native} now={now} />

        {actionError !== null ? (
          <Pressable
            onPress={() => setActionError(null)}
            accessibilityRole="alert"
            style={styles.errorBox}
          >
            <Text style={styles.errorText}>{actionError}</Text>
          </Pressable>
        ) : null}

        {state === "error" ? (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>Couldn't load your bots.</Text>
            <Pressable
              onPress={() => list.refresh()}
              accessibilityRole="button"
              style={styles.tryAgain}
            >
              <Text style={styles.tryAgainText}>Try again</Text>
            </Pressable>
          </View>
        ) : null}

        {loaded && summaries.length > 0 ? (
          <View style={styles.searchBox}>
            <IconSearch
              size={18}
              color={tokens.textSecondary}
              strokeWidth={1.75}
              style={styles.searchIcon}
            />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="Search bots and chats"
              placeholderTextColor={tokens.textSecondary}
              accessibilityLabel="Search bots and chats"
              maxFontSizeMultiplier={1.5}
              style={styles.searchInput}
            />
          </View>
        ) : null}

        {loaded && showGroups ? (
          <View style={styles.groupsSection}>
            <View style={styles.groupsHeadingRow}>
              <Text style={styles.groupsHeading}>Groups</Text>
            </View>
            {groupSections.groups.map((row) => (
              <GroupChatRow
                key={row.groupId}
                row={row}
                live={live}
                bots={list.data?.bots ?? []}
                onPress={() => onOpenGroup(row.groupId)}
              />
            ))}
            {groupSections.archived.length > 0 ? (
              <>
                <Text style={styles.groupsArchivedLabel}>Archived groups</Text>
                {groupSections.archived.map((row) => (
                  <GroupChatRow
                    key={row.groupId}
                    row={row}
                    live={live}
                    bots={list.data?.bots ?? []}
                    onPress={() => onOpenGroup(row.groupId)}
                  />
                ))}
              </>
            ) : null}
          </View>
        ) : null}

        {state === "snapshot" && snapshotSplit !== null ? (
          <>
            {snapshotSplit.pinned.length > 0 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.pinnedStrip}
                style={styles.pinnedScroller}
              >
                {snapshotSplit.pinned.map((row) => (
                  <Pressable
                    key={row.botId}
                    onPress={() => openBot({ botId: row.botId, botName: row.name }, row.threadId)}
                    accessibilityRole="button"
                    accessibilityLabel={row.name}
                    style={styles.tile}
                  >
                    <View style={styles.tileAvatarBox}>
                      <BotAvatar
                        shape={row.avatarShape}
                        color={row.avatarColor}
                        size={56}
                        label={row.name}
                      />
                    </View>
                    <Text style={styles.tileName} numberOfLines={1}>
                      {row.name}
                    </Text>
                    <Text style={styles.tileModel}> </Text>
                  </Pressable>
                ))}
              </ScrollView>
            ) : null}
            {snapshotSplit.rest.map((row, index) => (
              <SnapshotRow
                key={row.botId}
                row={row}
                now={now}
                last={index === snapshotSplit.rest.length - 1}
                onPress={() => openBot({ botId: row.botId, botName: row.name }, row.threadId)}
              />
            ))}
          </>
        ) : state === "loading" ? (
          <Skeleton />
        ) : state === "empty" ? (
          <View style={styles.empty}>
            <Text style={styles.emptyTitle}>No bots yet</Text>
            <Text style={styles.emptyText}>
              Give a bot a name, a look and a provider, then chat with it from anywhere.
            </Text>
            <Pressable
              onPress={() => setCreating(true)}
              accessibilityRole="button"
              style={styles.createFirst}
            >
              <Text style={styles.createFirstText}>Create your first bot</Text>
            </Pressable>
          </View>
        ) : (
          <>
            {pinnedSummaries.length > 0 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                scrollEnabled={!pinnedDragging}
                contentContainerStyle={styles.pinnedStrip}
                style={styles.pinnedScroller}
                onScrollBeginDrag={closeAllSwipeRows}
              >
                {pinnedRenderIds.map((botId, renderIndex) => {
                  const entry = pinnedById.get(botId);
                  if (entry === undefined) return null;
                  const { summary, slot } = entry;
                  return (
                    <PinnedTile
                      key={botId}
                      summary={summary}
                      now={now}
                      live={live}
                      slot={slot}
                      renderIndex={renderIndex}
                      count={pinnedSummaries.length}
                      restX={pinnedRestX(slot, renderIndex, pinnedDrag)}
                      reduceMotion={reduceMotion}
                      onPress={() => openSummary(summary)}
                      onDragState={updatePinnedDrag}
                      onDrop={movePinnedByDrag}
                      onMove={(delta) => movePinnedBySlot(botId, delta)}
                      onOpenActions={() => setActionBot(summary)}
                    />
                  );
                })}
              </ScrollView>
            ) : null}
            {split.rest.length > 0 ? (
              <View style={styles.list}>
                {split.rest.map((summary, index) => (
                  <SwipeToDeleteRow
                    key={summary.bot.botId}
                    label={`Delete ${summary.bot.name}`}
                    onDelete={() => void removeBot(summary)}
                  >
                    <BotRow
                      summary={summary}
                      now={now}
                      live={live}
                      last={index === split.rest.length - 1}
                      onPress={() => openSummary(summary)}
                      onLongPress={() => setActionBot(summary)}
                    />
                  </SwipeToDeleteRow>
                ))}
              </View>
            ) : null}
            {state === "no-match" ? (
              <Text style={styles.noMatch}>{`No bots or chats match "${query.trim()}".`}</Text>
            ) : null}
          </>
        )}
      </ScrollView>

      <InAppBannerHost
        banners={banners}
        onOpen={(url) => {
          const match = /^\/bots\/([^/?#]+)\/([^/?#]+)/u.exec(url);
          if (match !== null)
            onOpenChat(decodeURIComponent(match[1]!), decodeURIComponent(match[2]!));
        }}
      />
      <NewItemsSheet
        native={native}
        visible={creating}
        bots={list.data?.bots ?? []}
        onClose={() => setCreating(false)}
      />
      <BotActionsSheet
        visible={actionBot !== null}
        bot={actionBot?.bot ?? null}
        threadTitle={actionBot?.newestThread?.title ?? null}
        hasThread={actionBot?.newestThread !== null && actionBot?.newestThread !== undefined}
        pinned={
          actionBot?.newestThread?.pinnedAt !== null &&
          actionBot?.newestThread?.pinnedAt !== undefined
        }
        nowMs={now}
        onClose={() => setActionBot(null)}
        onNewChat={() => {
          const target = actionBot;
          setActionBot(null);
          if (target !== null) {
            setNewChatBot({ botId: target.bot.botId, botName: target.bot.name });
          }
        }}
        onAllChats={() => {
          const target = actionBot;
          setActionBot(null);
          if (target !== null) onOpenChats(target.bot.botId);
        }}
        onRename={() => {
          const target = actionBot;
          setActionBot(null);
          if (target !== null) setRenameTarget(target);
        }}
        onSnooze={() => {
          const target = actionBot;
          setActionBot(null);
          if (target !== null) setSnoozeTarget(target);
        }}
        onTogglePin={() => {
          if (actionBot !== null) void togglePin(actionBot);
        }}
        onArchive={() => {
          if (actionBot !== null) void archiveNewest(actionBot);
        }}
        onDeleteChat={() => {
          if (actionBot !== null) void deleteNewest(actionBot);
        }}
        onMute={(mute) => {
          if (actionBot !== null) void setMute(actionBot, mute);
        }}
      />
      {newChatBot !== null ? (
        <NewChatSheet
          native={native}
          visible
          botId={newChatBot.botId}
          botName={newChatBot.botName}
          openChatTitles={
            list.data?.threads
              .filter((link) => link.botId === newChatBot.botId && link.archivedAt === null)
              .map((link) => shells.find((shell) => shell.id === link.threadId)?.title ?? "") ?? []
          }
          onClose={() => setNewChatBot(null)}
          onCreated={(threadId) => onOpenChat(newChatBot.botId, threadId)}
        />
      ) : null}
      {renameTarget !== null ? (
        <RenameChatSheet
          native={native}
          chat={chat}
          visible
          threadId={renameTarget.newestThread?.id ?? ""}
          initialTitle={renameTarget.newestThread?.title ?? ""}
          takenTitles={
            list.data?.threads
              .filter(
                (link) =>
                  link.botId === renameTarget.bot.botId &&
                  link.archivedAt === null &&
                  link.threadId !== renameTarget.newestThread?.id,
              )
              .map((link) => shells.find((shell) => shell.id === link.threadId)?.title ?? "") ?? []
          }
          onClose={() => setRenameTarget(null)}
          onSaved={() => setActionError(null)}
        />
      ) : null}
      <SnoozeSheet
        native={native}
        visible={snoozeTarget !== null}
        threadIds={snoozeTarget?.newestThread == null ? [] : [snoozeTarget.newestThread.id]}
        onClose={() => setSnoozeTarget(null)}
        onSnoozed={() => setActionError(null)}
        onError={setActionError}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: tokens.bg },
  header: {
    height: 56,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingLeft: 20,
    paddingRight: 20,
  },
  titleRow: { flexDirection: "row", alignItems: "baseline", gap: 6, flexShrink: 1 },
  title: { color: tokens.text, fontSize: 28, lineHeight: 28, fontWeight: "700" },
  version: { color: tokens.textSecondary, fontSize: 12, fontWeight: "500" },
  headerActions: { flexDirection: "row", alignItems: "center", gap: 16 },
  headerButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  newButton: { backgroundColor: tokens.primary },
  content: { paddingHorizontal: 20, paddingBottom: 24 },
  searchBox: { marginTop: 10, marginBottom: 0, justifyContent: "center" },
  searchIcon: { position: "absolute", left: 14, zIndex: 1 },
  searchInput: {
    minHeight: 44,
    borderRadius: 999,
    backgroundColor: tokens.fillMuted,
    paddingLeft: 40,
    paddingRight: 16,
    paddingVertical: 10,
    color: tokens.text,
    fontSize: 16,
  },
  pinnedScroller: { marginHorizontal: -20 },
  pinnedStrip: {
    paddingHorizontal: 20,
    paddingTop: 16,
    paddingBottom: 4,
    gap: 10,
    flexGrow: 1,
    justifyContent: "center",
  },
  tile: { width: 72, alignItems: "center", gap: 6 },
  pinnedTileWrap: { zIndex: 2 },
  // The lifted tile always draws above its siblings (no elevation: the avatar is round).
  pinnedTileWrapRaised: { zIndex: 20 },
  tileAvatarBox: { height: 56, justifyContent: "center" },
  tileBadge: {
    position: "absolute",
    right: 0,
    bottom: 2,
    borderRadius: 999,
    borderWidth: 2,
    borderColor: tokens.bg,
  },
  tileBadgeAttention: { width: 16, height: 16, backgroundColor: tokens.needs },
  tileBadgeWorking: { width: 12, height: 12, backgroundColor: tokens.working },
  tileUnread: {
    position: "absolute",
    top: 2,
    right: 0,
    width: 12,
    height: 12,
    borderRadius: 999,
    borderWidth: 2,
    borderColor: tokens.bg,
    backgroundColor: tokens.primary,
  },
  tileName: {
    color: tokens.text,
    fontSize: 12,
    lineHeight: 15,
    fontWeight: "500",
    textAlign: "center",
    width: "100%",
  },
  tileModel: {
    color: tokens.textTertiary,
    fontSize: 11,
    lineHeight: 14,
    textAlign: "center",
    marginTop: -4,
  },
  list: {
    marginTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
  },
  row: {
    minHeight: 88,
    flexDirection: "row",
    alignItems: "center",
    gap: 18,
    paddingVertical: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: tokens.border,
  },
  rowLast: { borderBottomWidth: 0 },
  rowBody: { flex: 1, minWidth: 0, gap: 0 },
  rowTop: { flexDirection: "row", alignItems: "center", minWidth: 0 },
  rowName: {
    color: tokens.text,
    fontSize: 17,
    lineHeight: 22,
    fontWeight: "600",
    flexShrink: 1,
  },
  // What the name leaves over: it starts from no width, so the name is cut only when it does not
  // fit beside the time alone. The working dot keeps its place.
  rowExtra: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    overflow: "hidden",
  },
  rowExtraDot: { minWidth: 16 },
  rowModel: {
    color: tokens.textTertiary,
    fontSize: 13,
    lineHeight: 22,
    marginLeft: 6,
    flexShrink: 1,
  },
  liveDot: {
    width: 8,
    height: 8,
    borderRadius: 999,
    backgroundColor: tokens.working,
    marginLeft: 8,
  },
  staleDot: { backgroundColor: tokens.textTertiary },
  rowTime: {
    color: tokens.textTertiary,
    fontSize: 13,
    lineHeight: 22,
    marginLeft: "auto",
    paddingLeft: 12,
  },
  rowStatusLine: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 20 },
  waitingRing: {
    width: 8,
    height: 8,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: tokens.textTertiary,
  },
  rowStatus: { fontSize: 14, lineHeight: 20, flexShrink: 1 },
  unreadBadge: {
    marginLeft: "auto",
    minWidth: 18,
    height: 18,
    paddingHorizontal: 6,
    borderRadius: 999,
    backgroundColor: tokens.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  unreadText: { color: tokens.primaryText, fontSize: 11, fontWeight: "600" },
  rowPreview: { color: tokens.textPreview, fontSize: 14, lineHeight: 20 },
  errorBox: {
    marginTop: 24,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    backgroundColor: tokens.surface,
    padding: 16,
  },
  errorText: { flex: 1, color: tokens.text, fontSize: 15 },
  tryAgain: {
    height: 44,
    paddingHorizontal: 16,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    backgroundColor: tokens.fillMuted,
    alignItems: "center",
    justifyContent: "center",
  },
  tryAgainText: { color: tokens.text, fontSize: 15, fontWeight: "500" },
  empty: { marginTop: 40, alignItems: "center", gap: 12 },
  emptyTitle: { color: tokens.text, fontSize: 18, fontWeight: "600" },
  emptyText: {
    color: tokens.textSecondary,
    fontSize: 15,
    lineHeight: 20,
    textAlign: "center",
    maxWidth: 280,
  },
  createFirst: {
    marginTop: 8,
    height: 44,
    paddingHorizontal: 20,
    borderRadius: 8,
    backgroundColor: tokens.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  createFirstText: { color: tokens.primaryText, fontSize: 15, fontWeight: "600" },
  noMatch: { marginTop: 24, color: tokens.textSecondary, fontSize: 15, textAlign: "center" },
  skeleton: { marginTop: 12 },
  skeletonAvatar: { width: 56, height: 56, borderRadius: 999, backgroundColor: tokens.fillMuted },
  skeletonLine: {
    height: 12,
    borderRadius: 6,
    backgroundColor: tokens.fillMuted,
    marginVertical: 4,
  },
  groupsSection: { marginTop: 12, gap: 2 },
  groupsHeadingRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
    paddingBottom: 4,
  },
  groupsHeading: {
    color: tokens.sectionLabel,
    fontSize: 13,
    fontWeight: "600",
    textTransform: "uppercase",
    letterSpacing: 0.4,
  },
  groupsArchivedLabel: {
    color: tokens.textSecondary,
    fontSize: 13,
    fontWeight: "600",
    paddingHorizontal: 4,
    paddingTop: 10,
    paddingBottom: 2,
  },
  groupRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 8,
    paddingVertical: 10,
    borderRadius: 14,
  },
  groupRowPressed: { backgroundColor: tokens.fillMuted },
  groupRowText: { flex: 1, minWidth: 0, gap: 1 },
  groupRowTitleLine: { flexDirection: "row", alignItems: "baseline", gap: 8 },
  groupRowName: { flex: 1, color: tokens.text, fontSize: 16, fontWeight: "600" },
  groupRowTime: { color: tokens.textTertiary, fontSize: 12 },
  groupRowPreview: { color: tokens.textPreview, fontSize: 14 },
  groupRowStatusLine: { flexDirection: "row", alignItems: "center", gap: 6 },
  groupStatusDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: tokens.textTertiary },
  groupStatusLive: { backgroundColor: tokens.working },
  groupStatusReview: { backgroundColor: tokens.reviewText },
  groupRowStatus: { color: tokens.textSecondary, fontSize: 13, flexShrink: 1 },
});
