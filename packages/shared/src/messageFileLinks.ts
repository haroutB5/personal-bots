/**
 * The file links a chat message draws, for the server's per-message read
 * grant. It walks the same parse the phone renders (`markdown.ts`), so a path
 * the phone shows as a file is a path the server accepts, and nothing else is.
 */

import { parseMarkdown, type InlineSpan, type MarkdownBlock } from "./markdown.ts";

export { linkTarget, pathLike, type FileLinkTarget } from "./fileLinkTarget.ts";

function collectSpans(spans: ReadonlyArray<InlineSpan>, paths: Set<string>): void {
  for (const span of spans) {
    if (span.kind === "file") paths.add(span.path);
    else if (span.kind !== "text" && span.kind !== "code" && span.spans !== undefined) {
      collectSpans(span.spans, paths);
    }
  }
}

function collectBlocks(blocks: ReadonlyArray<MarkdownBlock>, paths: Set<string>): void {
  for (const block of blocks) {
    switch (block.kind) {
      case "code":
      case "rule":
        break;
      case "quote":
        collectBlocks(block.blocks, paths);
        break;
      case "table":
        for (const cell of [...block.table.header, ...block.table.rows.flat()]) {
          collectSpans(cell.spans, paths);
        }
        break;
      default:
        collectSpans(block.spans, paths);
    }
  }
}

/**
 * Every file path an assistant message shows as a link or a path-like code
 * span. The server grants a read only for a member of this set, matched
 * against a path the client asks for.
 */
export function messageFileLinkPaths(text: string): ReadonlySet<string> {
  const paths = new Set<string>();
  try {
    collectBlocks(parseMarkdown(text.replaceAll("\r\n", "\n")).blocks, paths);
  } catch {
    // A message the parser cannot read grants nothing rather than failing the check.
  }
  return paths;
}
