import { describe, expect, it } from "vite-plus/test";
import { messageFileLinkPaths } from "@t3tools/shared/messageFileLinks";

import {
  linkTarget,
  markdownBlocks,
  markdownNeedsWidth,
  sameBlock,
  type InlineSpan,
  type MarkdownBlock,
} from "./markdown";

/** The spans of a one-paragraph source, for exact span assertions. */
function paragraphSpans(source: string) {
  const block = markdownBlocks(source)[0];
  if (block?.kind !== "paragraph") throw new Error(`not a paragraph: ${source}`);
  return block.spans;
}

describe("markdownBlocks", () => {
  it("keeps paragraphs, headings and lists", () => {
    const blocks = markdownBlocks("# Title\n\nHello **world**\n\n- one\n- two");
    expect(blocks.map((block) => block.kind)).toEqual(["heading", "paragraph", "bullet", "bullet"]);
    expect(blocks[1]).toMatchObject({
      kind: "paragraph",
      spans: [
        { kind: "text", text: "Hello " },
        { kind: "bold", text: "world" },
      ],
    });
  });

  it("keeps fenced code as one block", () => {
    const blocks = markdownBlocks("before\n\n```ts\nconst a = 1;\n```");
    expect(blocks.map((block) => block.kind)).toEqual(["paragraph", "code"]);
    expect(blocks[1]).toMatchObject({ kind: "code", text: "const a = 1;", language: "ts" });
  });

  it("keeps a paragraph together across line breaks", () => {
    const blocks = markdownBlocks("first line\nsecond line");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ kind: "paragraph", text: "first line\nsecond line" });
  });

  it("makes a web address written out in plain text a link", () => {
    expect(
      markdownBlocks("Mockups are at https://example.com/mockups and http://example.org")[0],
    ).toMatchObject({
      kind: "paragraph",
      spans: [
        { kind: "text", text: "Mockups are at " },
        { kind: "link", text: "https://example.com/mockups", href: "https://example.com/mockups" },
        { kind: "text", text: " and " },
        { kind: "link", text: "http://example.org", href: "http://example.org" },
      ],
    });
  });

  it("leaves the punctuation after a written-out address out of the link", () => {
    expect(
      markdownBlocks(
        "See https://example.com/a. Or (https://example.com/b), then https://example.com/c_(d)!",
      )[0],
    ).toMatchObject({
      spans: [
        { kind: "text", text: "See " },
        { kind: "link", href: "https://example.com/a" },
        { kind: "text", text: ". Or (" },
        { kind: "link", href: "https://example.com/b" },
        { kind: "text", text: "), then " },
        { kind: "link", href: "https://example.com/c_(d)" },
        { kind: "text", text: "!" },
      ],
    });
  });

  it("keeps an address with underscores and a query whole", () => {
    expect(markdownBlocks("https://example.com/foo_bar_baz?a=1&b=2#top")[0]).toMatchObject({
      spans: [
        {
          kind: "link",
          text: "https://example.com/foo_bar_baz?a=1&b=2#top",
          href: "https://example.com/foo_bar_baz?a=1&b=2#top",
        },
      ],
    });
  });

  it("links a written-out address inside bold text and a list item", () => {
    expect(JSON.stringify(markdownBlocks("**Link: https://example.com/x**"))).toContain(
      '"href":"https://example.com/x"',
    );
    expect(JSON.stringify(markdownBlocks("- open https://example.com/y now"))).toContain(
      '"href":"https://example.com/y"',
    );
  });

  it("links only http and https, never another scheme or a bare word", () => {
    const text =
      "ftp://example.com/f mailto:a@b.c javascript:alert(1) file:///etc/x www.example.com xhttps://example.com https://";
    const serialised = JSON.stringify(markdownBlocks(text));
    expect(serialised).not.toContain('"kind":"link"');
  });

  it("does not link an address inside inline code or change a markdown link", () => {
    const spans = markdownBlocks(
      "Run `curl https://example.com/api` or [docs](https://example.com/docs)",
    )[0];
    const links = JSON.stringify(spans).match(/"kind":"link"/gu) ?? [];
    expect(links).toHaveLength(1);
    expect(spans).toMatchObject({
      spans: [{}, {}, {}, { kind: "link", text: "docs", href: "https://example.com/docs" }],
    });
  });

  it("turns external markdown links into link spans, keeping the label and target", () => {
    const blocks = markdownBlocks(
      "Read [the plan](https://example.com/plan) and [the docs](http://example.com).",
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      kind: "paragraph",
      spans: [
        { kind: "text", text: "Read " },
        { kind: "link", text: "the plan", href: "https://example.com/plan" },
        { kind: "text", text: " and " },
        { kind: "link", text: "the docs", href: "http://example.com" },
        { kind: "text", text: "." },
      ],
    });
  });

  it("nests indented bullets by their indent", () => {
    const blocks = markdownBlocks("- one\n  - nested\n    - deep\n- two");
    expect(
      blocks.map((block) => (block.kind === "bullet" ? [block.kind, block.text, block.depth] : [])),
    ).toEqual([
      ["bullet", "one", 0],
      ["bullet", "nested", 1],
      ["bullet", "deep", 2],
      ["bullet", "two", 0],
    ]);
  });

  it("keeps a fenced code block literal, including link-like text", () => {
    const blocks = markdownBlocks("```\n[a](b)\n- not a bullet\n```");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ kind: "code", text: "[a](b)\n- not a bullet" });
  });
});

