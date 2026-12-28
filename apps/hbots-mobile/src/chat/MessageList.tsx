import type { ChatAttachment, PersonalReplyQuote } from "@t3tools/contracts";
import {
  MessageId,
  readPersonalReplyQuote,
  readPersonalSkillPicks,
  type PersonalChatNoticeMarker,
} from "@t3tools/contracts";
import { SkillTags } from "./SkillPicker";
import {
  dayKey,
  formatDayDividerOn,
  type ConversationItem,
} from "@hbots/personal-client/conversation/conversationModel";
import { chatNoticeLabel } from "@hbots/personal-client/conversation/chatNotices";
import { replyQuoteForMessage } from "@hbots/personal-client/feed/messageReply";
import { messageTimeParts } from "@hbots/personal-client/feed/messageTime";
import { ownerVisibleText } from "@hbots/personal-client/feed/composerText";
import {
  choicesStates,
  mayHaveChoices,
  splitChoices,
  type ChoicesState,
} from "@hbots/personal-client/conversation/choices";
import { turnStartByAssistantItem } from "@hbots/personal-client/feed/contextUsed";
import { groupSystemLabel } from "@hbots/personal-client/conversation/groupModel";
import type { LatestMessageReadStatus } from "@hbots/personal-client/feed/messageReadStatus";
import type { OutboxRow } from "@hbots/personal-client/composer/outbox";
import type { RunWork } from "@hbots/personal-client/conversation/liveWork";
import {
  IconArrowDown,
  IconFile,
  IconFileCode,
  IconFileText,
  IconFileTypePdf,
  IconPhoto,
  IconPaperclip,
  IconVideo,
  IconSquare,
  IconSquareCheck,
} from "../ui/icons";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  memo,
  useMemo,
  useRef,
  useState,
  createContext,
  createElement,
  useContext,
} from "react";
import {
  ActivityIndicator,
  Animated,
  Dimensions,
  FlatList,
  findNodeHandle,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type ViewStyle,
} from "react-native";

import type { BotAvatarShape } from "@t3tools/contracts";

import type { NativePersonal } from "../personal/nativePersonalClient";
import type { MessageMenuTarget } from "../sheets/MessageMenuSheet";
import { BotAvatar } from "../shell/BotAvatar";
import { useHighRefresh } from "../display/useHighRefresh";
import { tokens } from "../shell/tokens";
import type { CardContext } from "./cards/types";
import { isChatCard, renderChatCard } from "./cards/registry";
import type { ChatEnvironment } from "./chatEnvironment";
import type { FileOpenRequest } from "./fileOpenRequest";
import {
  claimsReplySwipe,
  LONG_PRESS_MS,
  pendingNotArrived,
  scrollIndexForItem,
  TABLE_CELL_MIN_WIDTH,
  tableColumnWidths,
  touchStep,
  type Point,
  type TouchEvent as TouchInput,
  type TouchState,
} from "./messageListModel";
import {
  createRowReverser,
  createStableValue,
  itemRow,
  rowInputs,
  sameChoicesMap,
  sameLatestMessageStatus,
  sameRowProps,
  sameStringMap,
  type Row,
  type RowContext,
  type RowInputs,
} from "./messageRows";
import { MarkInteractiveTouchProvider, useMarkInteractiveTouch } from "./messageTouch";
import { AttachmentImage, PendingAttachmentImage } from "./AttachmentImage";
import { MessageImageCard, type MessageMediaContext } from "./MessageImageCard";
import { VideoAttachmentCard, VideoPosterCard } from "./VideoCard";
import { isImagePath, isPlayableVideoAttachment, isVideoPath } from "../sheets/filePreviewModel";
import { PageFrame } from "./PageFrame";
import { ChoiceButtons } from "./ChoiceButtons";
import { LiveWorkRow } from "./LiveWorkRow";
import type { PendingSend } from "./composerSendModel";
import { JUMP_SETTLE_MS, jumpVisible } from "./jumpToLatest";
import { useHistoryAutoLoad } from "./historyAutoLoad";
import { useNow } from "./useNow";
import { SWIPE_TIME_LABEL_HEIGHT, swipeTimeTop } from "./swipeTime";
import { noteListCommit } from "../personal/chatOpenPerf";
import { androidPerfOptimizationOn } from "../perfFlags";
import { KEPT_ROWS_STEP_MS, nextKeptRows, OPEN_ROWS_MAX, openRowCount } from "./openWindow";
import { useStreamCommitPerf } from "./useStreamCommitPerf";
import {

  /* eslint-disable react/refs -- the list owns imperative scroll and swipe handles */
  blocksNeedWidth,
  hasFileSpan,
  linkTarget,
  markdownBlocks,
  sameBlock,
  type FileLink,
  type InlineSpan,
  type MarkdownBlock,
  type MarkdownTable,
} from "./markdown";
import { useTimeZone } from "../time/useTimeZone";

export interface MessageListHandle {
  readonly scrollToCard: (itemId: string) => void;
}

type ImageAttachment = Extract<ChatAttachment, { readonly type: "image" }>;

/** An inverted list draws offset 0 at the visual bottom, where a card's Save row sits. */
const CARD_REVEAL_VIEW_POSITION = 0;

function isImageAttachment(attachment: ChatAttachment): attachment is ImageAttachment {
  return attachment.type === "image";
}

type OpenLink = ((href: string) => void) | undefined;

/** A link inside a paragraph; touching it owns the press instead of the menu. */
function LinkText({
  children,
  href,
  onOpenLink,
}: {
  readonly children: React.ReactNode;
  readonly href: string;
  readonly onOpenLink: OpenLink;
}) {
  const markInteractive = useMarkInteractiveTouch();
  return (
    <Text
      style={styles.link}
      accessibilityRole="link"
      onPressIn={markInteractive}
      onPress={() => onOpenLink?.(href)}
    >
      {children}
    </Text>
  );
}

/** Opens what the bot was given for this reply's turn; touching it owns the press, as a link does. */
function ContextUsedButton({
  messageId,
  onOpen,
}: {
  readonly messageId: string;
  readonly onOpen: (messageId: string) => void;
}) {
  const markInteractive = useMarkInteractiveTouch();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Context used"
      hitSlop={8}
      onPressIn={markInteractive}
      onPress={() => onOpen(messageId)}
      style={styles.contextUsedButton}
    >
      <Text style={styles.contextUsed}>{"Context used ⌄"}</Text>
    </Pressable>
  );
}

/** One span drawn inside a paragraph. Emphasis and link labels recurse into their children. */
function spanNode(span: InlineSpan, index: number, onOpenLink: OpenLink): React.ReactNode {
  const key = `${span.kind}:${index}`;
  if (span.kind === "bold" || span.kind === "italic" || span.kind === "strike") {
    return (
      <Text key={key} style={styles[span.kind]}>
        {span.spans === undefined ? span.text : spanNodes(span.spans, onOpenLink)}
      </Text>
    );
  }
  if (span.kind === "link") {
    const target = linkTarget(span.href);
    // The label keeps its own bold, italic or code inside the link.
    const label = span.spans === undefined ? span.text : spanNodes(span.spans, undefined);
    if (target.kind === "blocked") {
      return <Text key={key}>{label}</Text>;
    }
    if (target.kind === "file") {
      return (
        <Text key={key} style={styles.fileNameOnly}>
          {label}
        </Text>
      );
    }
    return (
      <LinkText key={key} href={target.url} onOpenLink={onOpenLink}>
        {label}
      </LinkText>
    );
  }
  if (span.kind === "code") {
    return (
      <Text key={key} style={styles.inlineCode}>
        {span.text}
      </Text>
    );
  }
  if (span.kind === "file") {
    return (
      <Text key={key} style={styles.fileNameOnly}>
        {span.name}
      </Text>
    );
  }
  return <Text key={key}>{span.text}</Text>;
}

function spanNodes(
  spans: ReadonlyArray<InlineSpan>,
  onOpenLink: OpenLink,
): ReadonlyArray<React.ReactNode> {
  return spans.map((span, index) => spanNode(span, index, onOpenLink));
}

function SpanText({
  spans,
  style,
  containerStyle,
  media,
  onOpenFile,
  onOpenLink,
}: {
  readonly spans: ReadonlyArray<InlineSpan>;
  readonly style?: object;
  readonly containerStyle?: object;
  readonly media?: MessageMediaContext | undefined;
  readonly onOpenFile?: ((path: string) => void) | undefined;
  readonly onOpenLink?: ((href: string) => void) | undefined;
}) {
  if (hasFileSpan(spans)) {
    return (
      <SpanFlow
        spans={spans}
        style={style}
        containerStyle={containerStyle}
        media={media}
        onOpenFile={onOpenFile}
        onOpenLink={onOpenLink}
      />
    );
  }
  if (spans.length === 1 && spans[0]?.kind === "text") {
    return <Text style={style}>{spans[0].text}</Text>;
  }
  return <Text style={style}>{spanNodes(spans, onOpenLink)}</Text>;
}

