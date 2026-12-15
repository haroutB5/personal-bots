/**
 * GitHub-flavoured markdown parsed into what a native `Text` draws. The phone
 * renderer and the server's file-read grant share this parse, so a path shown
 * as a file is exactly a path the server accepts.
 */

import { linkTarget, pathLike } from "./fileLinkTarget.ts";

export interface FileLink {
  readonly path: string;
  readonly label: string;
  /** The last path segment, drawn in the chip. */
  readonly name: string;
}

export type EmphasisKind = "bold" | "italic" | "strike";

export type InlineSpan =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: EmphasisKind;
      /** The inner text: literal when `spans` is absent, the markdown source when present. */
      readonly text: string;
      /** The parsed inner spans, set only when the inner text carries markup. */
      readonly spans?: ReadonlyArray<InlineSpan>;
    }
  | { readonly kind: "code"; readonly text: string }
  | {
      readonly kind: "link";
      /** The label as plain text. */
      readonly text: string;
      readonly href: string;
      /** The label's parsed spans, set only when it carries markup. */
      readonly spans?: ReadonlyArray<InlineSpan>;
    }
  | ({ readonly kind: "file" } & FileLink);

export type TableAlign = "left" | "center" | "right";

export interface MarkdownCell {
  readonly spans: ReadonlyArray<InlineSpan>;
  readonly text: string;
}

export interface MarkdownTable {
  readonly header: ReadonlyArray<MarkdownCell>;
  readonly aligns: ReadonlyArray<TableAlign>;
  readonly rows: ReadonlyArray<ReadonlyArray<MarkdownCell>>;
}

export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export type MarkdownBlock =
  | {
      readonly kind: "paragraph";
      readonly spans: ReadonlyArray<InlineSpan>;
      readonly text: string;
      /** Set when the block is nothing but file links, so it renders as chips. */
      readonly files?: ReadonlyArray<FileLink>;
    }
  | {
      readonly kind: "heading";
      readonly level: HeadingLevel;
      readonly spans: ReadonlyArray<InlineSpan>;
      readonly text: string;
      readonly files?: ReadonlyArray<FileLink>;
    }
  | {
      readonly kind: "bullet" | "number";
      readonly spans: ReadonlyArray<InlineSpan>;
      readonly text: string;
      readonly marker: string;
      /** 0 for a top-level list item, 1 for a nested one, and so on. */
      readonly depth: number;
      /** A task list item: `- [ ]` is open, `- [x]` is done. */
      readonly task?: "open" | "done";
      readonly files?: ReadonlyArray<FileLink>;
    }
  | {
      readonly kind: "quote";
      /** The quoted blocks, parsed like a message of their own. */
      readonly blocks: ReadonlyArray<MarkdownBlock>;
      /** The quoted source without its `>` markers. */
      readonly text: string;
    }
  | { readonly kind: "code"; readonly text: string; readonly language?: string }
  | { readonly kind: "table"; readonly table: MarkdownTable }
  | { readonly kind: "rule" };

export interface ParsedMarkdown {
  readonly blocks: ReadonlyArray<MarkdownBlock>;
  /** End offset of the last terminated blank line outside any fence: the text before it is final. */
  readonly safeOffset: number;
  /** How many blocks come from the text before `safeOffset`. */
  readonly safeBlockCount: number;
}

/** Emphasis nested deeper than this draws as plain text of its level. */
const MAX_INLINE_DEPTH = 12;
/** A link label longer than this is not looked for, so stray brackets stay linear. */
const MAX_LABEL_LENGTH = 1000;
/** A link destination longer than this is not one, so a run of unclosed `(` stays linear. */
const MAX_DESTINATION_LENGTH = 4096;
const MAX_DESTINATION_PARENS = 32;