describe("markdown features the chat renders", () => {
  it("keeps headings at every level", () => {
    const blocks = markdownBlocks("# one\n## two\n### three\n#### four\n##### five\n###### six");
    expect(blocks.map((block) => block.kind)).toEqual([
      "heading",
      "heading",
      "heading",
      "heading",
      "heading",
      "heading",
    ]);
    expect(blocks.map((block) => (block.kind === "heading" ? block.text : ""))).toEqual([
      "one",
      "two",
      "three",
      "four",
      "five",
      "six",
    ]);
  });

  it("keeps a numbered list", () => {
    const blocks = markdownBlocks("1. one\n2. two");
    expect(
      blocks.map((block) =>
        block.kind === "number" ? [block.kind, block.marker, block.text, block.depth] : [],
      ),
    ).toEqual([
      ["number", "1", "one", 0],
      ["number", "2", "two", 0],
    ]);
  });

  it("nests an indented numbered item", () => {
    const blocks = markdownBlocks("1. one\n   1. nested");
    expect(
      blocks.map((block) => (block.kind === "number" ? [block.text, block.depth] : [])),
    ).toEqual([
      ["one", 0],
      ["nested", 1],
    ]);
  });

  it("renders code inside bold as a code span and a path as a file", () => {
    const blocks = markdownBlocks(
      "**The release branch is `integ/next-release` at `c293f92d41`.**",
    );
    expect(blocks[0]).toMatchObject({
      kind: "paragraph",
      spans: [
        {
          kind: "bold",
          text: "The release branch is `integ/next-release` at `c293f92d41`.",
          spans: [
            { kind: "text", text: "The release branch is " },
            {
              kind: "file",
              path: "integ/next-release",
              label: "integ/next-release",
              name: "next-release",
            },
            { kind: "text", text: " at " },
            { kind: "code", text: "c293f92d41" },
            { kind: "text", text: "." },
          ],
        },
      ],
    });
  });

  it("renders a link inside bold as a link", () => {
    const blocks = markdownBlocks("**See [the plan](https://example.com/plan) now**");
    expect(blocks[0]).toMatchObject({
      kind: "paragraph",
      spans: [
        {
          kind: "bold",
          text: "See [the plan](https://example.com/plan) now",
          spans: [
            { kind: "text", text: "See " },
            { kind: "link", text: "the plan", href: "https://example.com/plan" },
            { kind: "text", text: " now" },
          ],
        },
      ],
    });
  });

  it("renders italics inside bold as italic", () => {
    const blocks = markdownBlocks("**really *very* good**");
    expect(blocks[0]).toMatchObject({
      kind: "paragraph",
      spans: [
        {
          kind: "bold",
          text: "really *very* good",
          spans: [
            { kind: "text", text: "really " },
            { kind: "italic", text: "very" },
            { kind: "text", text: " good" },
          ],
        },
      ],
    });
  });

  it("renders code inside italics as a code span", () => {
    const blocks = markdownBlocks("*run `vp test` now*");
    expect(blocks[0]).toMatchObject({
      kind: "paragraph",
      spans: [
        {
          kind: "italic",
          text: "run `vp test` now",
          spans: [
            { kind: "text", text: "run " },
            { kind: "code", text: "vp test" },
            { kind: "text", text: " now" },
          ],
        },
      ],
    });
  });

  it("keeps a snake_case identifier literal in plain text", () => {
    expect(paragraphSpans("The result status was waiting_for_idle and nothing moved.")).toEqual([
      { kind: "text", text: "The result status was waiting_for_idle and nothing moved." },
    ]);
  });

  it("keeps snake_case identifiers literal inside bold", () => {
    expect(paragraphSpans("**ready_for_review and merge_blocked_state**")).toEqual([
      { kind: "bold", text: "ready_for_review and merge_blocked_state" },
    ]);
  });

  it("keeps a real bot reply's bold identifier list literal", () => {
    // From a live assistant message (read-only fixture): the bold run must not
    // split at the underscores.
    expect(paragraphSpans("**FCM_PROJECT_ID, FCM_CLIENT_EMAIL, FCM_PRIVATE_KEY**")).toEqual([
      { kind: "bold", text: "FCM_PROJECT_ID, FCM_CLIENT_EMAIL, FCM_PRIVATE_KEY" },
    ]);
  });

  it("keeps snake_case identifiers literal inside a table cell", () => {
    const block = markdownBlocks("| key |\n| --- |\n| **daily_net_commands 725** |")[0];
    expect(block?.kind === "table" ? block.table.rows[0]?.[0]?.spans : []).toEqual([
      { kind: "bold", text: "daily_net_commands 725" },
    ]);
  });

  it("keeps snake_case literal in a code span", () => {
    expect(paragraphSpans("The version is `client_app_version 1.66.113` today.")).toEqual([
      { kind: "text", text: "The version is " },
      { kind: "code", text: "client_app_version 1.66.113" },
      { kind: "text", text: " today." },
    ]);
  });

  it("keeps a link target with an intraword underscore intact", () => {
    expect(paragraphSpans("See [the file](https://example.com/foo_bar) now.")).toEqual([
      { kind: "text", text: "See " },
      { kind: "link", text: "the file", href: "https://example.com/foo_bar" },
      { kind: "text", text: " now." },
    ]);
  });

  it("still renders real underscore italics", () => {
    expect(paragraphSpans("_italic_")).toEqual([{ kind: "italic", text: "italic" }]);
    expect(paragraphSpans("__strong__")).toEqual([{ kind: "bold", text: "strong" }]);
    expect(paragraphSpans("this is _very_ good")).toEqual([
      { kind: "text", text: "this is " },
      { kind: "italic", text: "very" },
      { kind: "text", text: " good" },
    ]);
  });

  it("keeps intraword underscores literal inside a real italic run", () => {
    expect(paragraphSpans("_ready_for_review_")).toEqual([
      { kind: "italic", text: "ready_for_review" },
    ]);
  });

  it("still renders real star italics and keeps spaced stars literal", () => {
    expect(paragraphSpans("*italic*")).toEqual([{ kind: "italic", text: "italic" }]);
    expect(paragraphSpans("**2 * 3 * 4**")).toEqual([{ kind: "bold", text: "2 * 3 * 4" }]);
  });

  it("leaves a plain bold run and a plain code span unchanged", () => {
    const blocks = markdownBlocks("**bold** and `code`");
    expect(blocks[0]).toMatchObject({
      kind: "paragraph",
      spans: [
        { kind: "bold", text: "bold" },
        { kind: "text", text: " and " },
        { kind: "code", text: "code" },
      ],
    });
  });

  it("keeps a blockquote with inline formatting", () => {
    const blocks = markdownBlocks("> **quoted** text");
    expect(blocks[0]).toMatchObject({
      kind: "quote",
      blocks: [
        {
          kind: "paragraph",
          spans: [
            { kind: "bold", text: "quoted" },
            { kind: "text", text: " text" },
          ],
        },
      ],
    });
  });
});

