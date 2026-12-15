// Hostile messages: the phone parses every reply while it streams and the server parses each one
// for its file read grant, so no input may throw or take quadratic time. The sizes are large
// enough that a quadratic path would run far past the test timeout.
import { describe, expect, it } from "vite-plus/test";

import { messageFileLinkPaths } from "./messageFileLinks.ts";
import { parseMarkdown, plainText, type InlineSpan, type MarkdownBlock } from "./markdown.ts";

const SIZE = 60_000;

function onlyParagraph(blocks: ReadonlyArray<MarkdownBlock>): ReadonlyArray<InlineSpan> {
  const block = blocks[0];
  if (blocks.length !== 1 || block?.kind !== "paragraph") throw new Error("not one paragraph");
  return block.spans;
}

describe("parseMarkdown on hostile input", () => {
  it("draws emphasis nested thousands deep as text instead of overflowing the stack", () => {
    const deep = `${"*".repeat(10_000)}a${"*".repeat(10_000)}`;
    const spans = onlyParagraph(parseMarkdown(deep).blocks);
    expect(plainText(spans)).toBe("a");
    const mixed = `${"*a _b ".repeat(5_000)}${"c* ".repeat(5_000)}`;
    expect(() => parseMarkdown(mixed)).not.toThrow();
    expect(messageFileLinkPaths(`\`docs/a.md\` ${deep}`)).toEqual(new Set(["docs/a.md"]));
  });

  it("keeps alternating emphasis markers linear", () => {
    const text = "*_".repeat(SIZE * 2);
    expect(() => parseMarkdown(text)).not.toThrow();
    expect(messageFileLinkPaths(`${text} \`docs/a.md\``)).toEqual(new Set(["docs/a.md"]));
  });

  it("keeps a run of unclosed link destinations linear", () => {
    const text = "[a](".repeat(SIZE / 4);
    expect(plainText(onlyParagraph(parseMarkdown(text).blocks))).toBe(text);
    expect(messageFileLinkPaths(text).size).toBe(0);
  });

  it("finds code span closers inside link labels without rescanning the message", () => {
    const text = `${"[".repeat(990)}\`x${"``x".repeat(SIZE * 10)}\``;
    expect(() => parseMarkdown(text)).not.toThrow();
    expect(messageFileLinkPaths(text).size).toBe(0);
  });

  it("keeps a run of unclosed link titles linear", () => {
    const text = '[a](b "'.repeat(SIZE / 7);
    expect(() => parseMarkdown(text)).not.toThrow();
  });

  it("keeps an address followed by a long run of closing brackets linear", () => {
    const spans = onlyParagraph(parseMarkdown(`http://a${")".repeat(SIZE)}`).blocks);
    expect(spans[0]).toEqual({ kind: "link", text: "http://a", href: "http://a" });
    const balanced = onlyParagraph(parseMarkdown("see http://a/(b)).").blocks);
    expect(balanced[1]).toEqual({ kind: "link", text: "http://a/(b)", href: "http://a/(b)" });
  });

  it("keeps long blank runs inside headings and list items linear", () => {
    const heading = parseMarkdown(`# a${" ".repeat(SIZE)}x`).blocks[0];
    expect(heading).toMatchObject({ kind: "heading", level: 1 });
    const trailing = parseMarkdown(`## done${" \t".repeat(SIZE / 2)}`).blocks[0];
    expect(trailing).toMatchObject({ kind: "heading", text: "done" });
    const item = parseMarkdown(`- ${" ".repeat(SIZE)}x\ry`).blocks[0];
    expect(item).toMatchObject({ kind: "bullet" });
  });

  it("still reads a long real link destination", () => {
    const href = `https://example.com/${"a".repeat(3_000)}`;
    const spans = onlyParagraph(parseMarkdown(`[site](${href})`).blocks);
    expect(spans[0]).toMatchObject({ kind: "link", text: "site", href });
  });

  it("parses markdown image embeds without a stray exclamation mark and grants their paths", () => {
    const imgPath = "/home/harout/shots/v02-class.png";
    const videoPath = "/home/harout/shots/demo.mp4";
    const block = parseMarkdown(`![Onboarding Class Picker](${imgPath})`).blocks[0];
    expect(block).toMatchObject({
      kind: "paragraph",
      files: [{ path: imgPath, label: "Onboarding Class Picker", name: "v02-class.png" }],
      spans: [
        { kind: "file", path: imgPath, label: "Onboarding Class Picker", name: "v02-class.png" },
      ],
    });
    const emptyAlt = parseMarkdown(`![](${videoPath})`).blocks[0];
    expect(emptyAlt).toMatchObject({
      kind: "paragraph",
      files: [{ path: videoPath, label: "demo.mp4", name: "demo.mp4" }],
    });
    expect(
      messageFileLinkPaths(
        `![Shot](${imgPath})\n\n![](${videoPath})\n\n![File](file:///tmp/pic.jpg)`,
      ),
    ).toEqual(new Set([imgPath, videoPath, "/tmp/pic.jpg"]));

    // Ordinary exclamation marks and unclosed image openers stay literal and linear.
    expect(plainText(onlyParagraph(parseMarkdown("Done! Check x != y.").blocks))).toBe(
      "Done! Check x != y.",
    );
    const hostile = "![a](".repeat(SIZE / 5);
    expect(plainText(onlyParagraph(parseMarkdown(hostile).blocks))).toBe(hostile);
  });
});