const ESCAPABLE = /[!-/:-@[-`{-~]/u;
const HAS_INLINE_SYNTAX = /[\\`![<*_~]/u;
const SPECIAL = /[\\`![<*_~]|https?:\/\//giu;
const AUTOLINK = /<(https?:\/\/[^\s<>]+)>/iuy;
/** A web address written out in plain text. Only http and https count. */
const BARE_ADDRESS = /https?:\/\/[^\s<>`*]+/iuy;
const ADDRESS_TRAILING_PUNCTUATION = /[.,;:!?'"*_~]$/u;
const CLOSERS: ReadonlyArray<readonly [string, string]> = [
  [")", "("],
  ["]", "["],
  ["}", "{"],
];

type DelimChar = "*" | "_" | "~";

interface InlineOptions {
  /** Links, autolinks and bare addresses; off inside a link label. */
  readonly links: boolean;
  /** Path-like code spans become files; off inside a link label. */
  readonly files: boolean;
}

const FULL: InlineOptions = { links: true, files: true };
const LABEL: InlineOptions = { links: false, files: false };

interface NodeLinks {
  prev: Node | null;
  next: Node | null;
  /** Grows along the list and survives wrapping, so a node that left the list can still bound a search. */
  order: number;
}

interface DelimNode extends NodeLinks {
  readonly type: "delim";
  readonly char: DelimChar;
  /** Characters of the run not yet used by a match. */
  count: number;
  /** The run's length as written, for the rule of three. */
  readonly orig: number;
  canOpen: boolean;
  canClose: boolean;
  /** Source offsets of the unused characters. */
  start: number;
  end: number;
}

type Node =
  | (NodeLinks & { readonly type: "text"; readonly text: string })
  | (NodeLinks & { readonly type: "span"; readonly span: InlineSpan })
  | DelimNode
  | (NodeLinks & {
      readonly type: "emph";
      readonly kind: EmphasisKind;
      readonly children: ReadonlyArray<Node>;
      readonly raw: string;
    });

interface NodeList {
  head: Node | null;
  tail: Node | null;
  appended: number;
}

function isSpace(char: string | undefined): boolean {
  return char === undefined || /\s/u.test(char);
}

function isPunctuation(char: string | undefined): boolean {
  return char !== undefined && /[\p{P}\p{S}]/u.test(char);
}

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}]/u.test(char);
}

function runLength(source: string, start: number, char: string): number {
  let end = start;
  while (source[end] === char) end += 1;
  return end - start;
}

/** Where each backtick run starts, by run length, in source order; built on first use. */
type BacktickRuns = { byLength: Map<number, number[]> | null };

function backtickRuns(source: string, runs: BacktickRuns): Map<number, number[]> {
  if (runs.byLength !== null) return runs.byLength;
  const byLength = new Map<number, number[]>();
  for (let at = source.indexOf("`"); at !== -1;) {
    const length = runLength(source, at, "`");
    const starts = byLength.get(length);
    if (starts === undefined) byLength.set(length, [at]);
    else starts.push(at);
    at = source.indexOf("`", at + length);
  }
  runs.byLength = byLength;
  return byLength;
}

/**
 * Where the first backtick run of exactly `run` at or after `from` starts, or -1. One index
 * of the runs and a binary search, so stray backticks (even inside link labels, which look
 * for closers from every `[`) stay cheap.
 */
function codeClose(source: string, from: number, run: number, runs: BacktickRuns): number {
  const starts = backtickRuns(source, runs).get(run);
  if (starts === undefined) return -1;
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (starts[middle]! < from) low = middle + 1;
    else high = middle;
  }
  return low < starts.length ? starts[low]! : -1;
}