type FlowWord = {
  readonly text: string;
  readonly format: "text" | "code" | "link";
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly strike?: boolean;
  readonly href?: string;
};

type FlowEmphasis = {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly strike?: boolean;
};

type FlowPiece =
  | { readonly kind: "word"; readonly key: string; readonly word: FlowWord }
  | { readonly kind: "file"; readonly key: string; readonly file: FileLink }
  | { readonly kind: "break"; readonly key: string };

/** Only the set flags, so exact optional property types stay happy. */
function emphasisFields(style: FlowEmphasis): FlowEmphasis {
  return {
    ...(style.bold === true ? { bold: true } : {}),
    ...(style.italic === true ? { italic: true } : {}),
    ...(style.strike === true ? { strike: true } : {}),
  };
}

function flowPieces(
  spans: ReadonlyArray<InlineSpan>,
  emphasis: FlowEmphasis = {},
  counter = { value: 0 },
): ReadonlyArray<FlowPiece> {
  const pieces: FlowPiece[] = [];
  const pushWords = (
    text: string,
    format: FlowWord["format"],
    style: FlowEmphasis,
    href?: string,
  ) => {
    const sources = text.split("\n");
    sources.forEach((source, lineIndex) => {
      if (lineIndex > 0) pieces.push({ kind: "break", key: `break:${counter.value++}` });
      for (const token of source.match(/\s+|\S+/gu) ?? []) {
        if (!/^\s+$/u.test(token)) {
          pieces.push({
            kind: "word",
            key: `word:${counter.value++}`,
            word: { text: token, format, ...emphasisFields(style), ...(href ? { href } : {}) },
          });
          continue;
        }
        const previous = pieces.at(-1);
        if (previous?.kind === "word") {
          pieces[pieces.length - 1] = {
            ...previous,
            word: { ...previous.word, text: previous.word.text + token },
          };
        } else if (previous !== undefined && previous.kind !== "break") {
          pieces.push({
            kind: "word",
            key: `word:${counter.value++}`,
            word: { text: token, format: "text", ...emphasisFields(style) },
          });
        }
      }
    });
  };
  for (const span of spans) {
    if (span.kind === "file") {
      pieces.push({ kind: "file", key: `file:${counter.value++}`, file: span });
      continue;
    }
    if (span.kind === "bold" || span.kind === "italic" || span.kind === "strike") {
      const inner: FlowEmphasis = { ...emphasis, [span.kind]: true };
      if (span.spans === undefined) pushWords(span.text, "text", inner);
      else pieces.push(...flowPieces(span.spans, inner, counter));
      continue;
    }
    if (span.kind === "link") {
      // The same check as spanNode: only http(s) leaves the app; other schemes are plain text.
      const target = linkTarget(span.href);
      if (target.kind === "external") pushWords(span.text, "link", emphasis, target.url);
      else pushWords(span.text, "text", emphasis);
      continue;
    }
    pushWords(span.text, span.kind, emphasis);
  }
  return pieces;
}

type FlowLine = { readonly key: string; readonly pieces: ReadonlyArray<FlowPiece> };

function flowLines(pieces: ReadonlyArray<FlowPiece>): ReadonlyArray<FlowLine> {
  const lines: FlowPiece[][] = [[]];
  for (const piece of pieces) {
    if (piece.kind === "break") lines.push([]);
    else lines[lines.length - 1]!.push(piece);
  }
  let pieceSerial = 0;
  return lines.map((line) => ({ key: `line:${pieceSerial++}`, pieces: line }));
}

function SpanFlow({
  spans,
  style,
  containerStyle,
  media,
  onOpenFile,
  onOpenLink,
}: {
  readonly spans: ReadonlyArray<InlineSpan>;
  readonly style?: object;
  readonly containerStyle?: object;
  readonly media?: MessageMediaContext | undefined;
  readonly onOpenFile?: ((path: string) => void) | undefined;
  readonly onOpenLink?: ((href: string) => void) | undefined;
}) {
  const lines = useMemo(() => flowLines(flowPieces(spans)), [spans]);
  const markInteractive = useMarkInteractiveTouch();
  return (
    <View style={[styles.flow, containerStyle]}>
      {lines.map((line) => (
        <View key={line.key} style={styles.flowLine}>
          {line.pieces.length === 0 ? <Text style={style}>{"\u200b"}</Text> : null}
          {line.pieces.map((piece) => {
            if (piece.kind === "break") return null;
            if (piece.kind === "file") {
              return (
                <FileChip key={piece.key} file={piece.file} media={media} onOpenFile={onOpenFile} />
              );
            }
            const word = piece.word;
            const href = word.href;
            const wordStyle = [
              style,
              word.bold === true ? styles.bold : null,
              word.italic === true ? styles.italic : null,
              word.strike === true ? styles.strike : null,
              word.format === "code"
                ? styles.inlineCode
                : word.format === "link"
                  ? styles.link
                  : null,
            ];
            return (
              <Text
                key={piece.key}
                style={wordStyle}
                accessibilityRole={word.format === "link" ? "link" : undefined}
                onPressIn={
                  word.format === "link" && href !== undefined ? markInteractive : undefined
                }
                onPress={
                  word.format === "link" && href !== undefined
                    ? () => onOpenLink?.(href)
                    : undefined
                }
              >
                {word.text}
              </Text>
            );
          })}
        </View>
      ))}
    </View>
  );
}

function fileIcon(name: string) {
  if (/\.(?:png|jpe?g|gif|webp|bmp)$/iu.test(name)) return IconPhoto;
  if (isVideoPath(name)) return IconVideo;
  if (/\.pdf$/iu.test(name)) return IconFileTypePdf;
  if (
    /\.(?:ts|tsx|js|jsx|json|css|html|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|sql|sh|bash|zsh|yml|yaml|toml|xml)$/iu.test(
      name,
    )
  )
    return IconFileCode;
  if (/\.(?:md|markdown|txt|log)$/iu.test(name)) return IconFileText;
  return IconFile;
}

function FileChip({
  file,
  media,
  onOpenFile,
}: {
  readonly file: FileLink;
  readonly media?: MessageMediaContext | undefined;
  readonly onOpenFile?: ((path: string) => void) | undefined;
}) {
  const name = file.name || file.label;
  const markInteractive = useMarkInteractiveTouch();
  // A video the phone plays gets a card with a play button; a tap opens the player.
  if (isVideoPath(file.path) || isVideoPath(name)) {
    return (
      <VideoPosterCard
        name={name}
        onPress={onOpenFile === undefined ? undefined : () => onOpenFile(file.path)}
      />
    );
  }
  // An image linked or embedded in an assistant message renders inline automatically; a tap
  // opens the full zoomable preview sheet.
  if (media !== undefined && (isImagePath(file.path) || isImagePath(name))) {
    return (
      <MessageImageCard
        media={media}
        path={file.path}
        name={name}
        label={file.label}
        onPress={onOpenFile === undefined ? undefined : () => onOpenFile(file.path)}
      />
    );
  }
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={`Open ${name}`}
      onPressIn={markInteractive}
      onPress={() => onOpenFile?.(file.path)}
      style={({ pressed }) => [styles.fileChipButton, pressed ? styles.fileChipPressed : null]}
    >
      {createElement(fileIcon(name), {
        size: 15,
        color: tokens.textSecondary,
        strokeWidth: 1.75,
      })}
      <Text style={styles.fileChipName} numberOfLines={1}>
        {name}
      </Text>
    </Pressable>
  );
}

function FileChips({
  files,
  media,
  onOpenFile,
}: {
  readonly files: ReadonlyArray<FileLink>;
  readonly media?: MessageMediaContext | undefined;
  readonly onOpenFile?: ((path: string) => void) | undefined;
}) {
  return (
    <View style={styles.fileList}>
      {files.map((file) => (
        <FileChip
          key={`${file.path}:${file.label}`}
          file={file}
          media={media}
          onOpenFile={onOpenFile}
        />
      ))}
    </View>
  );
}

function MarkdownBody({
  text,
  parsedBlocks,
  messageId,
  threadId,
  native,
  chat,
  onOpenFile,
  onOpenLink,
  tone,
}: {
  readonly text: string;
  readonly parsedBlocks?: ReadonlyArray<MarkdownBlock> | undefined;
  readonly messageId?: string | null;
  readonly threadId?: string | undefined;
  readonly native?: NativePersonal | undefined;
  readonly chat?: ChatEnvironment | undefined;
  readonly onOpenFile?: ((request: FileOpenRequest) => void) | undefined;
  readonly onOpenLink?: ((href: string) => void) | undefined;
  readonly tone: "assistant" | "user";
}) {
  // The chip supplies only its path; the grant always names this message.
  const openFile = useMemo(
    () =>
      onOpenFile === undefined || messageId == null
        ? undefined
        : (path: string) => onOpenFile({ path, messageId: MessageId.make(messageId) }),
    [messageId, onOpenFile],
  );
  const media = useMemo<MessageMediaContext | undefined>(
    () =>
      native !== undefined &&
      chat !== undefined &&
      threadId !== undefined &&
      threadId.length > 0 &&
      messageId != null
        ? { native, chat, threadId, messageId }
        : undefined,
    [chat, messageId, native, threadId],
  );
  const blocks = useMemo(
    () => positionalBlockKeys(parsedBlocks ?? markdownBlocks(text)),
    [parsedBlocks, text],
  );
  return (
    <View style={styles.markdown}>
      {blocks.map(({ key, item: block }) => (
        <Block
          key={key}
          block={block}
          media={media}
          onOpenFile={openFile}
          onOpenLink={onOpenLink}
          tone={tone}
        />
      ))}
    </View>
  );
}

