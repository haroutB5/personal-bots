/**
 * The chat's markdown: the shared GitHub-flavoured parser (the same one the
 * server's file-read grant walks), with a cache that reuses the settled blocks
 * of a streaming reply, and the comparisons the list uses to skip redraws.
 */

import {
  parseMarkdown,
  type FileLink,
  type InlineSpan,
  type MarkdownBlock,
  type MarkdownCell,
  type MarkdownTable,
} from "@t3tools/shared/markdown";
import { linkTarget } from "@t3tools/shared/messageFileLinks";

export { linkTarget };
export type { FileLink, InlineSpan, MarkdownBlock, MarkdownCell, MarkdownTable };

/** Whether a span list holds a file link, at any depth of emphasis. */
export function hasFileSpan(spans: ReadonlyArray<InlineSpan>): boolean {
  return spans.some((span) => {
    if (span.kind === "file") return true;
    if (span.kind === "bold" || span.kind === "italic" || span.kind === "strike") {
      return span.spans !== undefined && hasFileSpan(span.spans);
    }
    return false;
  });
}

function sameFileLinks(
  a: ReadonlyArray<FileLink> | undefined,
  b: ReadonlyArray<FileLink> | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (left === right) continue;
    if (left.path !== right.path || left.label !== right.label || left.name !== right.name) {
      return false;
    }
  }
  return true;
}

function sameInlineSpan(a: InlineSpan, b: InlineSpan): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "text":
    case "code":
      return a.text === (b as typeof a).text;
    case "link": {
      const right = b as typeof a;
      return (
        a.text === right.text && a.href === right.href && sameInlineSpans(a.spans, right.spans)
      );
    }
    case "file": {
      const right = b as typeof a;
      return a.path === right.path && a.label === right.label && a.name === right.name;
    }
    case "bold":
    case "italic":
    case "strike": {
      const right = b as typeof a;
      return a.text === right.text && sameInlineSpans(a.spans, right.spans);
    }
  }
}

function sameInlineSpans(
  a: ReadonlyArray<InlineSpan> | undefined,
  b: ReadonlyArray<InlineSpan> | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!sameInlineSpan(a[i]!, b[i]!)) return false;
  }
  return true;
}

function sameMarkdownCell(a: MarkdownCell, b: MarkdownCell): boolean {
  return a === b || (a.text === b.text && sameInlineSpans(a.spans, b.spans));
}

function sameMarkdownTable(a: MarkdownTable, b: MarkdownTable): boolean {
  if (a === b) return true;
  if (
    a.header.length !== b.header.length ||
    a.aligns.length !== b.aligns.length ||
    a.rows.length !== b.rows.length
  ) {
    return false;
  }
  for (let i = 0; i < a.aligns.length; i += 1) {
    if (a.aligns[i] !== b.aligns[i]) return false;
  }
  for (let i = 0; i < a.header.length; i += 1) {
    if (!sameMarkdownCell(a.header[i]!, b.header[i]!)) return false;
  }
  for (let r = 0; r < a.rows.length; r += 1) {
    const leftRow = a.rows[r]!;
    const rightRow = b.rows[r]!;
    if (leftRow === rightRow) continue;
    if (leftRow.length !== rightRow.length) return false;
    for (let c = 0; c < leftRow.length; c += 1) {
      if (!sameMarkdownCell(leftRow[c]!, rightRow[c]!)) return false;
    }
  }
  return true;
}

function sameBlocks(a: ReadonlyArray<MarkdownBlock>, b: ReadonlyArray<MarkdownBlock>): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!sameBlock(a[i]!, b[i]!)) return false;
  }
  return true;
}