describe("GitHub-flavoured markdown", () => {
  it("nests bold in italic and italic in bold, with stars and underscores", () => {
    expect(paragraphSpans("*a **b** c*")).toEqual([
      {
        kind: "italic",
        text: "a **b** c",
        spans: [
          { kind: "text", text: "a " },
          { kind: "bold", text: "b" },
          { kind: "text", text: " c" },
        ],
      },
    ]);
    expect(paragraphSpans("_a __b__ c_")).toMatchObject([
      { kind: "italic", spans: [{}, { kind: "bold", text: "b" }, {}] },
    ]);
    expect(paragraphSpans("__a _b_ c__")).toMatchObject([
      { kind: "bold", spans: [{}, { kind: "italic", text: "b" }, {}] },
    ]);
  });

  it("reads triple stars and underscores as bold italic", () => {
    expect(paragraphSpans("***x***")).toEqual([
      { kind: "italic", text: "**x**", spans: [{ kind: "bold", text: "x" }] },
    ]);
    expect(paragraphSpans("___x___")).toEqual([
      { kind: "italic", text: "__x__", spans: [{ kind: "bold", text: "x" }] },
    ]);
    expect(paragraphSpans("***bold** italic*")).toMatchObject([
      {
        kind: "italic",
        spans: [
          { kind: "bold", text: "bold" },
          { kind: "text", text: " italic" },
        ],
      },
    ]);
  });

  it("strikes through double tildes and leaves a single tilde alone", () => {
    expect(paragraphSpans("~~gone~~ and ~5 min")).toEqual([
      { kind: "strike", text: "gone" },
      { kind: "text", text: " and ~5 min" },
    ]);
    expect(paragraphSpans("~~**old** plan~~")).toMatchObject([
      {
        kind: "strike",
        spans: [
          { kind: "bold", text: "old" },
          { kind: "text", text: " plan" },
        ],
      },
    ]);
    expect(paragraphSpans("a ~~ b ~~ c")).toEqual([{ kind: "text", text: "a ~~ b ~~ c" }]);
  });

  it("draws horizontal rules from dashes, stars and underscores", () => {
    expect(
      markdownBlocks("a\n\n---\n\n***\n\n___\n\n- - -\n\nb").map((block) => block.kind),
    ).toEqual(["paragraph", "rule", "rule", "rule", "rule", "paragraph"]);
  });

  it("reads task list items, open and done", () => {
    const blocks = markdownBlocks(
      "- [ ] write\n- [x] test\n- [X] ship\n1. [ ] numbered\n- [link](https://e.com)",
    );
    expect(
      blocks.map((block) =>
        block.kind === "bullet" || block.kind === "number" ? [block.task, block.text] : [],
      ),
    ).toEqual([
      ["open", "write"],
      ["done", "test"],
      ["done", "ship"],
      ["open", "numbered"],
      [undefined, "[link](https://e.com)"],
    ]);
  });

  it("keeps each heading level and its source form", () => {
    const blocks = markdownBlocks(
      "# h1\n## h2\n### h3\n#### h4\n##### h5\n###### h6\n####### seven\n## closed ##\n#tag",
    );
    expect(
      blocks.map((block) =>
        block.kind === "heading" ? `h${block.level}:${block.text}` : block.kind,
      ),
    ).toEqual([
      "h1:h1",
      "h2:h2",
      "h3:h3",
      "h4:h4",
      "h5:h5",
      "h6:h6",
      "paragraph",
      "h2:closed",
      "paragraph",
    ]);
    expect(blocks[6]).toMatchObject({ text: "####### seven" });
    expect(blocks[8]).toMatchObject({ text: "#tag" });
    expect(
      markdownBlocks("Title\n===\n\nSub\n---").map((block) =>
        block.kind === "heading" ? block.level : 0,
      ),
    ).toEqual([1, 2]);
  });

  it("keeps formatting in a link label and parentheses in its address", () => {
    expect(paragraphSpans("[**the** plan](https://example.com/a_(b))")).toEqual([
      {
        kind: "link",
        text: "the plan",
        href: "https://example.com/a_(b)",
        spans: [
          { kind: "bold", text: "the" },
          { kind: "text", text: " plan" },
        ],
      },
    ]);
    expect(paragraphSpans('[a [b] c](https://e.com/x "Title")')).toEqual([
      { kind: "link", text: "a [b] c", href: "https://e.com/x" },
    ]);
    expect(paragraphSpans("[spaced](<docs/my file.md>)")).toMatchObject([
      { kind: "file", path: "docs/my file.md", label: "spaced" },
    ]);
    expect(paragraphSpans("<https://example.com/x>")).toEqual([
      { kind: "link", text: "https://example.com/x", href: "https://example.com/x" },
    ]);
  });

  it("reads double-backtick code that holds a backtick", () => {
    expect(paragraphSpans("run ``a ` b`` now")).toEqual([
      { kind: "text", text: "run " },
      { kind: "code", text: "a ` b" },
      { kind: "text", text: " now" },
    ]);
    expect(paragraphSpans("`` `tick` ``")).toEqual([{ kind: "code", text: "`tick`" }]);
    expect(paragraphSpans("```one line```")).toEqual([{ kind: "code", text: "one line" }]);
    expect(paragraphSpans("an `unclosed span")).toEqual([
      { kind: "text", text: "an `unclosed span" },
    ]);
  });

  it("reads tilde fences, longer fences and language tags with symbols", () => {
    expect(markdownBlocks("~~~python\nprint(1)\n~~~")).toEqual([
      { kind: "code", text: "print(1)", language: "python" },
    ]);
    expect(markdownBlocks("````md\n```ts\nx\n```\n````")).toEqual([
      { kind: "code", text: "```ts\nx\n```", language: "md" },
    ]);
    expect(markdownBlocks("```c++\nint a;\n```")).toEqual([
      { kind: "code", text: "int a;", language: "c++" },
    ]);
    expect(markdownBlocks('```ts title="a.ts"\nx\n```')).toEqual([
      { kind: "code", text: "x", language: "ts" },
    ]);
    expect(
      markdownBlocks("1. Run:\n   ```bash\n   npm i\n     nested\n   ```\n2. Next"),
    ).toMatchObject([
      { kind: "number", text: "Run:" },
      { kind: "code", text: "npm i\n  nested", language: "bash" },
      { kind: "number", text: "Next" },
    ]);
  });

  it("keeps backslash-escaped markup literal", () => {
    expect(paragraphSpans("\\*not italic\\* \\_nor\\_ \\`code\\` \\[link](x) \\\\ end")).toEqual([
      { kind: "text", text: "*not italic* _nor_ `code` [link](x) \\ end" },
    ]);
    expect(paragraphSpans("C:\\Users\\me")).toEqual([{ kind: "text", text: "C:\\Users\\me" }]);
  });

  it("keeps a multi-line quote together and parses what it holds", () => {
    const blocks = markdownBlocks("> first\n> second\nlazy\n>\n> - item\n> > deeper\n\nafter");
    expect(blocks.map((block) => block.kind)).toEqual(["quote", "paragraph"]);
    expect(blocks[0]).toMatchObject({
      kind: "quote",
      blocks: [
        { kind: "paragraph", text: "first\nsecond\nlazy" },
        { kind: "bullet", text: "item" },
        { kind: "quote", blocks: [{ kind: "paragraph", text: "deeper" }] },
      ],
    });
  });

  it("continues a list item over its wrapped lines", () => {
    const blocks = markdownBlocks(
      "- first line\n  continues **here**\nlazy too\n- second\n\nafter",
    );
    expect(blocks.map((block) => [block.kind, "text" in block ? block.text : ""])).toEqual([
      ["bullet", "first line\ncontinues **here**\nlazy too"],
      ["bullet", "second"],
      ["paragraph", "after"],
    ]);
  });

  it("keeps snake_case, spaced stars and stray markers literal", () => {
    expect(paragraphSpans("call get_user_by_id and __init__ but not file_name_")).toEqual([
      { kind: "text", text: "call get_user_by_id and " },
      { kind: "bold", text: "init" },
      { kind: "text", text: " but not file_name_" },
    ]);
    expect(paragraphSpans("2 * 3 * 4 = 24 and a*b*c")).toEqual([
      { kind: "text", text: "2 * 3 * 4 = 24 and a" },
      { kind: "italic", text: "b" },
      { kind: "text", text: "c" },
    ]);
    expect(paragraphSpans("**unclosed and *also")).toEqual([
      { kind: "text", text: "**unclosed and *also" },
    ]);
  });

  it("parses a streamed reply the same as the finished one at every length", () => {
    const doc = [
      "# Plan",
      "> quoted **line**\n> more",
      "- [ ] task one\n  wrapped\n- [x] task two",
      "~~~py\nx = 1\n\ny = 2\n~~~",
      "---",
      "Para with ***both*** and ~~strike~~ and [**l**](https://e.com/a_(b)).",
      "Setext\n===",
    ].join("\n\n");
    for (let len = 1; len <= doc.length; len += 3) {
      const slice = doc.slice(0, len);
      expect(markdownBlocks(slice)).toEqual(markdownBlocks(`fresh-${len}\n\n${slice}`).slice(1));
    }
  });

  it("reads a long message full of stray markers as one paragraph", () => {
    const noisy = "[_*<~".repeat(4000);
    const blocks = markdownBlocks(noisy);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ kind: "paragraph", text: noisy });
  });
});