/**
 * Positional keys per block kind keep the growing tail block mounted in place across
 * streaming deltas instead of destroying and recreating its native subtree on every chunk.
 */
function positionalBlockKeys(
  blocks: ReadonlyArray<MarkdownBlock>,
): ReadonlyArray<{ readonly key: string; readonly item: MarkdownBlock }> {
  return blocks.map((item, position) => ({ key: `${item.kind}#${position}`, item }));
}

/** Stable render keys from item content, with a count for repeated items. */
function keyedList<T>(
  items: ReadonlyArray<T>,
  seed: (item: T) => string,
): ReadonlyArray<{ readonly key: string; readonly item: T }> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = seed(item);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { key: `${base}#${count}`, item };
  });
}

function replyBody(
  text: string,
  streaming: boolean,
  state: ChoicesState | null,
  onChoose: ((text: string) => Promise<boolean>) | undefined,
): {
  readonly body: string;
  readonly options: ReadonlyArray<string> | null;
  readonly state: ChoicesState | null;
} {
  if (onChoose === undefined || !mayHaveChoices(text)) {
    return { body: text, options: null, state: null };
  }
  const split = splitChoices(text, streaming);
  const draw = split.options !== null && state !== null;
  const heldBack = split.options === null && split.body !== text;
  return {
    body: draw || heldBack ? split.body : text,
    options: draw ? split.options : null,
    state: draw ? state : null,
  };
}

interface HorizontalScrollTouch {
  readonly began: () => void;
  readonly ended: () => void;
}

/**
 * A horizontal scroller reports touches so the enclosing message row does not
 * take its drag for the reply swipe. The row's PanResponder only sees the
 * gesture, not where the touch started.
 */
const HorizontalScrollTouchContext = createContext<HorizontalScrollTouch | null>(null);