function unescape(text: string): string {
  return text.includes("\\") ? text.replace(/\\([!-/:-@[-`{-~])/gu, "$1") : text;
}

function skipSpace(source: string, from: number): number {
  let at = from;
  while (at < source.length && /[ \t\n]/u.test(source[at] ?? "")) at += 1;
  return at;
}

interface LinkMatch {
  readonly labelEnd: number;
  readonly destination: string;
  readonly end: number;
}

/** A `[label](destination "title")` starting at `start`, or null. */
function linkAt(
  source: string,
  start: number,
  runs: BacktickRuns,
  allowEmptyLabel = false,
): LinkMatch | null {
  let depth = 0;
  let index = start + 1;
  for (;;) {
    if (index >= source.length || index - start > MAX_LABEL_LENGTH) return null;
    const char = source[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "`") {
      const run = runLength(source, index, "`");
      const close = codeClose(source, index + run, run, runs);
      index = close === -1 ? index + run : close + run;
      continue;
    }
    if (char === "[") depth += 1;
    else if (char === "]") {
      if (depth === 0) break;
      depth -= 1;
    }
    index += 1;
  }
  const labelEnd = index;
  if ((!allowEmptyLabel && labelEnd === start + 1) || source[labelEnd + 1] !== "(") return null;
  let at = skipSpace(source, labelEnd + 2);
  let destination: string;
  if (source[at] === "<") {
    let close = at + 1;
    while (
      close < source.length &&
      !"<>\n".includes(source[close] ?? "") &&
      close - at <= MAX_DESTINATION_LENGTH
    ) {
      close += source[close] === "\\" ? 2 : 1;
    }
    if (source[close] !== ">") return null;
    destination = unescape(source.slice(at + 1, close));
    at = close + 1;
  } else {
    const from = at;
    let parens = 0;
    while (at < source.length) {
      const char = source[at] ?? "";
      if (char === "\\" && ESCAPABLE.test(source[at + 1] ?? "")) {
        at += 2;
        continue;
      }
      if (/\s/u.test(char) || char < " " || at - from > MAX_DESTINATION_LENGTH) break;
      if (char === "(") {
        parens += 1;
        // cmark's limit: deeper nesting is not a destination, so a run of `(` stays cheap.
        if (parens > MAX_DESTINATION_PARENS) return null;
      } else if (char === ")") {
        if (parens === 0) break;
        parens -= 1;
      }
      at += 1;
    }
    if (parens !== 0) return null;
    destination = unescape(source.slice(from, at));
  }
  if (destination.length === 0) return null;
  const beforeTitle = at;
  at = skipSpace(source, at);
  const quote = source[at];
  if (at > beforeTitle && (quote === '"' || quote === "'" || quote === "(")) {
    const closer = quote === "(" ? ")" : quote;
    let close = at + 1;
    while (close < source.length && source[close] !== closer && close - at <= MAX_LABEL_LENGTH) {
      close += source[close] === "\\" ? 2 : 1;
    }
    if (close >= source.length || source[close] !== closer) return null;
    at = skipSpace(source, close + 1);
  }
  if (source[at] !== ")") return null;
  return { labelEnd, destination, end: at + 1 };
}

function count(text: string, character: string): number {
  let found = 0;
  for (let at = text.indexOf(character); at !== -1; at = text.indexOf(character, at + 1))
    found += 1;
  return found;
}

/**
 * Where a written-out address really ends: sentence punctuation after it is
 * not part of it, and a closing bracket is only when the address opened one.
 */
function trimAddress(candidate: string): string {
  // Bracket counts are kept as the address shrinks, so a long run of `)` stays linear.
  const counts = new Map<string, number>();
  for (const [close, open] of CLOSERS) {
    counts.set(close, count(candidate, close));
    counts.set(open, count(candidate, open));
  }
  let end = candidate.length;
  while (end > 0) {
    const last = candidate[end - 1] ?? "";
    if (ADDRESS_TRAILING_PUNCTUATION.test(last)) {
      end -= 1;
      continue;
    }
    const closer = CLOSERS.find(([close]) => close === last);
    if (closer !== undefined && counts.get(closer[0])! > counts.get(closer[1])!) {
      counts.set(closer[0], counts.get(closer[0])! - 1);
      end -= 1;
      continue;
    }
    break;
  }
  return candidate.slice(0, end);
}

function fileBasename(path: string): string {
  return (
    path
      .split(/[\\/]/u)
      .filter((part) => part.length > 0)
      .at(-1) ?? path
  );
}

function fileLink(path: string, label: string): { readonly kind: "file" } & FileLink {
  return { kind: "file", path, label, name: fileBasename(path) || label };
}

function codeSpan(raw: string, files: boolean): InlineSpan {
  const multiline = raw.includes("\n");
  let text = multiline ? raw.replaceAll("\n", " ") : raw;
  if (text.length >= 2 && text.startsWith(" ") && text.endsWith(" ") && text.trim().length > 0) {
    text = text.slice(1, -1);
  }
  // A span broken over lines is code, never a path the server would grant.
  if (files && !multiline && pathLike(text)) return fileLink(text.trim(), text);
  return { kind: "code", text };
}

function isPlainText(spans: ReadonlyArray<InlineSpan>): boolean {
  return spans.length === 0 || (spans.length === 1 && spans[0]?.kind === "text");
}

/** The text a run of spans reads as, with no markup. */
export function plainText(spans: ReadonlyArray<InlineSpan>): string {
  let text = "";
  for (const span of spans) {
    if (span.kind === "file") text += span.label;
    else if (span.kind === "link" || span.kind === "text" || span.kind === "code") {
      text += span.text;
    } else text += span.spans === undefined ? span.text : plainText(span.spans);
  }
  return text;
}

function makeLink(label: string, href: string, depth: number): InlineSpan {
  const children = label.length === 0 ? [] : inline(label, depth + 1, LABEL);
  const text = plainText(children);
  const target = linkTarget(href);
  if (target.kind === "file") return fileLink(target.path, text || fileBasename(target.path));
  const linkText = text || href;
  return isPlainText(children)
    ? { kind: "link", text: linkText, href }
    : { kind: "link", text: linkText, href, spans: children };
}

function append(list: NodeList, node: Node): void {
  node.order = list.appended;
  list.appended += 1;
  node.prev = list.tail;
  node.next = null;
  if (list.tail === null) list.head = node;
  else list.tail.next = node;
  list.tail = node;
}

function unlink(list: NodeList, node: Node): void {
  if (node.prev === null) list.head = node.next;
  else node.prev.next = node.next;
  if (node.next === null) list.tail = node.prev;
  else node.next.prev = node.prev;
}

/** Splits inline source into text, finished spans and emphasis delimiter runs. */
function scan(source: string, depth: number, options: InlineOptions): NodeList {
  const list: NodeList = { head: null, tail: null, appended: 0 };
  const runs: BacktickRuns = { byLength: null };
  let buffer = "";
  const flush = () => {
    if (buffer.length === 0) return;
    append(list, { type: "text", text: buffer, prev: null, next: null, order: 0 });
    buffer = "";
  };
  const pushSpan = (span: InlineSpan) => {
    flush();
    append(list, { type: "span", span, prev: null, next: null, order: 0 });
  };
  let index = 0;
  while (index < source.length) {
    SPECIAL.lastIndex = index;
    const match = SPECIAL.exec(source);
    if (match === null) {
      buffer += source.slice(index);
      break;
    }
    if (match.index > index) buffer += source.slice(index, match.index);
    index = match.index;
    const char = source[index] ?? "";
    if (char === "\\") {
      const next = source[index + 1];
      if (next !== undefined && (next === "\n" || ESCAPABLE.test(next))) {
        buffer += next;
        index += 2;
      } else {
        buffer += char;
        index += 1;
      }
      continue;
    }
    if (char === "`") {
      const run = runLength(source, index, "`");
      const close = codeClose(source, index + run, run, runs);
      if (close === -1) {
        buffer += source.slice(index, index + run);
        index += run;
        continue;
      }
      pushSpan(codeSpan(source.slice(index + run, close), options.files));
      index = close + run;
      continue;
    }
    if (char === "!" && source[index + 1] === "[" && options.links) {
      const image = linkAt(source, index + 1, runs, true);
      if (image !== null) {
        pushSpan(makeLink(source.slice(index + 2, image.labelEnd), image.destination, depth));
        index = image.end;
        continue;
      }
    }
    if (char === "[" && options.links) {
      const link = linkAt(source, index, runs);
      if (link !== null) {
        pushSpan(makeLink(source.slice(index + 1, link.labelEnd), link.destination, depth));
        index = link.end;
        continue;
      }
    }
    if (char === "<" && options.links) {
      AUTOLINK.lastIndex = index;
      const autolink = AUTOLINK.exec(source);
      if (autolink !== null) {
        const href = autolink[1] ?? "";
        pushSpan({ kind: "link", text: href, href });
        index += autolink[0].length;
        continue;
      }
    }
    if (char === "h" || char === "H") {
      // "xhttps://" is a word that happens to contain the letters, not an address.
      if (options.links && !isWordChar(source[index - 1])) {
        BARE_ADDRESS.lastIndex = index;
        const bare = BARE_ADDRESS.exec(source);
        const address = bare === null ? "" : trimAddress(bare[0]);
        if (/^https?:\/\/[^/?#]/iu.test(address)) {
          pushSpan({ kind: "link", text: address, href: address });
          index += address.length;
          continue;
        }
      }
      buffer += char;
      index += 1;
      continue;
    }
    if (char === "*" || char === "_" || char === "~") {
      const run = runLength(source, index, char);
      // Only `~~` strikes; a single `~` reads as "about".
      if (char === "~" && run !== 2) {
        buffer += source.slice(index, index + run);
        index += run;
        continue;
      }
      const before = source[index - 1];
      const after = source[index + run];
      const leftFlanking =
        !isSpace(after) && (!isPunctuation(after) || isSpace(before) || isPunctuation(before));
      const rightFlanking =
        !isSpace(before) && (!isPunctuation(before) || isSpace(after) || isPunctuation(after));
      // An underscore inside a word never opens or closes: `snake_case` stays literal.
      const canOpen =
        char === "_" ? leftFlanking && (!rightFlanking || isPunctuation(before)) : leftFlanking;
      const canClose =
        char === "_" ? rightFlanking && (!leftFlanking || isPunctuation(after)) : rightFlanking;
      flush();
      append(list, {
        type: "delim",
        char,
        count: run,
        orig: run,
        canOpen,
        canClose,
        start: index,
        end: index + run,
        prev: null,
        next: null,
        order: 0,
      });
      index += run;
      continue;
    }
    buffer += char;
    index += 1;
  }
  flush();
  return list;
}

function delimitersMatch(opener: DelimNode, closer: DelimNode): boolean {
  if (opener.char !== closer.char || !opener.canOpen) return false;
  if (closer.char === "~") return true;
  // CommonMark's rule of three, for runs that can both open and close.
  return !(
    (opener.canClose || closer.canOpen) &&
    (opener.orig + closer.orig) % 3 === 0 &&
    !(opener.orig % 3 === 0 && closer.orig % 3 === 0)
  );
}

/** CommonMark's "process emphasis": pairs delimiter runs into emphasis nodes, in place. */
function processEmphasis(list: NodeList, source: string): void {
  // Per kind of closer, the `order` at or below which no opener is left. An order, not a node:
  // that node may since have been wrapped into an emphasis and left the list.
  const bottoms = new Map<string, number>();
  let closer = list.head;
  while (closer !== null) {
    if (closer.type !== "delim" || !closer.canClose) {
      closer = closer.next;
      continue;
    }
    const key = `${closer.char}${closer.canOpen ? 1 : 0}${closer.orig % 3}`;
    const bottom = bottoms.get(key) ?? -1;
    let opener: DelimNode | null = null;
    for (let node = closer.prev; node !== null && node.order > bottom; node = node.prev) {
      if (node.type === "delim" && delimitersMatch(node, closer)) {
        opener = node;
        break;
      }
    }
    if (opener === null) {
      bottoms.set(key, closer.prev?.order ?? -1);
      if (!closer.canOpen) closer.canClose = false;
      closer = closer.next;
      continue;
    }
    const use = closer.char === "~" ? 2 : closer.count >= 2 && opener.count >= 2 ? 2 : 1;
    const kind: EmphasisKind = closer.char === "~" ? "strike" : use === 2 ? "bold" : "italic";
    const children: Node[] = [];
    for (let node = opener.next; node !== null && node !== closer; node = node.next) {
      children.push(node);
    }
    const emph: Node = {
      type: "emph",
      kind,
      children,
      raw: source.slice(opener.end, closer.start),
      prev: opener,
      next: closer,
      // Its place in the list, between opener and closer, like its first child's.
      order: children[0]?.order ?? opener.order,
    };
    opener.next = emph;
    closer.prev = emph;
    opener.count -= use;
    opener.end -= use;
    closer.count -= use;
    closer.start += use;
    if (opener.count === 0) unlink(list, opener);
    if (closer.count === 0) {
      const next: Node | null = closer.next;
      unlink(list, closer);
      closer = next;
    }
  }
}

function* listNodes(list: NodeList): Generator<Node> {
  for (let node = list.head; node !== null; node = node.next) yield node;
}

function toSpans(nodes: Iterable<Node>, depth: number): InlineSpan[] {
  const spans: InlineSpan[] = [];
  let text = "";
  const flush = () => {
    if (text.length > 0) spans.push({ kind: "text", text });
    text = "";
  };
  for (const node of nodes) {
    if (node.type === "text") text += node.text;
    else if (node.type === "delim") text += node.char.repeat(node.count);
    else if (node.type === "span") {
      flush();
      spans.push(node.span);
    } else {
      flush();
      spans.push(emphasisSpan(node.kind, node.children, node.raw, depth));
    }
  }
  flush();
  return spans;
}

function emphasisSpan(
  kind: EmphasisKind,
  nodes: ReadonlyArray<Node>,
  raw: string,
  depth: number,
): InlineSpan {
  if (depth + 1 >= MAX_INLINE_DEPTH) return { kind, text: flatText(nodes) };
  const children = toSpans(nodes, depth + 1);
  if (isPlainText(children))
    return { kind, text: children[0]?.kind === "text" ? children[0].text : "" };
  return { kind, text: raw, spans: children };
}

/** The text of emphasis nested too deep to draw, walked without recursion (any depth). */
function flatText(nodes: ReadonlyArray<Node>): string {
  let text = "";
  const stack = [...nodes].reverse();
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.type === "text") text += node.text;
    else if (node.type === "delim") text += node.char.repeat(node.count);
    else if (node.type === "span") text += plainText([node.span]);
    else for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]!);
  }
  return text;
}

