// Real MessageList through React's reconciler, stand-in react-native, stubbed leaves. It proves
// the wiring the messageRows tests cannot: memo(ChatRow), shared, the handler ref, renderItem.
// Counts are message row renders (one ownerVisibleText call each) and card leaf renders.
import {
  resetDisplayTimeZone,
  setDisplayTimeZone,
} from "@hbots/personal-client/time/displayTimeZone";
import { createElement, act } from "react";
import { create, type ReactTestRenderer, type ReactTestInstance } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const counts = vi.hoisted(() => ({
  messageRows: 0,
  cards: 0,
  textDraws: new Map<string, number>(),
}));

vi.mock("@hbots/personal-client/feed/composerText", async (original) => {
  const real = await original<Record<string, unknown>>();
  return {
    ...real,
    ownerVisibleText: (text: string) => {
      counts.messageRows += 1;
      return (real.ownerVisibleText as (text: string) => string)(text);
    },
  };
});
vi.mock("./cards/registry", async () => {
  const { createElement: h } = await import("react");
  const kinds = await import("./cards/cardKinds");
  function CardStub(props: Record<string, unknown>) {
    counts.cards += 1;
    return h("Card", props);
  }
  return {
    ...kinds,
    renderChatCard: (item: unknown, context: unknown) => h(CardStub, { item, context }),
  };
});
vi.mock("./AttachmentImage", async () => {
  const { createElement: h } = await import("react");
  return {
    AttachmentImage: (props: Record<string, unknown>) => h("AttachmentImage", props),
    PendingAttachmentImage: (props: Record<string, unknown>) => h("PendingAttachmentImage", props),
  };
});
vi.mock("./MessageImageCard", async () => {
  const { createElement: h } = await import("react");
  return {
    MessageImageCard: (props: Record<string, unknown>) => h("MessageImageCard", props),
  };
});
vi.mock("./VideoCard", async () => {
  const { createElement: h } = await import("react");
  return {
    VideoPosterCard: (props: Record<string, unknown>) => h("VideoPosterCard", props),
    VideoAttachmentCard: (props: Record<string, unknown>) => h("VideoAttachmentCard", props),
  };
});
vi.mock("./PageFrame", async () => {
  const { createElement: h } = await import("react");
  return { PageFrame: (props: Record<string, unknown>) => h("PageFrame", props) };
});
vi.mock("./ChoiceButtons", async () => {
  const { createElement: h } = await import("react");
  return { ChoiceButtons: (props: Record<string, unknown>) => h("ChoiceButtons", props) };
});
vi.mock("./LiveWorkRow", async () => {
  const { createElement: h } = await import("react");
  return { LiveWorkRow: (props: Record<string, unknown>) => h("LiveWorkRow", props) };
});
vi.mock("../shell/BotAvatar", async () => {
  const { createElement: h } = await import("react");
  return { BotAvatar: (props: Record<string, unknown>) => h("BotAvatar", props) };
});
vi.mock("../ui/icons", () => {
  const icon = () => null;
  return {
    IconArrowDown: icon,
    IconFile: icon,
    IconFileCode: icon,
    IconFileText: icon,
    IconFileTypePdf: icon,
    IconPhoto: icon,
    IconPaperclip: icon,
    IconVideo: icon,
  };
});
vi.mock("react-native", async () => {
  const stub = await import("./testSupport/reactNativeStub");
  const { createElement: h } = await import("react");
  return {
    ...stub,
    Text: (props: { children?: unknown }) => {
      if (typeof props.children === "string") {
        counts.textDraws.set(props.children, (counts.textDraws.get(props.children) ?? 0) + 1);
      }
      return h("Text", props);
    },
  };
});
vi.mock("../display/useHighRefresh", () => ({ useHighRefresh: () => ({}) }));
vi.mock("./useStreamCommitPerf", () => ({ useStreamCommitPerf: () => undefined }));

const { MessageList } = (await import("./MessageList")) as unknown as {
  MessageList: (props: Record<string, unknown>) => React.ReactNode;
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Item = Record<string, unknown>;

function message(id: string, role: "user" | "assistant", text: string, extra = {}): Item {
  return {
    kind: "message",
    id,
    message: { id, role, text, streaming: false, createdAt: "2026-11-16T10:00:00.000Z", ...extra },
  };
}
function chat(turns: number, overrides: Record<string, string> = {}): Item[] {
  const items: Item[] = [];
  for (let turn = 0; turn < turns; turn += 1) {
    items.push(message(`u${turn}`, "user", `question ${turn}`));
    items.push(message(`a${turn}`, "assistant", overrides[`a${turn}`] ?? `answer ${turn}`));
  }
  return items;
}

const NATIVE = { environmentId: "env", httpBaseUrl: "http://x" };
const CHAT = { name: "chat-a" };
const IDLE = { phase: "idle" };

/** Fresh closures on every call, as the chat screen passes them. */
function props(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    native: NATIVE,
    chat: CHAT,
    items: [],
    pending: [],
    queued: [],
    botName: "Bot",
    currentUserId: "You",
    work: IDLE,
    busy: false,
    latestMessageStatus: null,
    onReply: () => undefined,
    onMessageMenu: () => undefined,
    onSelectText: () => undefined,
    onOpenFile: () => undefined,
    onOpenLink: () => undefined,
    onCancelQueued: () => undefined,
    onRetryQueued: () => undefined,
    onLoadEarlier: null,
    history: { hasMoreHistory: false, loading: false, error: null },
    ...over,
  };
}