function TableGrid({
  table,
  onOpenFile,
  onOpenLink,
}: {
  readonly table: MarkdownTable;
  readonly onOpenFile?: ((path: string) => void) | undefined;
  readonly onOpenLink?: ((href: string) => void) | undefined;
}) {
  const widths = useMemo(() => tableColumnWidths(table), [table]);
  const rows = useMemo(
    () => keyedList([table.header, ...table.rows], (row) => row.map((cell) => cell.text).join("|")),
    [table],
  );
  const scrollTouch = useContext(HorizontalScrollTouchContext);
  return (
    <ScrollView horizontal style={styles.tableScroll} showsHorizontalScrollIndicator={false}>
      <View
        style={styles.table}
        onTouchStart={scrollTouch?.began}
        onTouchEnd={scrollTouch?.ended}
        onTouchCancel={scrollTouch?.ended}
      >
        {rows.map(({ key: rowKey, item: row }, rowIndex) => (
          <View
            key={rowKey}
            style={[styles.tableRow, rowIndex === 0 ? styles.tableHeaderRow : null]}
          >
            {keyedList(row, (cell) => cell.text).map(
              ({ key: cellKey, item: cell }, columnIndex) => (
                <View
                  key={cellKey}
                  style={[
                    styles.tableCell,
                    { width: widths[columnIndex] ?? TABLE_CELL_MIN_WIDTH },
                    columnIndex < row.length - 1 ? styles.tableCellDivider : null,
                    rowIndex < rows.length - 1 ? styles.tableRowDivider : null,
                  ]}
                >
                  <SpanText
                    spans={cell.spans}
                    style={[
                      styles.tableText,
                      rowIndex === 0 ? styles.tableHeaderText : null,
                      { textAlign: table.aligns[columnIndex] ?? "left" },
                    ]}
                    onOpenFile={onOpenFile}
                    onOpenLink={onOpenLink}
                  />
                </View>
              ),
            )}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

interface BlockProps {
  readonly block: MarkdownBlock;
  readonly media?: MessageMediaContext | undefined;
  readonly onOpenFile?: ((path: string) => void) | undefined;
  readonly onOpenLink?: ((href: string) => void) | undefined;
  readonly tone: "assistant" | "user";
  /** Drawn inside a block quote, in the quote's quieter colour. */
  readonly quoted?: boolean;
}

/** Settled blocks of a streaming reply keep their draw; only the growing tail redraws. */
const Block = memo(
  BlockBody,
  (previous, next) =>
    previous.tone === next.tone &&
    previous.media === next.media &&
    previous.onOpenFile === next.onOpenFile &&
    previous.onOpenLink === next.onOpenLink &&
    previous.quoted === next.quoted &&
    sameBlock(previous.block, next.block),
);

/** The list marker: a bullet or number, or a checkbox for a task item. */
function ListMarker({
  block,
  base,
}: {
  readonly block: Extract<MarkdownBlock, { readonly kind: "bullet" | "number" }>;
  readonly base: object;
}) {
  if (block.task !== undefined) {
    const done = block.task === "done";
    return (
      <View
        style={styles.taskBox}
        accessible
        accessibilityRole="checkbox"
        accessibilityState={{ checked: done }}
      >
        {createElement(done ? IconSquareCheck : IconSquare, {
          size: 16,
          color: done ? tokens.primary : tokens.textSecondary,
          strokeWidth: 1.75,
        })}
      </View>
    );
  }
  const marker =
    block.kind === "bullet" ? (["•", "◦", "▪"][block.depth] ?? "•") : `${block.marker}.`;
  return <Text style={[base, styles.marker]}>{marker}</Text>;
}

function BlockBody({ block, media, onOpenFile, onOpenLink, tone, quoted }: BlockProps) {
  const toneText = tone === "user" ? styles.userText : styles.assistantText;
  const base = quoted === true ? [toneText, styles.quoteText] : toneText;
  if ("files" in block && block.files !== undefined) {
    return <FileChips files={block.files} media={media} onOpenFile={onOpenFile} />;
  }
  switch (block.kind) {
    case "heading":
      return (
        <SpanText
          spans={block.spans}
          style={[base, styles[`heading${block.level}`]]}
          media={media}
          onOpenFile={onOpenFile}
          onOpenLink={onOpenLink}
        />
      );
    case "rule":
      return <View style={styles.rule} />;
    case "code":
      return (
        <View style={styles.codeBlock}>
          <Text style={styles.codeText}>{block.text}</Text>
        </View>
      );
    case "bullet":
    case "number":
      return (
        <View style={[styles.listRow, { paddingLeft: block.depth * 16 }]}>
          <ListMarker block={block} base={base} />
          <SpanText
            spans={block.spans}
            style={block.task === "done" ? [base, styles.taskDone] : base}
            containerStyle={styles.flex}
            media={media}
            onOpenFile={onOpenFile}
            onOpenLink={onOpenLink}
          />
        </View>
      );
    case "quote":
      return (
        <View style={[styles.quote, styles.markdown]}>
          {positionalBlockKeys(block.blocks).map(({ key, item }) => (
            <Block
              key={key}
              block={item}
              media={media}
              onOpenFile={onOpenFile}
              onOpenLink={onOpenLink}
              tone={tone}
              quoted
            />
          ))}
        </View>
      );
    case "table":
      return <TableGrid table={block.table} onOpenFile={onOpenFile} onOpenLink={onOpenLink} />;
    case "paragraph":
      return (
        <SpanText
          spans={block.spans}
          style={base}
          media={media}
          onOpenFile={onOpenFile}
          onOpenLink={onOpenLink}
        />
      );
  }
}

/** The swipe-revealed sent time: the day above the clock time when it was not sent today. */
function SentAt({ at, align }: { readonly at: Date; readonly align: "start" | "end" }) {
  // Mounted when the swipe reveals it, so "today" is the day of the swipe.
  const [now] = useState(() => new Date());
  const { day, time } = messageTimeParts(at, now, useTimeZone());
  const style = [styles.sentAt, align === "end" ? styles.sentAtEnd : null];
  return (
    <>
      {day === null ? null : <Text style={style}>{day}</Text>}
      <Text style={style}>{time}</Text>
    </>
  );
}

/** "Continues at 23:00": the server words it in its own zone, so the time is read again here. */
function PausedNotice({
  notice,
  text,
}: {
  readonly notice: PersonalChatNoticeMarker;
  readonly text: string;
}) {
  const [now] = useState(() => Date.now());
  return (
    <Text style={styles.notice} numberOfLines={3}>
      {chatNoticeLabel(notice, text, now, useTimeZone())}
    </Text>
  );
}

const MESSAGE_ACCESSIBILITY_ACTIONS = [
  { name: "longpress" },
  { name: "selectText", label: "Select text" },
];

/**
 * A touch target that never claims the touch responder, so a table's
 * horizontal scroller keeps its drag. `touchStep` reads the raw touches. A
 * touch that began on a link, file chip or choice button is theirs.
 */
function MessageTouchSurface({
  onLongPress,
  onSelectText,
  style,
  children,
}: {
  readonly onLongPress: () => void;
  readonly onSelectText: (point: Point | null, surfaceTag: number | null) => void;
  readonly style: StyleProp<ViewStyle>;
  readonly children: React.ReactNode;
}) {
  const surface = useRef<View>(null);
  const surfaceTag = () => (surface.current === null ? null : findNodeHandle(surface.current));
  const touch = useRef<TouchState>({ kind: "idle" });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const interactiveEarly = useRef(false);
  const stopTimer = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);
  const markInteractive = useCallback(() => {
    interactiveEarly.current = true;
    touch.current = touchStep(touch.current, { kind: "interactive" }).state;
  }, []);
  useEffect(
    () => () => {
      stopTimer();
      touch.current = { kind: "idle" };
    },
    [stopTimer],
  );
  const send = (event: TouchInput) => {
    const step = touchStep(touch.current, event);
    touch.current = step.state;
    if (step.effect.kind === "menu") onLongPress();
    else if (step.effect.kind === "select") onSelectText(step.effect.point, surfaceTag());
  };
  const end = (event: TouchInput) => {
    stopTimer();
    interactiveEarly.current = false;
    send(event);
  };
  return (
    <MarkInteractiveTouchProvider value={markInteractive}>
      <View
        ref={surface}
        style={style}
        accessible
        accessibilityActions={MESSAGE_ACCESSIBILITY_ACTIONS}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === "longpress") onLongPress();
          if (event.nativeEvent.actionName === "selectText") onSelectText(null, surfaceTag());
        }}
        onTouchStart={(event) => {
          stopTimer();
          const { pageX, pageY, timestamp } = event.nativeEvent;
          send({ kind: "down", at: timestamp, point: { x: pageX, y: pageY } });
          if (interactiveEarly.current) send({ kind: "interactive" });
          timer.current = setTimeout(() => {
            timer.current = null;
            send({ kind: "held" });
          }, LONG_PRESS_MS);
        }}
        onTouchMove={(event) => {
          const { pageX, pageY } = event.nativeEvent;
          send({ kind: "move", point: { x: pageX, y: pageY } });
        }}
        onTouchEnd={(event) => end({ kind: "up", at: event.nativeEvent.timestamp })}
        onTouchCancel={() => end({ kind: "cancel" })}
      >
        {children}
      </View>
    </MarkInteractiveTouchProvider>
  );
}

function SwipeMessageRow({
  onReply,
  align,
  sentAt,
  children,
}: {
  readonly onReply: (() => void) | undefined;
  readonly align: "start" | "end";
  readonly sentAt: Date | null;
  readonly children: React.ReactNode;
}) {
  // eslint-disable-next-line react/refs -- the animated value is created once
  const translateX = useRef(new Animated.Value(0)).current;
  const [revealed, setRevealed] = useState(false);
  // The time sits level with the finger, so a message taller than the screen still shows it.
  const [timeTop, setTimeTop] = useState(0);
  const rowRef = useRef<View>(null);
  const labelHeight = useRef(SWIPE_TIME_LABEL_HEIGHT);
  const beganInScroller = useRef(false);
  // The responder below is made once; it reads the row's current reply at release time.
  const latestOnReply = useRef(onReply);
  useLayoutEffect(() => {
    latestOnReply.current = onReply;
  });
  const scrollTouch = useMemo<HorizontalScrollTouch>(
    () => ({
      began: () => {
        beganInScroller.current = true;
      },
      ended: () => {
        beganInScroller.current = false;
      },
    }),
    [beganInScroller],
  );
  const responder = useRef(
    // eslint-disable-next-line react/refs -- the responder is created once
    PanResponder.create({
      onMoveShouldSetPanResponder: (_event, gesture) =>
        claimsReplySwipe(gesture.dx, gesture.dy, beganInScroller.current),
      onPanResponderGrant: (_event, gesture) => {
        const touchY = gesture.y0;
        rowRef.current?.measure((_x, _y, _width, height, _pageX, pageY) =>
          setTimeTop(
            swipeTimeTop({
              touchY,
              rowTop: pageY,
              rowHeight: height,
              labelHeight: labelHeight.current,
            }),
          ),
        );
      },
      onPanResponderMove: (_event, gesture) => {
        const direction = align === "end" ? -1 : 1;
        const next = Math.max(0, Math.min(72, gesture.dx * direction));
        translateX.setValue(align === "end" ? -next : next);
        setRevealed(next > 6);
      },
      onPanResponderRelease: (_event, gesture) => {
        const direction = align === "end" ? -1 : 1;
        const distance = gesture.dx * direction;
        if (distance > 56) {
          latestOnReply.current?.();
        }
        Animated.spring(translateX, {
          toValue: 0,
          useNativeDriver: true,
          bounciness: 0,
          speed: 26,
        }).start(() => setRevealed(false));
      },
      onPanResponderTerminate: () => {
        Animated.spring(translateX, {
          toValue: 0,
          useNativeDriver: true,
          bounciness: 0,
          speed: 26,
        }).start(() => setRevealed(false));
      },
    }),
  ).current;
  const panHandlers = responder.panHandlers;
  return (
    <View
      ref={rowRef}
      style={[styles.swipeRow, align === "end" ? styles.alignEnd : styles.alignStart]}
    >
      {revealed && sentAt !== null ? (
        <View
          onLayout={(event) => {
            labelHeight.current = event.nativeEvent.layout.height;
          }}
          style={[
            styles.swipeTime,
            { top: timeTop },
            align === "end" ? styles.swipeTimeEnd : styles.swipeTimeStart,
          ]}
        >
          <SentAt at={sentAt} align={align} />
        </View>
      ) : null}
      <Animated.View
        style={[styles.swipeContent, { transform: [{ translateX }] }]}
        {...panHandlers}
      >
        <HorizontalScrollTouchContext.Provider value={scrollTouch}>
          {children}
        </HorizontalScrollTouchContext.Provider>
      </Animated.View>
    </View>
  );
}

function UserBubble({
  native,
  chat,
  messageId,
  text,
  quote,
  attachments,
  onLongPress,
}: {
  readonly native: NativePersonal;
  readonly chat: ChatEnvironment;
  readonly messageId: string;
  readonly text: string;
  readonly quote: PersonalReplyQuote | null;
  readonly attachments: ReadonlyArray<ChatAttachment> | undefined;
  readonly onLongPress: () => void;
}) {
  return (
    <Pressable onLongPress={onLongPress} delayLongPress={350} style={styles.userBubble}>
      {quote !== null ? (
        <View style={styles.quoteChip}>
          <Text style={styles.quoteName} numberOfLines={1}>
            {quote.name}
          </Text>
          <Text style={styles.quoteExcerpt} numberOfLines={2}>
            {quote.excerpt}
          </Text>
        </View>
      ) : null}
      <Text style={styles.userText}>{text}</Text>
      {attachments?.map((attachment, index) =>
        isImageAttachment(attachment) ? (
          <AttachmentImage
            key={attachment.id}
            native={native}
            chat={chat}
            messageId={messageId}
            index={index}
            attachment={attachment}
          />
        ) : isPlayableVideoAttachment(attachment) ? (
          <VideoAttachmentCard
            key={attachment.id}
            native={native}
            chat={chat}
            attachment={attachment}
          />
        ) : (
          <View key={attachment.id} style={styles.attachment}>
            <IconPaperclip size={14} color={tokens.textSecondary} strokeWidth={2} />
            <Text style={styles.attachmentText} numberOfLines={1}>
              {attachment.name}
            </Text>
          </View>
        ),
      )}
    </Pressable>
  );
}

function PendingBubble({
  message,
  onRetry,
}: {
  readonly message: PendingSend;
  readonly onRetry: (() => void) | undefined;
}) {
  const createdAtMs = Date.parse(message.createdAt);
  const [sending, setSending] = useState(
    () => !Number.isFinite(createdAtMs) || Date.now() - createdAtMs >= 2_000,
  );
  useEffect(() => {
    if (sending || !Number.isFinite(createdAtMs)) return;
    const remaining = Math.max(0, 2_000 - (Date.now() - createdAtMs));
    const timer = setTimeout(() => setSending(true), remaining);
    return () => clearTimeout(timer);
  }, [createdAtMs, sending]);
  const failed = message.state === "failed";
  const imageLogged = useRef(false);
  // The first commit after the tap. The rest of the wait is the image decode.
  const bubbleDrawnAt = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (bubbleDrawnAt.current === null) bubbleDrawnAt.current = Date.now();
  }, []);
  const imageDrawn = () => {
    if (imageLogged.current || !Number.isFinite(createdAtMs)) return;
    imageLogged.current = true;
    const imageAt = Date.now();
    const rendered = Math.round((bubbleDrawnAt.current ?? imageAt) - createdAtMs);
    console.info(
      `[perf] send-image-ms tap-to-image ${Math.round(imageAt - createdAtMs)} render=${rendered} decode=${Math.round(imageAt - createdAtMs) - rendered}`,
    );
  };
  return (
    <View style={styles.messageRowEnd}>
      <View style={[styles.userBubble, failed ? null : styles.pendingBubble]}>
        <Text style={styles.userText}>{message.text}</Text>
        {message.attachments.map((attachment) =>
          attachment.previewUri === null ? (
            <View key={attachment.id} style={styles.attachment}>
              <IconPaperclip size={14} color={tokens.textSecondary} strokeWidth={2} />
              <Text style={styles.attachmentText} numberOfLines={1}>
                {attachment.name}
              </Text>
            </View>
          ) : (
            <PendingAttachmentImage
              key={attachment.id}
              uri={attachment.previewUri}
              name={attachment.name}
              onDrawn={imageDrawn}
            />
          ),
        )}
        {failed ? (
          <View style={styles.pendingFooter}>
            <Text style={styles.pendingFailed}>Not sent</Text>
            {onRetry === undefined ? null : (
              <Pressable
                onPress={onRetry}
                accessibilityRole="button"
                accessibilityLabel="Try again"
                style={styles.pendingRetry}
              >
                <Text style={styles.pendingRetryText}>Try again</Text>
              </Pressable>
            )}
          </View>
        ) : sending ? (
          <Text style={styles.pendingState}>Sending…</Text>
        ) : null}
      </View>
    </View>
  );
}