describe("markdown tables", () => {
  it("parses a GFM table with a header, alignment and body rows", () => {
    const blocks = markdownBlocks(
      "| Piece | Status |\n| :--- | ---: |\n| api | green |\n| ui | red |",
    );
    expect(blocks).toEqual([
      {
        kind: "table",
        table: {
          header: [
            { text: "Piece", spans: [{ kind: "text", text: "Piece" }] },
            { text: "Status", spans: [{ kind: "text", text: "Status" }] },
          ],
          aligns: ["left", "right"],
          rows: [
            [
              { text: "api", spans: [{ kind: "text", text: "api" }] },
              { text: "green", spans: [{ kind: "text", text: "green" }] },
            ],
            [
              { text: "ui", spans: [{ kind: "text", text: "ui" }] },
              { text: "red", spans: [{ kind: "text", text: "red" }] },
            ],
          ],
        },
      },
    ]);
  });

  it("parses a table without outer pipes and a centered column", () => {
    const blocks = markdownBlocks("name | value\n:---: | ---\na | 1");
    expect(blocks[0]).toMatchObject({
      kind: "table",
      table: {
        aligns: ["center", "left"],
        header: [{ text: "name" }, { text: "value" }],
        rows: [[{ text: "a" }, { text: "1" }]],
      },
    });
  });

  it("keeps bold text inside a table cell", () => {
    const blocks = markdownBlocks("| A |\n| --- |\n| **bold** |");
    expect(blocks[0]).toMatchObject({
      kind: "table",
      table: { rows: [[{ text: "**bold**", spans: [{ kind: "bold", text: "bold" }] }]] },
    });
  });

  it("keeps inline code inside a table cell", () => {
    const blocks = markdownBlocks("| Run |\n| --- |\n| `vp test` |");
    expect(blocks[0]).toMatchObject({
      kind: "table",
      table: { rows: [[{ text: "`vp test`", spans: [{ kind: "code", text: "vp test" }] }]] },
    });
  });

  it("keeps links inside a table cell", () => {
    const blocks = markdownBlocks("| Docs |\n| --- |\n| [plan](https://example.com/plan) |");
    expect(blocks[0]).toMatchObject({
      kind: "table",
      table: {
        rows: [
          [
            {
              text: "[plan](https://example.com/plan)",
              spans: [{ kind: "link", text: "plan", href: "https://example.com/plan" }],
            },
          ],
        ],
      },
    });
  });

  it("unescapes a pipe inside a cell", () => {
    const blocks = markdownBlocks("| Value |\n| --- |\n| a \\| b |");
    expect(blocks[0]).toMatchObject({
      kind: "table",
      table: { rows: [[{ text: "a | b", spans: [{ kind: "text", text: "a | b" }] }]] },
    });
  });

  it("pads a body row with fewer cells", () => {
    const blocks = markdownBlocks("| A | B |\n| --- | --- |\n| 1 |");
    expect(blocks[0]).toMatchObject({
      kind: "table",
      table: { rows: [[{ text: "1" }, { text: "" }]] },
    });
  });

  it("ends the table at a line without a pipe", () => {
    const blocks = markdownBlocks("| A |\n| --- |\n| 1 |\nafter");
    expect(blocks.map((block) => block.kind)).toEqual(["table", "paragraph"]);
    expect(blocks[1]).toMatchObject({ kind: "paragraph", text: "after" });
  });

  it("falls back to plain text when the delimiter row is malformed", () => {
    const blocks = markdownBlocks("| A | B |\n| --- |\n| 1 | 2 |");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      kind: "paragraph",
      text: "| A | B |\n| --- |\n| 1 | 2 |",
    });
  });
});