let renderer: ReactTestRenderer | null = null;
function mount(p: Record<string, unknown>): ReactTestRenderer {
  act(() => {
    renderer = create(createElement(MessageList, p));
  });
  return renderer!;
}
function update(p: Record<string, unknown>): void {
  act(() => {
    renderer!.update(createElement(MessageList, p));
  });
}
function strings(): string[] {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (node === null || node === undefined) return;
    if (typeof node === "string") out.push(node);
    else if (Array.isArray(node)) node.forEach(walk);
    else walk((node as { children?: unknown }).children);
  };
  walk(renderer!.toJSON());
  return out;
}
function hosts(type: string, where: (node: ReactTestInstance) => boolean = () => true) {
  return renderer!.root.findAll((node) => node.type === type && where(node));
}
function reset() {
  counts.messageRows = 0;
  counts.cards = 0;
  counts.textDraws.clear();
}

beforeEach(reset);
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
  vi.useRealTimers();
  resetDisplayTimeZone();
});

describe("MessageList through the reconciler", () => {
  it("R01 a rebuilt identical list with new handler closures renders no message row", () => {
    mount(props({ items: chat(40) }));
    expect(counts.messageRows).toBe(80);
    reset();
    update(props({ items: chat(40) }));
    expect(counts.messageRows).toBe(0);
  });

  it("R02 one changed reply renders one row and the new text is on screen", () => {
    mount(props({ items: chat(40) }));
    reset();
    update(props({ items: chat(40, { a39: "answer 39 and more words" }) }));
    expect(strings()).toContain("answer 39 and more words");
    expect(strings()).not.toContain("answer 39");
    expect(counts.messageRows).toBe(1);
  });

  it("R03 the streaming flag alone redraws the row: a held-back choices block shows when it drops", () => {
    const text = "Pick one\n\n```choices\nYes\nNo";
    const items = (streaming: boolean) => [
      message("u0", "user", "q"),
      message("a0", "assistant", text, { streaming }),
    ];
    const onChoose = () => Promise.resolve(true);
    mount(props({ items: items(true), onChoose }));
    expect(strings()).toContain("Pick one");
    expect(strings()).not.toContain("Yes\nNo");
    update(props({ items: items(false), onChoose }));
    expect(strings()).toContain("Yes\nNo");
  });

  it("R03b choices follow busy: a finished block is drawn disabled while busy and open after", () => {
    const text = "Pick one\n\n```choices\nYes\nNo\n```";
    const items = [message("u0", "user", "q"), message("a0", "assistant", text)];
    const onChoose = () => Promise.resolve(true);
    mount(props({ items, busy: true, onChoose }));
    expect(hosts("ChoiceButtons")[0]!.props.state).toEqual({ kind: "open", disabled: true });
    update(props({ items, busy: false, onChoose }));
    expect(hosts("ChoiceButtons")[0]!.props.state).toEqual({ kind: "open", disabled: false });
  });

  it("R04 a handler called after a re-render that redrew no row is the current one", async () => {
    const first = {
      onMessageMenu: vi.fn(),
      onReply: vi.fn(),
      onOpenLink: vi.fn(),
      onOpenFile: vi.fn(),
      onChoose: vi.fn(() => Promise.resolve(true)),
      onCancelQueued: vi.fn(),
      onRetryQueued: vi.fn(),
      onRetryPending: vi.fn(),
    };
    const second = {
      onMessageMenu: vi.fn(),
      onReply: vi.fn(),
      onOpenLink: vi.fn(),
      onOpenFile: vi.fn(),
      onChoose: vi.fn(() => Promise.resolve(true)),
      onCancelQueued: vi.fn(),
      onRetryQueued: vi.fn(),
      onRetryPending: vi.fn(),
    };
    const items = () => [
      message("u0", "user", "hello"),
      message(
        "a0",
        "assistant",
        "see [the site](https://example.com) now\n\n```choices\nYes\nNo\n```",
      ),
    ];
    const queued = () => [
      { entry: { id: "q1", text: "queued text", threadId: "t" }, state: "failed" },
    ];
    const pending = () => [
      {
        id: "p1",
        text: "pending text",
        createdAt: "2026-11-16T10:00:00.000Z",
        attachments: [],
        state: "failed",
      },
    ];
    mount(props({ items: items(), queued: queued(), pending: pending(), ...first }));
    reset();
    update(props({ items: items(), queued: queued(), pending: pending(), ...second }));

    const surface = hosts("View", (node) => node.props.accessibilityActions !== undefined)[0]!;
    act(() => surface.props.onAccessibilityAction({ nativeEvent: { actionName: "longpress" } }));
    const bubble = hosts("Pressable", (node) => node.props.onLongPress !== undefined)[0]!;
    act(() => bubble.props.onLongPress());
    const link = hosts("Text", (node) => node.props.accessibilityRole === "link")[0]!;
    act(() => link.props.onPress());
    const choices = hosts("ChoiceButtons")[0]!;
    await act(async () => {
      await choices.props.onChoose("Yes");
    });
    const buttons = hosts("Pressable", (node) => node.props.accessibilityRole === "button");
    for (const button of buttons) act(() => button.props.onPress());
    const swipes = hosts("Animated.View");
    for (const swipe of swipes) {
      act(() => swipe.props.panConfig.onPanResponderRelease({}, { dx: 100, dy: 0 }));
      act(() => swipe.props.panConfig.onPanResponderRelease({}, { dx: -100, dy: 0 }));
    }
    expect(second.onMessageMenu).toHaveBeenCalledTimes(2);
    expect(second.onMessageMenu.mock.calls.map((call) => call[0].messageId).toSorted()).toEqual([
      "a0",
      "u0",
    ]);
    expect(second.onOpenLink).toHaveBeenCalledWith("https://example.com");
    expect(second.onChoose).toHaveBeenCalledWith("Yes");
    expect(second.onCancelQueued).toHaveBeenCalledWith("q1");
    expect(second.onRetryQueued).toHaveBeenCalledWith("q1");
    expect(second.onRetryPending).toHaveBeenCalledWith("p1");
    expect(second.onReply).toHaveBeenCalledTimes(2);
    for (const fn of Object.values(first)) expect(fn).not.toHaveBeenCalled();
  });

  it("R04b a paragraph with a file link opens only http(s) links, the same check as any other", () => {
    const onOpenLink = vi.fn();
    const text =
      "Open `logs/a.txt` or [call support](tel:+19005550100), [the app](hbots://x), [docs](//example.com/d) and [site](https://example.com/s)";
    mount(props({ items: [message("a0", "assistant", text)], onOpenLink }));
    const links = hosts("Text", (node) => node.props.accessibilityRole === "link");
    for (const link of links) act(() => link.props.onPress());
    expect(onOpenLink.mock.calls.map((call) => call[0])).toEqual([
      "https://example.com/d",
      "https://example.com/s",
    ]);
    expect(strings().join(" ")).toContain("support");
  });

  it("R05 after a chat switch the handlers and the shared values belong to the new chat", () => {
    const menuA = vi.fn();
    const menuB = vi.fn();
    mount(
      props({
        items: [message("a0", "assistant", "from chat A")],
        botName: "Bot A",
        onMessageMenu: menuA,
      }),
    );
    update(
      props({
        items: [message("b0", "assistant", "from chat B")],
        botName: "Bot B",
        chat: { name: "chat-b" },
        onMessageMenu: menuB,
      }),
    );
    const surface = hosts("View", (node) => node.props.accessibilityActions !== undefined)[0]!;
    act(() => surface.props.onAccessibilityAction({ nativeEvent: { actionName: "longpress" } }));
    expect(menuA).not.toHaveBeenCalled();
    expect(menuB).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "b0", name: "Bot B", text: "from chat B" }),
    );
  });

  it("R06 the same message id under a new bot name redraws with the new name", () => {
    const menu = vi.fn();
    mount(
      props({ items: [message("a0", "assistant", "same")], botName: "Bot A", onMessageMenu: menu }),
    );
    update(
      props({ items: [message("a0", "assistant", "same")], botName: "Bot B", onMessageMenu: menu }),
    );
    const surface = hosts("View", (node) => node.props.accessibilityActions !== undefined)[0]!;
    act(() => surface.props.onAccessibilityAction({ nativeEvent: { actionName: "longpress" } }));
    expect(menu).toHaveBeenCalledWith(expect.objectContaining({ name: "Bot B" }));
  });

  it("R07 a new card context reaches the card and renders no message row", () => {
    const card = () => ({ kind: "question", id: "q1", card: { requestId: "q1" } });
    const ctxA = { nowMs: 1 };
    const ctxB = { nowMs: 2 };
    mount(props({ items: [...chat(5), card()], cardContext: ctxA }));
    reset();
    update(props({ items: [...chat(5), card()], cardContext: ctxA }));
    const sameContext = { rows: counts.messageRows, cards: counts.cards };
    reset();
    update(props({ items: [...chat(5), card()], cardContext: ctxB }));
    expect(hosts("Card")[0]!.props.context).toBe(ctxB);
    expect(sameContext).toEqual({ rows: 0, cards: 0 });
    expect(counts.messageRows).toBe(0);
    expect(counts.cards).toBe(1);
  });

  it("R08 the read line follows its status and its message", () => {
    const status = (messageId: string, value: string) => ({ messageId, status: value });
    mount(props({ items: chat(3), latestMessageStatus: status("u2", "queued") }));
    expect(strings()).toContain("Queued");
    update(props({ items: chat(3), latestMessageStatus: status("u2", "steering") }));
    expect(strings()).toContain("Steering");
    update(props({ items: chat(3), latestMessageStatus: status("u2", "read") }));
    expect(strings()).toContain("Read");
    expect(strings()).not.toContain("Queued");
    update(props({ items: chat(3), latestMessageStatus: null }));
    expect(strings()).not.toContain("Read");
  });

  it("R09 a group speaker's avatar follows the roster", () => {
    const item = () => ({
      kind: "group-message",
      id: "g1",
      showSpeaker: true,
      speaker: { botId: "b1", name: "Ada" },
      message: {
        id: "g1",
        role: "assistant",
        text: "hi",
        streaming: false,
        createdAt: "2026-11-16T10:00:00.000Z",
      },
    });
    const speaker = (avatarColor: string) => () => ({
      name: "Ada",
      avatarShape: "blob",
      avatarColor,
    });
    mount(props({ items: [item()], groupSpeaker: speaker("red") }));
    reset();
    update(props({ items: [item()], groupSpeaker: speaker("red") }));
    const sameSpeaker = counts.messageRows;
    update(props({ items: [item()], groupSpeaker: speaker("blue") }));
    expect(hosts("BotAvatar")[0]!.props.color).toBe("blue");
    expect(sameSpeaker).toBe(0);
  });

  it("R10 the work row, a pending bubble and a queued row follow their data", () => {
    const work = (label: string) => ({
      phase: "working",
      runId: "r1",
      waitingOnBackground: false,
      current: { id: "s1", kind: "tool", status: "running", label },
    });
    const pending = (state: string) => [
      {
        id: "p1",
        text: "pending text",
        createdAt: "2026-11-16T10:00:00.000Z",
        attachments: [],
        state,
      },
    ];
    const queued = (state: string, error?: string) => [
      {
        entry: { id: "q1", text: "queued text", threadId: "t", ...(error ? { error } : {}) },
        state,
      },
    ];
    mount(
      props({
        items: chat(2),
        work: work("step one"),
        pending: pending("sending"),
        queued: queued("waiting"),
      }),
    );
    expect(strings()).toContain("Queued");
    update(
      props({
        items: chat(2),
        work: work("step two"),
        pending: pending("failed"),
        queued: queued("failed", "No route"),
      }),
    );
    expect(hosts("LiveWorkRow")[0]!.props.work.current.label).toBe("step two");
    expect(strings()).toContain("Not sent");
    expect(strings()).toContain("No route");
    expect(strings()).toContain("Retry");
  });

  it("R11 attachments, the quote chip and the sent time follow the message", () => {
    const item = (name: string, excerpt: string) => [
      message("u0", "user", "look", {
        attachments: [{ type: "file", id: "f1", name }],
        context: {
          version: 1,
          records: [
            {
              version: 1,
              contextId: "personal-reply",
              label: "Reply to Bot",
              kind: "personal-reply",
              payload: { messageId: "a9", name: "Bot", excerpt },
            },
          ],
        },
      }),
    ];
    mount(props({ items: item("a.pdf", "old quote") }));
    update(props({ items: item("b.pdf", "new quote") }));
    expect(strings()).toContain("b.pdf");
    expect(strings()).toContain("new quote");
    expect(strings()).not.toContain("old quote");
    reset();
    update(props({ items: item("b.pdf", "new quote") }));
  });

  it("R19 a linked video draws a play card that opens the player for its message", () => {
    const onOpenFile = vi.fn();
    const text =
      "Here: [the clip](qa/closecall-in-near-baseline.mp4), `/home/h/qa/b.webm` and `/home/h/qa/notes.txt`";
    mount(props({ threadId: "thread-1", items: [message("a0", "assistant", text)], onOpenFile }));
    const cards = hosts("VideoPosterCard");
    expect(cards.map((card) => card.props.name)).toEqual([
      "closecall-in-near-baseline.mp4",
      "b.webm",
    ]);
    for (const card of cards) act(() => card.props.onPress());
    expect(onOpenFile.mock.calls.map((call) => call[0])).toEqual([
      { path: "qa/closecall-in-near-baseline.mp4", messageId: "a0" },
      { path: "/home/h/qa/b.webm", messageId: "a0" },
    ]);
    // The text file keeps its chip; nothing autoplays (no player is mounted in the list).
    expect(
      hosts("Pressable", (node) => node.props.accessibilityLabel === "Open notes.txt"),
    ).toHaveLength(1);
  });

  it("R20 a video attachment draws a video card; other files keep the paperclip row", () => {
    const attachments = [
      { type: "file", id: "v1", name: "demo.mov", mimeType: "video/quicktime", sizeBytes: 10 },
      {
        type: "file",
        id: "v2",
        name: "clip.mp4",
        mimeType: "application/octet-stream",
        sizeBytes: 10,
      },
      { type: "file", id: "f1", name: "report.pdf", mimeType: "application/pdf", sizeBytes: 10 },
      { type: "file", id: "f2", name: "old.avi", mimeType: "video/x-msvideo", sizeBytes: 10 },
    ];
    mount(props({ items: [message("a0", "assistant", "files", { attachments })] }));
    expect(hosts("VideoAttachmentCard").map((card) => card.props.attachment.id)).toEqual([
      "v1",
      "v2",
    ]);
    expect(strings()).toContain("report.pdf");
    expect(strings()).toContain("old.avi");
  });

  it("R21 embedded and linked images draw inline cards without stray exclamation marks, and embedded videos draw play cards", () => {
    const onOpenFile = vi.fn();
    const text = [
      "Screenshots",
      "",
      "![Onboarding](/home/h/shots/v02-class.png)",
      "",
      "![Demo](/home/h/shots/demo.mp4)",
      "",
      "See [verdict](/home/h/shots/v07-verdict.jpg) and [README.md](/home/h/README.md)",
    ].join("\n");
    mount(props({ threadId: "thread-1", items: [message("a0", "assistant", text)], onOpenFile }));

    expect(strings()).not.toContain("!");
    const images = hosts("MessageImageCard");
    expect(images.map((node) => ({ path: node.props.path, name: node.props.name }))).toEqual([
      { path: "/home/h/shots/v02-class.png", name: "v02-class.png" },
      { path: "/home/h/shots/v07-verdict.jpg", name: "v07-verdict.jpg" },
    ]);
    const videos = hosts("VideoPosterCard");
    expect(videos.map((node) => node.props.name)).toEqual(["demo.mp4"]);

    for (const image of images) act(() => image.props.onPress());
    for (const video of videos) act(() => video.props.onPress());
    expect(onOpenFile.mock.calls.map((call) => call[0])).toEqual([
      { path: "/home/h/shots/v02-class.png", messageId: "a0" },
      { path: "/home/h/shots/v07-verdict.jpg", messageId: "a0" },
      { path: "/home/h/shots/demo.mp4", messageId: "a0" },
    ]);
    expect(
      hosts("Pressable", (node) => node.props.accessibilityLabel === "Open README.md"),
    ).toHaveLength(1);
  });

  it("R12 choices appear when sending becomes possible", () => {
    const items = () => [message("a0", "assistant", "Pick\n\n```choices\nYes\nNo\n```")];
    mount(props({ items: items() }));
    expect(hosts("ChoiceButtons").length).toBe(0);
    update(props({ items: items(), onChoose: () => Promise.resolve(true) }));
    expect(hosts("ChoiceButtons").length).toBe(1);
    update(props({ items: items() }));
    expect(hosts("ChoiceButtons").length).toBe(0);
  });

  it("R13 the day divider turns from Today to Yesterday at the day change, with the card context held constant", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date("2026-11-16T12:00:00Z"));
    const divider = { kind: "divider", id: "divider:x", at: new Date("2026-11-16T10:00:00Z") };
    mount(props({ items: [divider, ...chat(2)], cardContext: { nowMs: 1 } }));
    const label = () => strings().find((text) => /^(Today|Yesterday)/u.test(text));
    expect(label()).toMatch(/^Today/u);

    reset();
    act(() => vi.advanceTimersByTime(30_000));
    expect(label()).toMatch(/^Today/u);
    expect(counts.messageRows).toBe(0);

    vi.setSystemTime(new Date("2026-11-17T12:00:00Z"));
    act(() => vi.advanceTimersByTime(30_000));
    expect(label()).toMatch(/^Yesterday/u);
    expect(counts.messageRows).toBe(0);
  });

  it("R13b a new phone zone rewords the day divider and the open swipe label, and no message row", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date("2026-12-25T08:20:00Z"));
    setDisplayTimeZone("America/New_York");
    const sent = "2026-12-25T04:30:00.000Z";
    const items = [
      { kind: "divider", id: "divider:x", at: new Date(sent) },
      message("a0", "assistant", "hello", { createdAt: sent }),
    ];
    mount(props({ items }));
    const swipe = hosts("Animated.View")[0]!;
    act(() => swipe.props.panConfig.onPanResponderMove({}, { dx: 30, dy: 0 }));
    expect(strings()).toContain("Yesterday, 23:30");
    expect(strings()).toContain("Yesterday");
    expect(strings()).toContain("23:30");

    reset();
    act(() => setDisplayTimeZone("Europe/Athens"));
    expect(strings()).toContain("Today, 06:30");
    expect(strings()).toContain("06:30");
    expect(strings().filter((text) => /Yesterday|23:30/u.test(text))).toEqual([]);
    expect(counts.messageRows).toBe(0);
  });

  it("R17 growing the last paragraph of a streaming reply draws no earlier paragraph again", () => {
    const first = "First paragraph of the reply.";
    const second = "Second paragraph of the reply.";
    const reply = (tail: string) => [
      message("u0", "user", "q"),
      message("a0", "assistant", `${first}\n\n${second}\n\n${tail}`, { streaming: true }),
    ];
    mount(props({ items: reply("Third") }));
    expect(counts.textDraws.get(first)).toBe(1);
    reset();
    for (const tail of ["Third para", "Third paragraph is", "Third paragraph is growing now"]) {
      update(props({ items: reply(tail) }));
      expect(strings()).toContain(tail);
    }
    expect(counts.textDraws.get(first) ?? 0).toBe(0);
    expect(counts.textDraws.get(second) ?? 0).toBe(0);
    expect(counts.textDraws.get("Third paragraph is growing now")).toBe(1);
  });

  it("R18 streaming chunks keep FlatList extraData and renderItem stable and skip card redraws", async () => {
    const card = { kind: "question", id: "q1", card: { requestId: "q1" } };
    const ctx = { nowMs: 1_000 };
    const history = chat(10);
    const makeItems = (tail: string) => [
      ...history,
      card,
      message("a-stream", "assistant", tail, { streaming: true }),
    ];
    const r = mount(
      props({
        items: makeItems("Hello"),
        cardContext: ctx,
        latestMessageStatus: { messageId: "u9", status: "read" },
      }),
    );
    const flatList = r.root.findByType((await import("./testSupport/reactNativeStub")).FlatList);
    const initialExtraData = flatList.props.extraData;
    const initialRenderItem = flatList.props.renderItem;
    reset();

    for (const tail of ["Hello world", "Hello world, streaming", "Hello world, streaming fast"]) {
      update(
        props({
          items: makeItems(tail),
          cardContext: ctx,
          latestMessageStatus: { messageId: "u9", status: "read" },
        }),
      );
      expect(flatList.props.extraData).toBe(initialExtraData);
      expect(flatList.props.renderItem).toBe(initialRenderItem);
    }
    expect(counts.cards).toBe(0);
    expect(counts.messageRows).toBe(3);
  });

  it("R15 a swipe to reply on a reply that grew after its row mounted quotes the grown text", () => {
    const onReply = vi.fn();
    mount(
      props({ items: [message("a0", "assistant", "first chunk", { streaming: true })], onReply }),
    );
    update(
      props({
        items: [message("a0", "assistant", "first chunk and the rest", { streaming: false })],
        onReply,
      }),
    );
    const swipe = hosts("Animated.View")[0]!;
    act(() => swipe.props.panConfig.onPanResponderRelease({}, { dx: 100, dy: 0 }));
    expect(onReply).toHaveBeenCalledTimes(1);
    expect(onReply.mock.calls[0]![0]).toMatchObject({ excerpt: "first chunk and the rest" });
  });

  it("R16 a short swipe does not reply", () => {
    const onReply = vi.fn();
    mount(props({ items: [message("a0", "assistant", "hello")], onReply }));
    const swipe = hosts("Animated.View")[0]!;
    act(() => swipe.props.panConfig.onPanResponderRelease({}, { dx: 40, dy: 0 }));
    expect(onReply).not.toHaveBeenCalled();
  });
});