function inline(source: string, depth: number, options: InlineOptions): InlineSpan[] {
  if (!HAS_INLINE_SYNTAX.test(source) && !(options.links && source.includes("://"))) {
    return [{ kind: "text", text: source }];
  }
  const list = scan(source, depth, options);
  processEmphasis(list, source);
  const spans = toSpans(listNodes(list), depth);
  return spans.length === 0 ? [{ kind: "text", text: source }] : spans;
}

const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+([^\n]*))?$/u;
const SETEXT_UNDERLINE = /^ {0,3}(={3,}|-{3,})[ \t]*$/u;
const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/u;
const FENCE_OPEN = /^( *)(`{3,}|~{3,})([^\n]*)$/u;
const BULLET = /^( *)[-*+]\s+([^\n]*)$/u;
const NUMBER = /^( *)(\d+)[.)]\s+([^\n]*)$/u;
const QUOTE = /^ {0,3}> ?([^\n]*)$/u;
const TASK = /^\[([ xX])\](?:\s+|$)/u;
const TABLE_DELIMITER = /^:?-+:?$/u;
const MAX_LIST_DEPTH = 3;
/** Quotes nested deeper than this keep their inner text as one paragraph. */
const MAX_QUOTE_DEPTH = 4;

interface Fence {
  readonly indent: number;
  readonly char: string;
  readonly length: number;
  readonly language: string;
}

function fenceOpen(line: string): Fence | null {
  const match = FENCE_OPEN.exec(line);
  if (match === null) return null;
  const marker = match[2] ?? "";
  const info = match[3] ?? "";
  // An inline ```code``` on one line is a code span, not a fence.
  if (marker.startsWith("`") && info.includes("`")) return null;
  return {
    indent: (match[1] ?? "").length,
    char: marker[0] ?? "`",
    length: marker.length,
    language: info.trim().split(/\s+/u)[0] ?? "",
  };
}