describe("markdownNeedsWidth", () => {
  it("asks for a definite width for lists and code blocks", () => {
    expect(markdownNeedsWidth("- one")).toBe(true);
    expect(markdownNeedsWidth("  - nested")).toBe(true);
    expect(markdownNeedsWidth("1. one")).toBe(true);
    expect(markdownNeedsWidth("```\nconst a = 1;\n```")).toBe(true);
  });

  it("asks for a definite width for a table", () => {
    expect(markdownNeedsWidth("| A | B |\n| --- | --- |\n| 1 | 2 |")).toBe(true);
  });

  it("asks for a definite width for a paragraph of file links", () => {
    expect(markdownNeedsWidth("[a](docs/a.md)\n[b](docs/b.json)")).toBe(true);
  });

  it("asks for a definite width for an inline file chip", () => {
    expect(markdownNeedsWidth("See `/home/harout/run/result.json` now.")).toBe(true);
  });

  it("leaves a paragraph able to hug its text", () => {
    expect(markdownNeedsWidth("plain **bold** and `code` text")).toBe(false);
  });
});

describe("file links", () => {
  it("marks a paragraph made only of file links, using each basename", () => {
    const blocks = markdownBlocks(
      "[home-relative](.personal-bots/qa/run/RESULT.md)\n[ssh](~/.ssh/id_rsa)",
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      kind: "paragraph",
      files: [
        {
          path: ".personal-bots/qa/run/RESULT.md",
          label: "home-relative",
          name: "RESULT.md",
        },
        { path: "~/.ssh/id_rsa", label: "ssh", name: "id_rsa" },
      ],
    });
  });

  it("marks a bullet list of file links", () => {
    const blocks = markdownBlocks(
      "- [home-relative](.personal-bots/qa/run/RESULT.md)\n- [png](docs/shot.png)",
    );
    expect(
      blocks.map((block) => ("files" in block ? block.files?.map((file) => file.path) : [])),
    ).toEqual([[".personal-bots/qa/run/RESULT.md"], ["docs/shot.png"]]);
  });

  it("turns an absolute path in inline code into a file span with its basename", () => {
    const blocks = markdownBlocks("`/home/harout/.personal-bots/run/restart-1.67.0-result.json`");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      kind: "paragraph",
      spans: [
        {
          kind: "file",
          path: "/home/harout/.personal-bots/run/restart-1.67.0-result.json",
          label: "/home/harout/.personal-bots/run/restart-1.67.0-result.json",
          name: "restart-1.67.0-result.json",
        },
      ],
    });
  });

  it("puts a chip inside a sentence and inside a bullet", () => {
    const blocks = markdownBlocks(
      "Evidence: `/home/harout/run/result.json` is ready.\n\n- See [the report](/home/harout/qa/REPORT.md) now.",
    );
    expect(blocks.map((block) => block.kind)).toEqual(["paragraph", "bullet"]);
    expect(blocks[0]).toMatchObject({
      kind: "paragraph",
      spans: [
        { kind: "text", text: "Evidence: " },
        {
          kind: "file",
          path: "/home/harout/run/result.json",
          label: "/home/harout/run/result.json",
          name: "result.json",
        },
        { kind: "text", text: " is ready." },
      ],
    });
    expect(blocks[1]).toMatchObject({
      kind: "bullet",
      spans: [
        { kind: "text", text: "See " },
        {
          kind: "file",
          path: "/home/harout/qa/REPORT.md",
          label: "the report",
          name: "REPORT.md",
        },
        { kind: "text", text: " now." },
      ],
    });
  });

  it("leaves text that is not a path in inline code", () => {
    const blocks = markdownBlocks("Run `vp test` and `/`.");
    expect(blocks[0]).toMatchObject({
      kind: "paragraph",
      spans: [
        { kind: "text", text: "Run " },
        { kind: "code", text: "vp test" },
        { kind: "text", text: " and " },
        { kind: "code", text: "/" },
        { kind: "text", text: "." },
      ],
    });
  });
});