describe("double tap on a bot message", () => {
  const surface = () => hosts("View", (node) => node.props.accessibilityActions !== undefined)[0]!;
  const down = (at: number) =>
    act(() =>
      surface().props.onTouchStart({ nativeEvent: { pageX: 100, pageY: 200, timestamp: at } }),
    );
  const up = (at: number) =>
    act(() => surface().props.onTouchEnd({ nativeEvent: { timestamp: at } }));
  const tap = (at: number) => {
    down(at);
    up(at + 40);
  };

  it("D1 two quick taps select once with that message and never open the menu", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onSelectText = vi.fn();
    const onMessageMenu = vi.fn();
    mount(
      props({ items: [message("a0", "assistant", "hello world")], onSelectText, onMessageMenu }),
    );
    tap(0);
    tap(140);
    expect(onSelectText).toHaveBeenCalledTimes(1);
    expect(onSelectText.mock.calls[0]![0]).toMatchObject({
      message: { messageId: "a0", text: "hello world", streaming: false },
      point: { x: 100, y: 200 },
    });
    expect(onMessageMenu).not.toHaveBeenCalled();
  });

  it("D2 one tap calls neither", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onSelectText = vi.fn();
    const onMessageMenu = vi.fn();
    mount(
      props({ items: [message("a0", "assistant", "hello world")], onSelectText, onMessageMenu }),
    );
    tap(0);
    act(() => vi.advanceTimersByTime(1000));
    expect(onSelectText).not.toHaveBeenCalled();
    expect(onMessageMenu).not.toHaveBeenCalled();
  });

  it("D3 a 350 ms hold opens the menu once", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onSelectText = vi.fn();
    const onMessageMenu = vi.fn();
    mount(
      props({ items: [message("a0", "assistant", "hello world")], onSelectText, onMessageMenu }),
    );
    down(0);
    act(() => vi.advanceTimersByTime(350));
    up(400);
    expect(onMessageMenu).toHaveBeenCalledTimes(1);
    expect(onSelectText).not.toHaveBeenCalled();
  });

  it("D4 text that grows after the double tap leaves the captured message as it was", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onSelectText = vi.fn();
    const streaming = (text: string) => [message("a0", "assistant", text, { streaming: true })];
    mount(props({ items: streaming("first part"), onSelectText }));
    tap(0);
    tap(140);
    update(props({ items: streaming("first part and a lot more"), onSelectText }));
    const request = onSelectText.mock.calls[0]![0];
    expect(request.message).toMatchObject({ text: "first part", streaming: true });
  });
});