function fenceCloses(line: string, fence: Fence): boolean {
  const trimmed = line.trim();
  return trimmed.length >= fence.length && runLength(trimmed, 0, fence.char) === trimmed.length;
}

function stripIndent(line: string, indent: number): string {
  let at = 0;
  while (at < indent && line[at] === " ") at += 1;
  return line.slice(at);
}

/** `text` without trailing spaces and tabs; a loop, since `/[ \t]+$/` is quadratic on inner runs. */
function trimEndBlanks(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === " " || text[end - 1] === "\t")) end -= 1;
  return text.slice(0, end);
}

/** A heading's optional closing `#`s (`## a ##`), only after a blank or on their own. */
function withoutClosingHashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end -= 1;
  if (end === text.length) return text;
  if (end === 0) return "";
  const before = text[end - 1];
  return before === " " || before === "\t" ? trimEndBlanks(text.slice(0, end)) : text;
}

function atxHeading(line: string): { readonly level: HeadingLevel; readonly text: string } | null {
  const match = ATX_HEADING.exec(line);
  if (match === null) return null;
  const text = withoutClosingHashes(trimEndBlanks(match[2] ?? "")).trim();
  // A bare "#" stays text: it is usually a heading still streaming in.
  if (text.length === 0) return null;
  return { level: (match[1] ?? "#").length as HeadingLevel, text };
}