/** Every path the phone draws as a tappable file, in block order. */
function renderedFilePaths(source: string): ReadonlySet<string> {
  const paths = new Set<string>();
  const visitSpans = (spans: ReadonlyArray<InlineSpan>) => {
    for (const span of spans) {
      if (span.kind === "file") paths.add(span.path);
      else if (span.kind !== "text" && span.kind !== "code") visitSpans(span.spans ?? []);
    }
  };
  const visitBlocks = (blocks: ReadonlyArray<MarkdownBlock>) => {
    for (const block of blocks) {
      if (block.kind === "table") {
        for (const cell of [...block.table.header, ...block.table.rows.flat()])
          visitSpans(cell.spans);
        continue;
      }
      if (block.kind === "quote") {
        visitBlocks(block.blocks);
        continue;
      }
      if (block.kind === "code" || block.kind === "rule") continue;
      visitSpans(block.spans);
      for (const file of block.files ?? []) paths.add(file.path);
    }
  };
  visitBlocks(markdownBlocks(source));
  return paths;
}

describe("messageFileLinkPaths", () => {
  const fixtures = [
    "The report is [here](/home/harout/qa/REPORT.md) now.",
    "[plan](docs/plan.md) and [notes](~/notes/a.md)",
    "[log](file:///home/harout/logs/a.log)",
    "[shot](file:///C:/work/shot.png)",
    "[win](C:\\work\\a.ts) and `C:/work/b.md`",
    "See `/home/harout/run/result.json` and ` ~/notes/b.md `.",
    "**Evidence: `/home/harout/run/result.json`**",
    "*See [the plan](docs/plan.md) now*",
    "| File |\n| --- |\n| [plan](docs/plan.md) |",
    "- [a](docs/a.md)\n- [b](docs/b.png)",
    "[a.md](docs/a.md), [b.png](docs/b.png)",
    "some_var [x](qa/a_b.md) other_var",
    "some_var and `qa/a_b.md` other_var",
    "```\n[hidden](docs/a.md)\n```\n[shown](docs/b.md)",
    "```ts\n[hidden](docs/a.md)\n```",
    "before\n```\n[hidden](docs/a.md)",
    "[bad](file:///tmp/100%.md) and [good](docs/ok.md)",
    "Plain /home/harout/x.md and [web](https://example.com/a/b) and [call](tel:5551234).",
    "Run `vp test` and `/`.",
    "> quoted [a](docs/a.md)\n> > nested `qa/b.md`\nlazy [c](docs/c.md)",
    "~~gone [a](docs/a.md)~~ and ***both `qa/b.md`***",
    "- [ ] todo [a](docs/a.md)\n- [x] done `qa/b.md`\n  continued [c](docs/c.md)",
    "## [a](docs/a.md)\nSetext [b](docs/b.md)\n---",
    "[**bold** label](docs/a.md) and [`code` label](https://example.com)",
    '[paren](docs/a_(1).md) [angle](<docs/my file.md>) [title](docs/t.md "T")',
    "\\[not](docs/a.md) \\\\[yes](docs/b.md) \\`not/code.md\\`",
    "~~~\n[hidden](docs/a.md)\n~~~\n````md\n```\n[hidden](docs/b.md)\n```\n````\n[shown](docs/c.md)",
    "   ```c++\n   [hidden](docs/a.md)\n   ```",
    "``code with ` tick and qa/x.md`` and ``qa/y.md``",
    "snake_case_[a](docs/a_b.md)_tail and 2 * [b](docs/b.md) * 4",
    "<https://example.com/a> and https://example.com/b_(c) [d](docs/d.md)",
    "| [a](docs/a.md) | ~~`qa/b.md`~~ |\n| --- | --- |\n| > not quote [c](docs/c.md) | x |",
    "* * *\n___\n[after rule](docs/a.md)",
    "**unclosed [a](docs/a.md)\n\n*also `qa/b.md`",
  ];

  it("returns exactly the paths the chat renderer draws as files", () => {
    for (const source of fixtures) {
      expect([...messageFileLinkPaths(source)].sort(), source).toEqual(
        [...renderedFilePaths(source)].sort(),
      );
    }
  });

  it("keeps the renderer's shape for file URLs, code spans, Windows and tilde paths", () => {
    expect([...messageFileLinkPaths("[log](file:///home/harout/logs/a.log)")]).toEqual([
      "/home/harout/logs/a.log",
    ]);
    expect([...messageFileLinkPaths("[win](C:\\work\\a.ts)")]).toEqual(["C:\\work\\a.ts"]);
    expect([...messageFileLinkPaths("See `/home/harout/run/result.json`.")]).toEqual([
      "/home/harout/run/result.json",
    ]);
    expect([...messageFileLinkPaths("[notes](~/notes/a.md)")]).toEqual(["~/notes/a.md"]);
  });
});