// 1.67.90: older messages load by themselves as the chat scrolls up; the only button is retry.
const { FlatList: StubList } = await import("./testSupport/reactNativeStub");

describe("MessageList older history (1.67.90)", () => {
  const VIEWPORT = 785;
  const CONTENT = 6000;
  const MAX = CONTENT - VIEWPORT;
  let frames: Array<() => void> = [];
  beforeEach(() => {
    frames = [];
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => frames.push(run));
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
  });
  afterEach(() => vi.unstubAllGlobals());
  const list = () => renderer!.root.find((node) => node.type === StubList);
  /** One scroll event, `fromNewest` px away from the newest message (inverted offset). */
  const scrollTo = (fromNewest: number, content = CONTENT) =>
    act(() =>
      (list().props.onScroll as (event: unknown) => void)({
        nativeEvent: {
          contentOffset: { y: fromNewest },
          layoutMeasurement: { height: VIEWPORT },
          contentSize: { height: content },
        },
      }),
    );
  const more = (over: Partial<{ loading: boolean; error: string | null }> = {}) => ({
    hasMoreHistory: true,
    loading: false,
    error: null,
    ...over,
  });

  it("H1 no load-earlier button: an idle edge has no text and no button, a loading edge a spinner", () => {
    const onLoadEarlier = vi.fn();
    mount(props({ threadId: "t1", items: chat(30), onLoadEarlier, history: more() }));
    expect(strings().some((text) => /load earlier/i.test(text))).toBe(false);
    expect(
      hosts("Pressable", (node) => /earlier/i.test(String(node.props.accessibilityLabel))),
    ).toHaveLength(0);
    expect(hosts("ActivityIndicator")).toHaveLength(0);
    update(
      props({ threadId: "t1", items: chat(30), onLoadEarlier, history: more({ loading: true }) }),
    );
    expect(hosts("ActivityIndicator")).toHaveLength(1);
    expect(
      hosts("Pressable", (node) => /earlier/i.test(String(node.props.accessibilityLabel))),
    ).toHaveLength(0);
  });

  it("H2 a failed page shows the retry button, and a tap asks again", () => {
    const onLoadEarlier = vi.fn();
    mount(
      props({ threadId: "t1", items: chat(30), onLoadEarlier, history: more({ error: "boom" }) }),
    );
    const retry = hosts(
      "Pressable",
      (node) => node.props.accessibilityLabel === "Retry loading earlier messages",
    );
    expect(retry).toHaveLength(1);
    expect(strings()).toContain("Couldn't load earlier messages. Tap to retry");
    act(() => (retry[0]!.props.onPress as () => void)());
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
    update(props({ threadId: "t1", items: chat(30), onLoadEarlier, history: more() }));
    expect(
      hosts(
        "Pressable",
        (node) => node.props.accessibilityLabel === "Retry loading earlier messages",
      ),
    ).toHaveLength(0);
  });

  it("H3 no retry without a loader (a group chat with no thread yet), and nothing at the first message", () => {
    mount(
      props({
        threadId: "t1",
        items: chat(30),
        onLoadEarlier: null,
        history: more({ error: "boom" }),
      }),
    );
    expect(strings()).not.toContain("Couldn't load earlier messages. Tap to retry");
    update(
      props({
        threadId: "t1",
        items: chat(30),
        onLoadEarlier: () => undefined,
        history: { hasMoreHistory: false, loading: false, error: null },
      }),
    );
    expect(hosts("ActivityIndicator")).toHaveLength(0);
    expect(strings()).not.toContain("Couldn't load earlier messages. Tap to retry");
  });

  it("H4 scrolling up near the oldest loaded message asks for the next page once", () => {
    const onLoadEarlier = vi.fn();
    mount(props({ threadId: "t1", items: chat(30), onLoadEarlier, history: more() }));
    scrollTo(0);
    scrollTo(1000);
    scrollTo(2000);
    expect(onLoadEarlier).not.toHaveBeenCalled();
    scrollTo(MAX - 300);
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
    scrollTo(MAX - 200);
    scrollTo(MAX - 100);
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
  });

  it("H5 scrolling down towards the newest message never asks", () => {
    const onLoadEarlier = vi.fn();
    mount(props({ threadId: "t1", items: chat(30), onLoadEarlier, history: more() }));
    scrollTo(MAX - 100);
    scrollTo(MAX - 400);
    scrollTo(MAX - 800);
    expect(onLoadEarlier).not.toHaveBeenCalled();
  });

  it("H6 nothing loads while the chat is still opening", () => {
    const onLoadEarlier = vi.fn();
    mount(
      props({
        threadId: "t1",
        items: chat(30),
        onLoadEarlier,
        history: more(),
        openSettled: false,
      }),
    );
    scrollTo(0);
    scrollTo(MAX - 300);
    scrollTo(MAX - 100);
    expect(onLoadEarlier).not.toHaveBeenCalled();
  });

  it("H7 no more history, no ask", () => {
    const onLoadEarlier = vi.fn();
    mount(
      props({
        threadId: "t1",
        items: chat(30),
        onLoadEarlier,
        history: { hasMoreHistory: false, loading: false, error: null },
      }),
    );
    scrollTo(0);
    scrollTo(MAX - 300);
    scrollTo(MAX - 100);
    expect(onLoadEarlier).not.toHaveBeenCalled();
  });

  it("H8 a page that lands with the reader still at the top asks for the next one after layout", () => {
    const onLoadEarlier = vi.fn();
    const older = (n: number) => [
      ...chat(n).map((item) => ({ ...item, id: `old-${String(item.id)}` })),
      ...chat(30),
    ];
    mount(props({ threadId: "t1", items: chat(30), onLoadEarlier, history: more() }));
    scrollTo(0);
    scrollTo(MAX - 100);
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
    update(
      props({ threadId: "t1", items: chat(30), onLoadEarlier, history: more({ loading: true }) }),
    );
    update(props({ threadId: "t1", items: older(2), onLoadEarlier, history: more() }));
    // The page grows the content above the screen; the offset from the newest end stays put.
    act(() =>
      (list().props.onContentSizeChange as (w: number, h: number) => void)(360, CONTENT + 400),
    );
    scrollTo(MAX - 100, CONTENT + 400);
    act(() => frames.splice(0).forEach((run) => run()));
    expect(onLoadEarlier).toHaveBeenCalledTimes(2);
  });

  it("H10 holds the reading position while scrolled up, and follows new messages at the newest", () => {
    vi.useFakeTimers();
    try {
      mount(props({ threadId: "t1", items: chat(30), history: more() }));
      const held = () => list().props.maintainVisibleContentPosition ?? null;
      const settle = () => act(() => vi.advanceTimersByTime(1000));
      expect(held()).toBeNull();
      scrollTo(900);
      settle();
      expect(held()).toEqual({ minIndexForVisible: 0 });
      scrollTo(0);
      settle();
      expect(held()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("H9 a short chat that fits on screen asks once on open", () => {
    const onLoadEarlier = vi.fn();
    mount(
      props({ threadId: "t1", items: chat(2), onLoadEarlier, history: more(), openSettled: false }),
    );
    act(() =>
      (list().props.onLayout as (event: unknown) => void)({
        nativeEvent: { layout: { height: VIEWPORT } },
      }),
    );
    act(() => (list().props.onContentSizeChange as (w: number, h: number) => void)(360, 300));
    expect(onLoadEarlier).not.toHaveBeenCalled();
    update(
      props({ threadId: "t1", items: chat(2), onLoadEarlier, history: more(), openSettled: true }),
    );
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
  });
});

// The label was a plain Text with a chevron: it looked like a control and did nothing (1.68.23).
describe("MessageList context used", () => {
  const button = () =>
    hosts("Pressable", (node) => node.props.accessibilityLabel === "Context used");

  it("K1 a tap under a reply opens that reply's own turn, not the last one's", () => {
    const onContextUsed = vi.fn();
    mount(props({ threadId: "t1", items: chat(2), onContextUsed }));
    expect(button()).toHaveLength(2);
    for (const node of button()) act(() => (node.props.onPress as () => void)());
    expect(onContextUsed.mock.calls.map(([id]) => id)).toEqual(["u1", "u0"]);
  });

  it("K2 is not drawn where nothing can open it", () => {
    mount(props({ threadId: "t1", items: chat(2) }));
    expect(button()).toHaveLength(0);
    expect(strings()).not.toContain("Context used ⌄");
  });
});