/** Same drawn content, so a block parsed again from grown text need not redraw. */
export function sameBlock(a: MarkdownBlock, b: MarkdownBlock): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "rule":
      return true;
    case "code": {
      const right = b as typeof a;
      return a.text === right.text && a.language === right.language;
    }
    case "table":
      return sameMarkdownTable(a.table, (b as typeof a).table);
    case "quote": {
      const right = b as typeof a;
      return a.text === right.text && sameBlocks(a.blocks, right.blocks);
    }
    case "bullet":
    case "number": {
      const right = b as typeof a;
      return (
        a.text === right.text &&
        a.marker === right.marker &&
        a.depth === right.depth &&
        a.task === right.task &&
        sameFileLinks(a.files, right.files) &&
        sameInlineSpans(a.spans, right.spans)
      );
    }
    case "heading": {
      const right = b as typeof a;
      return (
        a.level === right.level &&
        a.text === right.text &&
        sameFileLinks(a.files, right.files) &&
        sameInlineSpans(a.spans, right.spans)
      );
    }
    case "paragraph": {
      const right = b as typeof a;
      return (
        a.text === right.text &&
        sameFileLinks(a.files, right.files) &&
        sameInlineSpans(a.spans, right.spans)
      );
    }
  }
}

interface ParsedMarkdownCacheEntry {
  readonly normalized: string;
  readonly blocks: ReadonlyArray<MarkdownBlock>;
  /** End offset (in `normalized`) of the last terminated blank line outside any code fence. */
  readonly safeOffset: number;
  readonly safeBlockCount: number;
}

const PARSED_CACHE_LIMIT = 12;
const parsedCache: ParsedMarkdownCacheEntry[] = [];

function storeParsedCache(entry: ParsedMarkdownCacheEntry, replaceIndex?: number): void {
  if (replaceIndex !== undefined) {
    parsedCache.splice(replaceIndex, 1);
  } else if (parsedCache.length >= PARSED_CACHE_LIMIT) {
    parsedCache.shift();
  }
  parsedCache.push(entry);
}

export function markdownBlocks(source: string): ReadonlyArray<MarkdownBlock> {
  const normalized = source.includes("\r") ? source.replaceAll("\r\n", "\n") : source;
  let bestPrefixIdx = -1;
  let bestSafeOffset = 0;
  for (let i = parsedCache.length - 1; i >= 0; i -= 1) {
    const entry = parsedCache[i]!;
    if (entry.normalized === normalized) {
      return entry.blocks;
    }
    if (
      entry.safeOffset > bestSafeOffset &&
      normalized.length > entry.safeOffset &&
      normalized.startsWith(entry.normalized.slice(0, entry.safeOffset))
    ) {
      bestSafeOffset = entry.safeOffset;
      bestPrefixIdx = i;
    }
  }
  if (bestPrefixIdx !== -1) {
    const base = parsedCache[bestPrefixIdx]!;
    const tail = parseMarkdown(normalized.slice(base.safeOffset));
    const blocks = [...base.blocks.slice(0, base.safeBlockCount), ...tail.blocks];
    storeParsedCache(
      {
        normalized,
        blocks,
        safeOffset: base.safeOffset + tail.safeOffset,
        safeBlockCount: base.safeBlockCount + tail.safeBlockCount,
      },
      bestPrefixIdx,
    );
    return blocks;
  }
  const parsed = parseMarkdown(normalized);
  storeParsedCache({
    normalized,
    blocks: parsed.blocks,
    safeOffset: parsed.safeOffset,
    safeBlockCount: parsed.safeBlockCount,
  });
  return parsed.blocks;
}

/** Whether already-parsed markdown blocks need a definite bubble width on Android. */
export function blocksNeedWidth(blocks: ReadonlyArray<MarkdownBlock>): boolean {
  for (const block of blocks) {
    switch (block.kind) {
      case "bullet":
      case "number":
      case "code":
      case "table":
      case "rule":
        return true;
      case "quote":
        if (blocksNeedWidth(block.blocks)) return true;
        break;
      default:
        if (block.files !== undefined || hasFileSpan(block.spans)) return true;
    }
  }
  return false;
}

/**
 * Lists and code blocks put a flexing column inside a shrink-to-fit bubble, and
 * a table puts a horizontal scroll there. Android lays that out during an
 * unclamped intrinsic pass, so it collapses. Those messages need a definite width.
 * A rule is a hairline that has no width of its own.
 */
export function markdownNeedsWidth(source: string): boolean {
  return blocksNeedWidth(markdownBlocks(source));
}