describe("linkTarget", () => {
  it("sends only http and https links outside the app", () => {
    expect(linkTarget("https://example.com/a")).toEqual({
      kind: "external",
      url: "https://example.com/a",
    });
    expect(linkTarget("http://example.com/a")).toEqual({
      kind: "external",
      url: "http://example.com/a",
    });
    expect(linkTarget("mailto:a@b.c")).toEqual({ kind: "blocked" });
    expect(linkTarget("tel:5551234")).toEqual({ kind: "blocked" });
    expect(linkTarget("sms:5551234")).toEqual({ kind: "blocked" });
    expect(linkTarget("javascript:alert(1)")).toEqual({ kind: "blocked" });
    expect(linkTarget("intent://scan/#Intent;scheme=zxing;end")).toEqual({ kind: "blocked" });
  });

  it("opens workspace and absolute file paths in the file sheet", () => {
    expect(linkTarget("docs/a.md")).toEqual({ kind: "file", path: "docs/a.md" });
    expect(linkTarget("C:/work/a.ts")).toEqual({ kind: "file", path: "C:/work/a.ts" });
    expect(linkTarget("~/notes/a.md")).toEqual({ kind: "file", path: "~/notes/a.md" });
    expect(linkTarget("~/.ssh/id_rsa")).toEqual({ kind: "file", path: "~/.ssh/id_rsa" });
  });
});