/** Whether a line starts a block that ends a paragraph, list item or lazy quote line. */
function startsBlock(line: string): boolean {
  return (
    fenceOpen(line) !== null ||
    atxHeading(line) !== null ||
    RULE.test(line) ||
    QUOTE.test(line) ||
    BULLET.test(line) ||
    NUMBER.test(line)
  );
}

function listDepth(spaces: string): number {
  return Math.min(MAX_LIST_DEPTH, Math.floor(spaces.length / 2));
}

/** Whether a line has a pipe that separates table cells rather than escaped text. */
function hasTablePipe(line: string): boolean {
  let slashes = 0;
  for (const char of line) {
    if (char === "\\") {
      slashes += 1;
      continue;
    }
    if (char === "|" && slashes % 2 === 0) return true;
    slashes = 0;
  }
  return false;
}

/** Splits a table row on unescaped pipes and drops the optional outer pipes. */
function tableRow(line: string): ReadonlyArray<string> | null {
  const trimmed = line.trim();
  if (!hasTablePipe(trimmed)) return null;
  const cells: string[] = [];
  let cell = "";
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index] ?? "";
    if (char === "\\" && trimmed[index + 1] === "|") {
      cell += "|";
      index += 1;
      continue;
    }
    if (char === "|") {
      cells.push(cell);
      cell = "";
      continue;
    }
    cell += char;
  }
  cells.push(cell);
  if (trimmed.startsWith("|") && cells.length > 1) cells.shift();
  if (cells.length > 1 && (cells.at(-1) ?? "").trim().length === 0) cells.pop();
  return cells.map((value) => value.trim());
}