/** What every row shares. A new object here draws every row again, so it is rebuilt only for a real change. */
/** A double tap on a bot message: the message and where the second tap landed (null from TalkBack). */
export interface SelectTextRequest {
  readonly message: MessageMenuTarget;
  readonly point: Point | null;
  readonly surfaceTag: number | null;
}

interface RowShared {
  readonly threadId: string;
  readonly native: NativePersonal;
  readonly chat: ChatEnvironment;
  readonly botName: string;
  readonly currentUserId: string;
  readonly onReply: (quote: PersonalReplyQuote) => void;
  readonly onMessageMenu: (message: MessageMenuTarget) => void;
  readonly onSelectText: (request: SelectTextRequest) => void;
  readonly onOpenFile: ((request: FileOpenRequest) => void) | undefined;
  readonly onOpenLink: ((href: string) => void) | undefined;
  readonly onChoose: ((text: string) => Promise<boolean>) | undefined;
  readonly onContextUsed: ((messageId: string) => void) | undefined;
  readonly onCancelQueued: (id: string) => void;
  readonly onRetryQueued: (id: string) => void;
  readonly onRetryPending: ((id: string) => void) | undefined;
}

function rowKey(row: Row): string {
  return row.key;
}

type RowViewProps = { readonly inputs: RowInputs; readonly shared: RowShared };

/** One transcript row. It draws again only when its own inputs or the shared ones change. */
const ChatRow = memo(function ChatRow({ inputs, shared }: RowViewProps) {
  const {
    native,
    chat,
    botName,
    currentUserId,
    onReply,
    onMessageMenu,
    onSelectText,
    onOpenFile,
    onOpenLink,
    onChoose,
    onContextUsed,
    onCancelQueued,
    onRetryQueued,
    onRetryPending,
  } = shared;
  const row = inputs.row;
  if (row.kind === "work") {
    return <LiveWorkRow work={row.work} live={!inputs.stale} />;
  }
  if (row.kind === "pending") {
    return (
      <PendingBubble
        message={row.message}
        onRetry={onRetryPending === undefined ? undefined : () => onRetryPending(row.message.id)}
      />
    );
  }
  if (row.kind === "queued") {
    return (
      <View style={styles.messageRowEnd}>
        <View style={[styles.userBubble, styles.pendingBubble]}>
          <Text style={styles.userText}>{row.row.entry.text}</Text>
          <View style={styles.queuedFooter}>
            <Text style={styles.queuedState}>
              {row.row.state === "sending"
                ? "Sending…"
                : row.row.state === "failed"
                  ? (row.row.entry.error ?? "Not sent")
                  : "Queued"}
            </Text>
            {row.row.state === "failed" ? (
              <Pressable
                onPress={() => onRetryQueued(row.row.entry.id)}
                accessibilityRole="button"
                style={styles.queuedButton}
              >
                <Text style={styles.queuedButtonText}>Retry</Text>
              </Pressable>
            ) : null}
            <Pressable
              onPress={() => onCancelQueued(row.row.entry.id)}
              accessibilityRole="button"
              style={styles.queuedButton}
            >
              <Text style={styles.queuedButtonText}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      </View>
    );
  }
  const item = row.item;
  if (item.kind === "divider") {
    return (
      <View style={styles.dividerRow}>
        <Text style={styles.dividerText}>{inputs.dayLabel}</Text>
      </View>
    );
  }
  if (isChatCard(item)) {
    return inputs.cardContext === undefined ? null : renderChatCard(item, inputs.cardContext);
  }
  if (item.kind === "work") {
    return (
      <View style={styles.work}>
        {item.entries.map((entry) => (
          <View key={entry.id} style={styles.workRow}>
            <View style={[styles.workDot, entry.tone === "error" ? styles.workError : null]} />
            <Text style={styles.workText} numberOfLines={2}>
              {entry.label}
            </Text>
          </View>
        ))}
      </View>
    );
  }
  if (item.kind === "html-render") {
    return (
      <PageFrame native={native} chat={chat} htmlRender={item.htmlRender} onOpenLink={onOpenLink} />
    );
  }
  if (item.kind === "plan") {
    return (
      <View style={styles.planCard}>
        <Text style={styles.planLabel}>Plan</Text>
        <MarkdownBody
          text={item.plan.planMarkdown}
          tone="assistant"
          onOpenFile={onOpenFile}
          onOpenLink={onOpenLink}
        />
      </View>
    );
  }
  if (item.kind === "notice" && item.notice.resumeAt !== undefined) {
    return <PausedNotice notice={item.notice} text={item.message.text} />;
  }
  if (item.kind === "notice" || item.kind === "system-turn") {
    return (
      <Text style={styles.notice} numberOfLines={3}>
        {item.message.text}
      </Text>
    );
  }
  if (item.kind === "group-system") {
    return (
      <Text style={styles.notice} numberOfLines={3}>
        {groupSystemLabel(item.event, item.message.text)}
      </Text>
    );
  }
  if (item.kind === "group-message") {
    const message = item.message;
    const text = ownerVisibleText(message.text);
    if (text.length === 0) return null;
    const reply = replyBody(text, message.streaming, inputs.choice, onChoose);
    const body = reply.body;
    const sentAt = Number.isNaN(Date.parse(message.createdAt)) ? null : new Date(message.createdAt);
    const speaker = inputs.speaker;
    const botTarget: MessageMenuTarget = {
      messageId: String(message.id),
      name: item.speaker.name,
      text: body,
      sentAt,
      streaming: message.streaming,
    };
    const blocks = markdownBlocks(body);
    return (
      <View style={styles.messageRowStart}>
        <SwipeMessageRow
          align="start"
          sentAt={sentAt}
          onReply={() =>
            onReply(
              replyQuoteForMessage({
                message: { id: message.id, role: message.role, text: body },
                botName: item.speaker.name,
              }),
            )
          }
        >
          <MessageTouchSurface
            onLongPress={() => onMessageMenu(botTarget)}
            onSelectText={(point, surfaceTag) =>
              onSelectText({ message: botTarget, point, surfaceTag })
            }
            style={[
              styles.assistantPress,
              blocksNeedWidth(blocks) || reply.options !== null ? styles.assistantWide : null,
            ]}
          >
            {item.showSpeaker ? (
              <View style={styles.speakerRow}>
                {speaker !== null ? (
                  <BotAvatar
                    shape={speaker.avatarShape}
                    color={speaker.avatarColor}
                    size={18}
                    label={speaker.name}
                  />
                ) : null}
                <Text style={styles.speakerName} numberOfLines={1}>
                  {item.speaker.name}
                </Text>
              </View>
            ) : null}
            <MarkdownBody
              text={body}
              parsedBlocks={blocks}
              tone="assistant"
              onOpenFile={onOpenFile}
              onOpenLink={onOpenLink}
            />
            {reply.options !== null && reply.state !== null ? (
              <ChoiceButtons options={reply.options} state={reply.state} onChoose={onChoose} />
            ) : null}
            {message.attachments?.map((attachment, index) =>
              isImageAttachment(attachment) ? (
                <AttachmentImage
                  key={attachment.id}
                  native={native}
                  chat={chat}
                  messageId={String(message.id)}
                  index={index}
                  attachment={attachment}
                />
              ) : isPlayableVideoAttachment(attachment) ? (
                <VideoAttachmentCard
                  key={attachment.id}
                  native={native}
                  chat={chat}
                  attachment={attachment}
                />
              ) : (
                <View key={attachment.id} style={styles.attachment}>
                  <IconPaperclip size={14} color={tokens.textSecondary} strokeWidth={2} />
                  <Text style={styles.attachmentText} numberOfLines={1}>
                    {attachment.name}
                  </Text>
                </View>
              ),
            )}
          </MessageTouchSurface>
        </SwipeMessageRow>
      </View>
    );
  }
  if (item.kind !== "message") return null;
  const message = item.message;
  const text = ownerVisibleText(message.text);
  const role = message.role;
  const sentAt = Number.isNaN(Date.parse(message.createdAt)) ? null : new Date(message.createdAt);
  const quote = readPersonalReplyQuote(message.context);
  if (role === "user") {
    return (
      <View style={styles.messageRowEnd}>
        <SwipeMessageRow
          align="end"
          sentAt={sentAt}
          onReply={() => onReply(replyQuoteForMessage({ message, botName: currentUserId }))}
        >
          <View style={styles.userColumn}>
            <UserBubble
              native={native}
              chat={chat}
              messageId={String(message.id)}
              text={text}
              quote={quote}
              attachments={message.attachments}
              onLongPress={() =>
                onMessageMenu({
                  messageId: String(message.id),
                  name: "You",
                  text,
                  sentAt,
                  streaming: false,
                })
              }
            />
            <SkillTags skills={readPersonalSkillPicks(message.context)} />
            {inputs.readStatus !== null ? (
              <Text style={styles.readStatus}>
                {inputs.readStatus === "read"
                  ? "Read"
                  : inputs.readStatus === "queued"
                    ? "Queued"
                    : "Steering"}
              </Text>
            ) : null}
          </View>
        </SwipeMessageRow>
      </View>
    );
  }
  if (text.length === 0) return null;
  const reply = replyBody(text, message.streaming, inputs.choice, onChoose);
  const body = reply.body;
  const botTarget: MessageMenuTarget = {
    messageId: String(message.id),
    name: botName,
    text: body,
    sentAt,
    streaming: message.streaming,
  };
  const blocks = markdownBlocks(body);
  return (
    <View style={styles.messageRowStart}>
      <SwipeMessageRow
        align="start"
        sentAt={sentAt}
        onReply={() =>
          onReply(
            replyQuoteForMessage({
              message: { id: message.id, role: message.role, text: body },
              botName,
            }),
          )
        }
      >
        <MessageTouchSurface
          onLongPress={() => onMessageMenu(botTarget)}
          onSelectText={(point, surfaceTag) =>
            onSelectText({ message: botTarget, point, surfaceTag })
          }
          style={[
            styles.assistantPress,
            blocksNeedWidth(blocks) || reply.options !== null ? styles.assistantWide : null,
          ]}
        >
          <MarkdownBody
            text={body}
            parsedBlocks={blocks}
            messageId={String(message.id)}
            threadId={shared.threadId}
            native={native}
            chat={chat}
            tone="assistant"
            onOpenFile={onOpenFile}
            onOpenLink={onOpenLink}
          />
          {message.attachments?.map((attachment, index) =>
            isImageAttachment(attachment) ? (
              <AttachmentImage
                key={attachment.id}
                native={native}
                chat={chat}
                messageId={String(message.id)}
                index={index}
                attachment={attachment}
              />
            ) : isPlayableVideoAttachment(attachment) ? (
              <VideoAttachmentCard
                key={attachment.id}
                native={native}
                chat={chat}
                attachment={attachment}
              />
            ) : (
              <View key={attachment.id} style={styles.attachment}>
                <IconPaperclip size={14} color={tokens.textSecondary} strokeWidth={2} />
                <Text style={styles.attachmentText} numberOfLines={1}>
                  {attachment.name}
                </Text>
              </View>
            ),
          )}
          {reply.options !== null && reply.state !== null ? (
            <ChoiceButtons options={reply.options} state={reply.state} onChoose={onChoose} />
          ) : null}
          {inputs.contextUsed !== null && onContextUsed !== undefined ? (
            <ContextUsedButton messageId={inputs.contextUsed} onOpen={onContextUsed} />
          ) : null}
        </MessageTouchSurface>
      </SwipeMessageRow>
    </View>
  );
}, sameRowProps);