describe("sameBlock", () => {
  const first = (source: string) => markdownBlocks(source)[0]!;

  it("matches a block parsed again from the same text", () => {
    const source = "Some **bold** and `code` with [a link](https://example.com)";
    expect(sameBlock(first(source), first(source))).toBe(true);
  });

  it("matches the settled paragraphs of a reply that grew", () => {
    const before = markdownBlocks("One.\n\nTwo.\n\nThr");
    const after = markdownBlocks("One.\n\nTwo.\n\nThree is longer");
    expect(sameBlock(before[0]!, after[0]!)).toBe(true);
    expect(sameBlock(before[1]!, after[1]!)).toBe(true);
    expect(sameBlock(before[2]!, after[2]!)).toBe(false);
  });

  it("tells a list marker, a depth and a kind apart", () => {
    expect(sameBlock(first("- same"), first("* same"))).toBe(true);
    expect(sameBlock(first("- same"), first("  - same"))).toBe(false);
    expect(sameBlock(first("- same"), first("1. same"))).toBe(false);
    expect(sameBlock(first("same"), first("# same"))).toBe(false);
  });

  it("sees a table row appended under the same header", () => {
    const head = "| a | b |\n| - | - |\n| 1 | 2 |";
    expect(sameBlock(first(head), first(head))).toBe(true);
    expect(sameBlock(first(head), first(`${head}\n| 3 | 4 |`))).toBe(false);
  });

  it("sees a code block that gained a line", () => {
    expect(sameBlock(first("```ts\nlet a\n```"), first("```ts\nlet a\nlet b\n```"))).toBe(false);
    expect(sameBlock(first("```ts\nlet a\n```"), first("```js\nlet a\n```"))).toBe(false);
  });

  it("reuses settled block references during streaming and matches full parse on tricky boundaries", () => {
    const doc = [
      "# Title",
      "Paragraph with **bold** and https://example.com/a",
      "```ts\nconst a = 1;\n\nconst b = 2;\n```",
      "| Col |\n| --- |\n| one |\n| two |",
      "Tail line one\n   \nTail line two",
    ].join("\n\n");

    let prev = markdownBlocks("");
    for (let len = 1; len <= doc.length; len += 7) {
      const slice = doc.slice(0, len);
      const streamed = markdownBlocks(slice);
      // Compare against a fresh parse by perturbing cache with a non-matching prefix first.
      const fresh = markdownBlocks(`fresh-bypass-${len}\n\n${slice}`).slice(1);
      expect(streamed).toEqual(fresh);
      prev = streamed;
    }
    const finalA = markdownBlocks(`${doc} more`);
    expect(finalA[0]).toBe(prev[0]);
    expect(finalA[1]).toBe(prev[1]);
    expect(finalA[2]).toBe(prev[2]);

    // Unterminated blank line at end of chunk must NOT be treated as a settled boundary.
    const partial = markdownBlocks("Alpha\n ");
    expect(partial).toHaveLength(1);
    const continued = markdownBlocks("Alpha\n beta");
    expect(continued).toHaveLength(1);
    expect(continued[0]).toMatchObject({ kind: "paragraph", text: "Alpha\n beta" });
  });
});