function tableAligns(line: string): ReadonlyArray<TableAlign> | null {
  const cells = tableRow(line);
  if (cells === null) return null;
  const aligns: TableAlign[] = [];
  for (const cell of cells) {
    if (!TABLE_DELIMITER.test(cell)) return null;
    aligns.push(
      cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : "left",
    );
  }
  return aligns;
}

function tableCell(text: string): MarkdownCell {
  return { text, spans: inline(text, 0, FULL) };
}

function tableAt(
  lines: ReadonlyArray<string>,
  start: number,
): { readonly table: MarkdownTable; readonly last: number } | null {
  const headerLine = lines[start] ?? "";
  const delimiterLine = lines[start + 1];
  if (delimiterLine === undefined || !hasTablePipe(headerLine)) return null;
  const header = tableRow(headerLine);
  const aligns = tableAligns(delimiterLine);
  if (header === null || aligns === null || header.length !== aligns.length) return null;
  const rows: MarkdownCell[][] = [];
  let last = start + 1;
  for (let index = start + 2; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim().length === 0 || !hasTablePipe(line)) break;
    const cells = tableRow(line) ?? [];
    rows.push(aligns.map((_, column) => tableCell(cells[column] ?? "")));
    last = index;
  }
  return { table: { header: header.map(tableCell), aligns, rows }, last };
}

/**
 * A block is a file list when every non-blank span is a file. Those render as
 * chips, as the web does, instead of a run of underlined labels.
 */
function fileFields(spans: ReadonlyArray<InlineSpan>): {
  readonly files?: ReadonlyArray<FileLink>;
} {
  const files: FileLink[] = [];
  for (const span of spans) {
    if (span.kind === "text") {
      if (span.text.trim().length > 0) return {};
      continue;
    }
    if (span.kind !== "file") return {};
    files.push({ path: span.path, label: span.label, name: span.name });
  }
  return files.length > 0 ? { files } : {};
}

function paragraphBlock(text: string): MarkdownBlock | null {
  if (text.length === 0) return null;
  const spans = inline(text, 0, FULL);
  return { kind: "paragraph", spans, text, ...fileFields(spans) };
}

function headingBlock(level: HeadingLevel, text: string): MarkdownBlock {
  const spans = inline(text, 0, FULL);
  return { kind: "heading", level, spans, text, ...fileFields(spans) };
}

function listBlock(
  kind: "bullet" | "number",
  marker: string,
  indent: string,
  source: string,
): MarkdownBlock {
  const task = TASK.exec(source);
  const text = task === null ? source : source.slice(task[0].length);
  const spans = inline(text, 0, FULL);
  return {
    kind,
    spans,
    text,
    marker,
    depth: listDepth(indent),
    ...(task === null ? {} : { task: task[1] === " " ? ("open" as const) : ("done" as const) }),
    ...fileFields(spans),
  };
}

function quoteBlock(lines: ReadonlyArray<string>, quoteDepth: number): MarkdownBlock {
  const text = lines.join("\n");
  if (quoteDepth + 1 >= MAX_QUOTE_DEPTH) {
    const paragraph = paragraphBlock(text.trim());
    return { kind: "quote", blocks: paragraph === null ? [] : [paragraph], text };
  }
  return { kind: "quote", blocks: parseLines(lines, quoteDepth + 1).blocks, text };
}

/** A quote line that continues lazily (without `>`) only after quoted paragraph text. */
function continuesQuote(previous: string | undefined, line: string): boolean {
  if (previous === undefined || previous.trim().length === 0 || line.trim().length === 0)
    return false;
  if (fenceOpen(previous) !== null || atxHeading(previous) !== null || RULE.test(previous)) {
    return false;
  }
  return !startsBlock(line);
}