const EMPTY_ID_SET: ReadonlySet<string> = new Set();

/**
 * Rows that arrive or grow below the reader (the list is inverted: before the visible rows) move
 * the scroll offset with them, in the same frame. Only while scrolled up: at the newest message
 * the list has to follow a new one.
 */
const HOLD_READING_POSITION = { minIndexForVisible: 0 };

export function MessageList({
  threadId,
  native,
  chat,
  cardContext,
  items,
  pending,
  queued,
  botName,
  currentUserId,
  work,
  busy,
  latestMessageStatus,
  onReply,
  onMessageMenu,
  onSelectText,
  onOpenFile,
  onOpenLink,
  onChoose,
  onContextUsed,
  onCancelQueued,
  onRetryQueued,
  onRetryPending,
  onLoadEarlier,
  history,
  groupSpeaker,
  listControl,
  keyboardInset = 0,
  onHeightChange,
  openSettled = true,
}: {
  /** The chat this list shows, for the open timing. */
  readonly threadId: string;
  readonly native: NativePersonal;
  readonly chat: ChatEnvironment;
  readonly cardContext?: CardContext;
  readonly items: ReadonlyArray<ConversationItem>;
  readonly pending: ReadonlyArray<PendingSend>;
  readonly queued: ReadonlyArray<OutboxRow>;
  readonly botName: string;
  readonly currentUserId: string;
  readonly work: RunWork;
  readonly busy: boolean;
  readonly latestMessageStatus: LatestMessageReadStatus | null;
  readonly onReply: (quote: PersonalReplyQuote) => void;
  readonly onMessageMenu: (message: MessageMenuTarget) => void;
  readonly onSelectText: (request: SelectTextRequest) => void;
  readonly onOpenFile: ((request: FileOpenRequest) => void) | undefined;
  readonly onOpenLink: ((href: string) => void) | undefined;
  /** Sends an option from a reply's choices block; absent where nothing can be sent. */
  readonly onChoose?: ((text: string) => Promise<boolean>) | undefined;
  /** Shows what a reply's turn was given; absent where there is nothing to show it in. */
  readonly onContextUsed?: ((messageId: string) => void) | undefined;
  readonly onCancelQueued: (id: string) => void;
  readonly onRetryQueued: (id: string) => void;
  readonly onRetryPending?: ((id: string) => void) | undefined;
  /** Loads the next page of older messages; null where the chat cannot page. */
  readonly onLoadEarlier: (() => void) | null;
  /** The chat's older-history state: pages load by themselves as the list scrolls up. */
  readonly history: HistoryState;
  /** The body's keyboard padding, so the reveal runs after the list shrinks. */
  readonly keyboardInset?: number;
  /** Set by the chat screen so a card can bring itself above the keyboard. */
  readonly listControl?: { current: MessageListHandle | null };
  /** The measured list viewport, used to bound a focused card row. */
  readonly onHeightChange?: (height: number) => void;
  /** False while the chat's opening slide runs: rows off screen wait for it to end. */
  readonly openSettled?: boolean;
  /** Group transcripts only: who a member message belongs to. */
  readonly groupSpeaker?: (botId: string) => {
    readonly name: string;
    readonly avatarShape: BotAvatarShape;
    readonly avatarColor: string;
  } | null;
}) {
  // The clock at the top of this render: the stream metric reads it in a layout effect.
  // eslint-disable-next-line react/purity -- a measurement, it does not change what is drawn
  const renderStartedAt = performance.now();
  const listRef = useRef<FlatList<Row>>(null);
  const highRefresh = useHighRefresh();
  const arrivedIds = useMemo(
    () => (pending.length === 0 ? EMPTY_ID_SET : new Set(items.map((item) => item.id))),
    [items, pending.length],
  );
  const rows = useMemo<ReadonlyArray<Row>>(
    () => [
      // A hidden turn only marks where a turn began (contextTurns reads it); it draws nothing.
      ...items.flatMap((item) => (item.kind === "hidden-turn" ? [] : [itemRow(item)])),
      ...(work.phase === "idle"
        ? []
        : [{ kind: "work" as const, key: `work:${work.runId}`, work }]),
      ...pendingNotArrived(pending, arrivedIds).map((message): Row => ({
        kind: "pending",
        key: `pending:${message.id}`,
        message,
      })),
      ...queued.map((row): Row => ({ kind: "queued", key: `queued:${row.entry.id}`, row })),
    ],
    [arrivedIds, items, pending, queued, work],
  );
  useStreamCommitPerf(renderStartedAt, items, rows.length);
  const listCommitNoted = useRef(false);
  useLayoutEffect(() => {
    if (listCommitNoted.current || rows.length === 0) return;
    listCommitNoted.current = true;
    const committedAt = performance.now();
    noteListCommit(threadId, {
      at: committedAt,
      ms: committedAt - renderStartedAt,
      rows: rows.length,
    });
  });
  const [stabilizeContextTurns] = useState(() => createStableValue(sameStringMap));
  const [stabilizeChoiceStates] = useState(() => createStableValue(sameChoicesMap));
  const [stabilizeLatestStatus] = useState(() => createStableValue(sameLatestMessageStatus));
  const contextTurns = useMemo(
    () => stabilizeContextTurns(turnStartByAssistantItem(items)),
    [items, stabilizeContextTurns],
  );
  const choiceStates = useMemo(
    () => stabilizeChoiceStates(choicesStates(items, busy)),
    [items, busy, stabilizeChoiceStates],
  );
  const stableLatestStatus = stabilizeLatestStatus(latestMessageStatus);
  const [reverseRows] = useState(createRowReverser<Row>);
  // Rows rendered when the chat opens: those that cover the screen (openWindow.ts), fixed at
  // the first render with rows so FlatList keeps them; the rest render after the slide.
  const [openWindowOn] = useState(() => androidPerfOptimizationOn("android-chat-open-window"));
  const openRows = useRef<number | null>(null);
  if (openRows.current === null && rows.length > 0) {
    openRows.current = openWindowOn
      ? openRowCount(reverseRows(rows), Dimensions.get("window").height)
      : OPEN_ROWS_MAX;
  }
  // After the slide the kept rows grow back to 24 a few at a time, as 1.67.74 kept them, so a
  // scroll through them mounts nothing (nextKeptRows).
  const [keptRows, setKeptRows] = useState(0);
  const initialRows = Math.max(openRows.current ?? OPEN_ROWS_MAX, keptRows);
  const growKept = openSettled && openRows.current !== null;
  useEffect(() => {
    if (!growKept) return;
    const next = nextKeptRows(initialRows);
    if (next === null) return;
    const timer = setTimeout(() => setKeptRows(next), KEPT_ROWS_STEP_MS);
    return () => clearTimeout(timer);
  }, [growKept, initialRows]);
  const offscreenWindow = openWindowOn && !openSettled ? 1 : 9;
  const handlerProps = {
    onReply,
    onMessageMenu,
    onSelectText,
    onOpenFile,
    onOpenLink,
    onChoose,
    onContextUsed,
    onCancelQueued,
    onRetryQueued,
    onRetryPending,
  };
  // The screen passes new closures on every render; rows call through this ref so the shared
  // object, and with it every row, stays the same until something a row draws changes.
  const latestHandlers = useRef(handlerProps);
  useLayoutEffect(() => {
    latestHandlers.current = handlerProps;
  });
  const hasOpenFile = onOpenFile !== undefined;
  const hasOpenLink = onOpenLink !== undefined;
  const hasChoose = onChoose !== undefined;
  const hasContextUsed = onContextUsed !== undefined;
  const hasRetryPending = onRetryPending !== undefined;
  const shared = useMemo<RowShared>(
    () => ({
      threadId,
      native,
      chat,
      botName,
      currentUserId,
      onReply: (quote) => latestHandlers.current.onReply(quote),
      onMessageMenu: (message) => latestHandlers.current.onMessageMenu(message),
      onSelectText: (request) => latestHandlers.current.onSelectText(request),
      onOpenFile: hasOpenFile
        ? (request) => latestHandlers.current.onOpenFile?.(request)
        : undefined,
      onOpenLink: hasOpenLink ? (href) => latestHandlers.current.onOpenLink?.(href) : undefined,
      onChoose: hasChoose
        ? (text) => latestHandlers.current.onChoose?.(text) ?? Promise.resolve(false)
        : undefined,
      onContextUsed: hasContextUsed
        ? (messageId) => latestHandlers.current.onContextUsed?.(messageId)
        : undefined,
      onCancelQueued: (id) => latestHandlers.current.onCancelQueued(id),
      onRetryQueued: (id) => latestHandlers.current.onRetryQueued(id),
      onRetryPending: hasRetryPending
        ? (id) => latestHandlers.current.onRetryPending?.(id)
        : undefined,
    }),
    [
      threadId,
      native,
      chat,
      botName,
      currentUserId,
      hasOpenFile,
      hasOpenLink,
      hasChoose,
      hasContextUsed,
      hasRetryPending,
    ],
  );
  // A day divider's words depend on today's date. The day key makes a new day a new context, so
  // "Today" turns to "Yesterday" on its own, whatever the card context does. The zone does the same.
  const timeZone = useTimeZone();
  const today = dayKey(new Date(useNow()), timeZone);
  // Everything besides the row itself that a row reads: what the list re-renders its rows for.
  const rowContext = useMemo<RowContext>(
    () => ({
      choiceStates,
      contextTurns,
      latestMessageStatus: stableLatestStatus,
      cardContext,
      dayLabel: (at) => formatDayDividerOn(at, today, timeZone),
      groupSpeaker,
    }),
    [choiceStates, contextTurns, stableLatestStatus, cardContext, groupSpeaker, today, timeZone],
  );
  const renderItem = useCallback(
    ({ item: row }: ListRenderItemInfo<Row>) => (
      <ChatRow inputs={rowInputs(row, rowContext)} shared={shared} />
    ),
    [rowContext, shared],
  );
  const lastReveal = useRef<string | null>(null);
  const scrollToCard = useCallback(
    (itemId: string) => {
      lastReveal.current = itemId;
      const index = scrollIndexForItem(rows, itemId);
      if (index === null) return;
      // Inverted: viewPosition 0 puts the card's bottom, where Save sits, at
      // the visible bottom. The card is bounded to the list while the keyboard
      // is open, so its whole body fits above the composer.
      listRef.current?.scrollToIndex({
        index,
        viewPosition: CARD_REVEAL_VIEW_POSITION,
        animated: true,
      });
    },
    [rows],
  );
  useEffect(() => {
    if (listControl === undefined) return;
    // eslint-disable-next-line react/immutability -- the parent's ref is this list's imperative handle
    listControl.current = { scrollToCard };
    return () => {
      if (listControl.current?.scrollToCard === scrollToCard) listControl.current = null;
    };
  }, [listControl, scrollToCard]);
  useEffect(() => {
    if (keyboardInset <= 0 || lastReveal.current === null) return;
    const frame = requestAnimationFrame(() => {
      if (lastReveal.current !== null) scrollToCard(lastReveal.current);
    });
    return () => cancelAnimationFrame(frame);
  }, [keyboardInset, scrollToCard]);

  const [jumpShown, setJumpShown] = useState(false);
  const jumpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearJumpTimer = () => {
    if (jumpTimer.current !== null) {
      clearTimeout(jumpTimer.current);
      jumpTimer.current = null;
    }
  };
  const historyAutoLoad = useHistoryAutoLoad({
    threadId,
    hasMoreHistory: history.hasMoreHistory,
    loading: history.loading,
    error: history.error,
    leadingItemId: items[0]?.id ?? null,
    suppressed: !openSettled,
    onLoadEarlier,
  });
  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const offsetY = event.nativeEvent.contentOffset.y;
    historyAutoLoad.onScroll({
      offsetFromNewest: offsetY,
      viewportSize: event.nativeEvent.layoutMeasurement.height,
      contentSize: event.nativeEvent.contentSize.height,
    });
    clearJumpTimer();
    jumpTimer.current = setTimeout(() => {
      jumpTimer.current = null;
      setJumpShown(jumpVisible(offsetY));
    }, JUMP_SETTLE_MS);
  };
  useEffect(
    () => () => {
      if (jumpTimer.current !== null) clearTimeout(jumpTimer.current);
    },
    [],
  );
  const jumpToLatest = () => {
    clearJumpTimer();
    setJumpShown(false);
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
  };

  return (
    <View style={styles.listWrap}>
      <FlatList
        ref={listRef}
        data={reverseRows(rows)}
        extraData={rowContext}
        inverted
        nestedScrollEnabled
        onLayout={(event) => {
          historyAutoLoad.onViewportSize(event.nativeEvent.layout.height);
          onHeightChange?.(event.nativeEvent.layout.height);
        }}
        onContentSizeChange={(_width, height) => historyAutoLoad.onContentSize(height)}
        onEndReached={historyAutoLoad.onReachedOldest}
        onEndReachedThreshold={0.5}
        onScroll={onScroll}
        scrollEventThrottle={16}
        style={styles.list}
        keyExtractor={rowKey}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        initialNumToRender={initialRows}
        maxToRenderPerBatch={16}
        windowSize={offscreenWindow}
        removeClippedSubviews
        maintainVisibleContentPosition={jumpShown ? HOLD_READING_POSITION : null}
        onScrollToIndexFailed={() => listRef.current?.scrollToOffset({ offset: 0, animated: true })}
        {...highRefresh}
        ListFooterComponent={<HistoryEdge history={history} onRetry={onLoadEarlier} />}
        renderItem={renderItem}
      />
      {jumpShown ? (
        <View style={styles.jumpWrap} pointerEvents="box-none">
          <Pressable
            onPress={jumpToLatest}
            accessibilityRole="button"
            accessibilityLabel="Jump to latest message"
            style={styles.jumpButton}
          >
            <View style={styles.jumpDisc}>
              <IconArrowDown size={18} color={tokens.text} strokeWidth={2} />
            </View>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

export type HistoryState = {
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly error: string | null;
};

/**
 * The top of the loaded chat (the inverted list's footer). While older messages remain it keeps
 * one fixed-height row, a spinner while a page loads, so nothing on screen moves when a load
 * starts or ends. A failed page shows the only button: retry.
 */
export function HistoryEdge({
  history,
  onRetry,
}: {
  readonly history: HistoryState;
  readonly onRetry: (() => void) | null;
}) {
  if (history.error !== null && onRetry !== null) {
    return (
      <Pressable
        onPress={onRetry}
        accessibilityRole="button"
        accessibilityLabel="Retry loading earlier messages"
        style={styles.historyEdge}
      >
        <Text style={styles.historyRetryText}>Couldn't load earlier messages. Tap to retry</Text>
      </Pressable>
    );
  }
  if (!history.hasMoreHistory || onRetry === null) return null;
  return (
    <View
      style={styles.historyEdge}
      accessibilityLabel={history.loading ? "Loading earlier messages" : undefined}
    >
      {history.loading ? <ActivityIndicator size="small" color={tokens.textSecondary} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  listWrap: { flex: 1 },
  list: { flex: 1 },
  content: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 16, gap: 10 },
  messageRowEnd: { width: "100%", alignItems: "flex-end" },
  messageRowStart: { width: "100%", alignItems: "flex-start" },
  alignEnd: { alignItems: "flex-end" },
  alignStart: { alignItems: "flex-start" },
  swipeRow: { width: "100%" },
  swipeContent: { width: "100%" },
  swipeTime: { position: "absolute", zIndex: 1 },
  swipeTimeStart: { left: 4 },
  swipeTimeEnd: { right: 4 },
  userColumn: { alignSelf: "flex-end", alignItems: "flex-end", gap: 4, maxWidth: "78%" },
  userBubble: {
    alignSelf: "flex-end",
    maxWidth: "100%",
    borderRadius: 20,
    backgroundColor: tokens.fillMuted,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  pendingBubble: { opacity: 0.82 },
  pendingState: { color: tokens.textSecondary, fontSize: 12, lineHeight: 17, marginTop: 6 },
  pendingFooter: { flexDirection: "row", alignItems: "center", gap: 10, marginTop: 2 },
  pendingFailed: { color: tokens.danger, fontSize: 12, lineHeight: 17 },
  pendingRetry: { minHeight: 44, minWidth: 44, justifyContent: "center" },
  pendingRetryText: { color: tokens.text, fontSize: 12, fontWeight: "600" },
  userText: { color: tokens.text, fontSize: 15, lineHeight: 21 },
  assistantPress: { alignSelf: "flex-start", maxWidth: "90%", gap: 6 },
  speakerRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  speakerName: {
    color: tokens.textSecondary,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "600",
    flexShrink: 1,
  },
  assistantWide: { width: "90%" },
  assistantText: { color: tokens.text, fontSize: 15, lineHeight: 22 },
  markdown: { gap: 6, maxWidth: "100%" },
  bold: { fontWeight: "700" },
  italic: { fontStyle: "italic" },
  strike: { textDecorationLine: "line-through" },
  link: {
    color: tokens.primary,
    textDecorationLine: "underline",
    fontSize: 15,
  },
  inlineCode: {
    fontFamily: "monospace",
    backgroundColor: tokens.fillMuted,
    color: tokens.text,
    fontSize: 14,
  },
  fileNameOnly: { color: tokens.text, fontSize: 14 },
  flow: { maxWidth: "100%" },
  flowLine: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", minHeight: 22 },
  fileList: { gap: 6, alignItems: "flex-start" },
  fileChipButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    maxWidth: "100%",
    borderRadius: 8,
    backgroundColor: tokens.fillMuted,
    paddingHorizontal: 8,
    paddingVertical: 4,
    marginVertical: 1,
  },
  fileChipPressed: { opacity: 0.7 },
  fileChipName: {
    color: tokens.textSecondary,
    fontSize: 13,
    lineHeight: 18,
    flexShrink: 1,
  },
  heading1: { fontSize: 22, lineHeight: 28, fontWeight: "700" },
  heading2: { fontSize: 19, lineHeight: 25, fontWeight: "700" },
  heading3: { fontSize: 17, lineHeight: 23, fontWeight: "700" },
  heading4: { fontSize: 16, lineHeight: 22, fontWeight: "700" },
  heading5: { fontSize: 15, lineHeight: 21, fontWeight: "700" },
  heading6: { fontSize: 14, lineHeight: 20, fontWeight: "700", color: tokens.textSecondary },
  codeBlock: {
    backgroundColor: tokens.surface,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    padding: 10,
  },
  codeText: { color: tokens.text, fontSize: 13, lineHeight: 19, fontFamily: "monospace" },
  tableScroll: { maxWidth: "100%", flexGrow: 0 },
  table: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    borderRadius: 10,
    overflow: "hidden",
  },
  tableRow: { flexDirection: "row" },
  tableHeaderRow: { backgroundColor: tokens.surface },
  tableCell: { paddingHorizontal: 10, paddingVertical: 7, justifyContent: "center" },
  tableCellDivider: {
    borderRightWidth: StyleSheet.hairlineWidth,
    borderRightColor: tokens.border,
  },
  tableRowDivider: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: tokens.border,
  },
  tableText: { color: tokens.text, fontSize: 13, lineHeight: 18 },
  tableHeaderText: { color: tokens.sectionLabel, fontWeight: "700" },
  listRow: { flexDirection: "row", gap: 6, alignItems: "flex-start" },
  marker: { minWidth: 12, fontSize: 14, lineHeight: 21, color: tokens.textSecondary },
  flex: { flex: 1 },
  quote: { borderLeftWidth: 2, borderLeftColor: tokens.borderStrong, paddingLeft: 8 },
  quoteText: { color: tokens.textSecondary },
  rule: {
    alignSelf: "stretch",
    height: StyleSheet.hairlineWidth,
    backgroundColor: tokens.borderStrong,
    marginVertical: 6,
  },
  taskBox: { minWidth: 16, height: 21, justifyContent: "center" },
  taskDone: { color: tokens.textSecondary },
  dividerRow: { alignItems: "center", paddingVertical: 8 },
  dividerText: { color: tokens.textTertiary, fontSize: 12, lineHeight: 16 },
  notice: {
    color: tokens.textSecondary,
    fontSize: 13,
    lineHeight: 18,
    textAlign: "center",
    paddingHorizontal: 8,
  },
  work: { gap: 4, paddingLeft: 2 },
  workRow: { flexDirection: "row", alignItems: "center", gap: 7 },
  workDot: { width: 5, height: 5, borderRadius: 999, backgroundColor: tokens.borderStrong },
  workError: { backgroundColor: tokens.danger },
  workText: { color: tokens.textSecondary, fontSize: 13, lineHeight: 18, flex: 1 },
  planCard: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    backgroundColor: tokens.surface,
    padding: 12,
    gap: 6,
  },
  planLabel: {
    color: tokens.textTertiary,
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 0.6,
    textTransform: "uppercase",
  },
  quoteChip: {
    borderLeftWidth: 2,
    borderLeftColor: tokens.borderStrong,
    paddingLeft: 8,
    marginBottom: 6,
    gap: 1,
  },
  quoteName: { color: tokens.text, fontSize: 12, fontWeight: "600" },
  quoteExcerpt: { color: tokens.textSecondary, fontSize: 12, lineHeight: 16 },
  readStatus: { color: tokens.textTertiary, fontSize: 11, lineHeight: 15 },
  contextUsedButton: { alignSelf: "flex-start", paddingTop: 2, paddingBottom: 8, paddingRight: 12 },
  contextUsed: { color: tokens.textSecondary, fontSize: 12, lineHeight: 17 },
  sentAt: { color: tokens.textTertiary, fontSize: 12 },
  sentAtEnd: { textAlign: "right" },
  attachment: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    alignSelf: "flex-start",
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    backgroundColor: tokens.surface,
    paddingHorizontal: 9,
    paddingVertical: 6,
    maxWidth: "90%",
  },
  attachmentText: { color: tokens.text, fontSize: 13, flexShrink: 1 },
  queuedFooter: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    maxWidth: "100%",
    marginTop: 6,
  },
  queuedState: { color: tokens.textSecondary, fontSize: 12, flexShrink: 1 },
  queuedButton: { minHeight: 32, justifyContent: "center", flexShrink: 0 },
  queuedButtonText: { color: tokens.text, fontSize: 12, fontWeight: "600" },
  historyEdge: { height: 44, alignItems: "center", justifyContent: "center" },
  historyRetryText: { color: tokens.textSecondary, fontSize: 13 },
  jumpWrap: { position: "absolute", left: 0, right: 0, bottom: 8, alignItems: "center" },
  jumpButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  jumpDisc: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: tokens.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
  },
});