function parseLines(
  lines: ReadonlyArray<string>,
  quoteDepth: number,
): {
  readonly blocks: MarkdownBlock[];
  readonly safeLine: number;
  readonly safeBlockCount: number;
} {
  const blocks: MarkdownBlock[] = [];
  let paragraph: string[] = [];
  let safeLine = 0;
  let safeBlockCount = 0;

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    const block = paragraphBlock(paragraph.join("\n").trim());
    paragraph = [];
    if (block !== null) blocks.push(block);
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const fence = fenceOpen(line);
    if (fence !== null) {
      flushParagraph();
      const body: string[] = [];
      let at = index + 1;
      let closed = false;
      for (; at < lines.length; at += 1) {
        const bodyLine = lines[at] ?? "";
        if (fenceCloses(bodyLine, fence)) {
          closed = true;
          break;
        }
        body.push(stripIndent(bodyLine, fence.indent));
      }
      blocks.push({
        kind: "code",
        text: body.join("\n"),
        ...(fence.language.length > 0 ? { language: fence.language } : {}),
      });
      index = closed ? at + 1 : at;
      continue;
    }
    if (line.trim().length === 0) {
      flushParagraph();
      // A terminated blank line outside any fence closes every block, so the
      // text before it is final when a streaming reply grows.
      if (index < lines.length - 1) {
        safeLine = index + 1;
        safeBlockCount = blocks.length;
      }
      index += 1;
      continue;
    }
    if (paragraph.length > 0) {
      const underline = SETEXT_UNDERLINE.exec(line);
      if (underline !== null) {
        const text = paragraph.join("\n").trim();
        paragraph = [];
        blocks.push(headingBlock((underline[1] ?? "").startsWith("=") ? 1 : 2, text));
        index += 1;
        continue;
      }
    }
    const heading = atxHeading(line);
    if (heading !== null) {
      flushParagraph();
      blocks.push(headingBlock(heading.level, heading.text));
      index += 1;
      continue;
    }
    if (RULE.test(line)) {
      flushParagraph();
      blocks.push({ kind: "rule" });
      index += 1;
      continue;
    }
    if (QUOTE.test(line)) {
      flushParagraph();
      const inner: string[] = [];
      let at = index;
      while (at < lines.length) {
        const quoteLine = lines[at] ?? "";
        const quoted = QUOTE.exec(quoteLine);
        if (quoted !== null) inner.push(quoted[1] ?? "");
        else if (continuesQuote(inner.at(-1), quoteLine)) inner.push(quoteLine);
        else break;
        at += 1;
      }
      blocks.push(quoteBlock(inner, quoteDepth));
      index = at;
      continue;
    }
    const bullet = BULLET.exec(line);
    const number = bullet === null ? NUMBER.exec(line) : null;
    if (bullet !== null || number !== null) {
      flushParagraph();
      const textLines = [bullet !== null ? (bullet[2] ?? "") : (number?.[3] ?? "")];
      let at = index + 1;
      while (at < lines.length) {
        const next = lines[at] ?? "";
        if (next.trim().length === 0 || startsBlock(next) || tableAt(lines, at) !== null) break;
        textLines.push(next.trim());
        at += 1;
      }
      const text = textLines.join("\n");
      blocks.push(
        bullet !== null
          ? listBlock("bullet", "•", bullet[1] ?? "", text)
          : listBlock("number", number?.[2] ?? "1", number?.[1] ?? "", text),
      );
      index = at;
      continue;
    }
    const table = tableAt(lines, index);
    if (table !== null) {
      flushParagraph();
      blocks.push({ kind: "table", table: table.table });
      index = table.last + 1;
      continue;
    }
    paragraph.push(line);
    index += 1;
  }
  flushParagraph();
  return { blocks, safeLine, safeBlockCount };
}

/** Parses markdown whose line breaks are already `\n`. */
export function parseMarkdown(normalized: string): ParsedMarkdown {
  const lines = normalized.split("\n");
  const parsed = parseLines(lines, 0);
  let safeOffset = 0;
  for (let index = 0; index < parsed.safeLine; index += 1) {
    safeOffset += (lines[index] ?? "").length + 1;
  }
  return { blocks: parsed.blocks, safeOffset, safeBlockCount: parsed.safeBlockCount };
}
