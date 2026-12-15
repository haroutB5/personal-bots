import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const atomState = {
  value: { _tag: "Loading" } as
    | { _tag: "Loading" }
    | { _tag: "Failure"; protectedFile?: boolean }
    | {
        _tag: "Success";
        url: string;
        imageDimensions?: { readonly width: number; readonly height: number };
      },
};

vi.mock("react-native", async () => {
  const { createElement: h } = await import("react");
  const host = (name: string) => (props: Record<string, unknown>) =>
    h(name, props, props.children as never);
  return {
    ActivityIndicator: host("ActivityIndicator"),
    Image: host("Image"),
    Pressable: host("Pressable"),
    StyleSheet: {
      create: <T>(styles: T) => styles,
      hairlineWidth: 1,
      absoluteFill: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0 },
    },
    Text: host("Text"),
    View: host("View"),
  };
});
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => atomState.value,
}));
vi.mock("@t3tools/client-runtime/state/assets", () => ({
  assetUrlStateFromResult: (value: unknown) => value,
}));
vi.mock("../ui/icons", async () => {
  const { createElement: h } = await import("react");
  return {
    IconPhoto: (props: Record<string, unknown>) => h("IconPhoto", props),
  };
});
vi.mock("./messageTouch", () => ({
  useMarkInteractiveTouch: () => () => undefined,
}));

const { MessageImageCard } = await import("./MessageImageCard");

const MEDIA = {
  native: { environmentId: "env-1", httpBaseUrl: "http://127.0.0.1:38472" },
  chat: { assets: { createUrl: vi.fn(() => "atom-1") } },
  threadId: "thread-1",
  messageId: "msg-1",
} as never;

describe("MessageImageCard", () => {
  let renderer: ReactTestRenderer | null = null;
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = null;
    globalThis.fetch = originalFetch;
    vi.clearAllMocks();
  });

  it("shows a loading frame, then renders the inline image once HEAD confirms the size", async () => {
    atomState.value = {
      _tag: "Success",
      url: "http://127.0.0.1:38472/api/assets/tok/v08-drawer.png",
      imageDimensions: { width: 1440, height: 900 },
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ "content-length": "123456" }),
    });
    globalThis.fetch = fetchMock as typeof fetch;
    const onPress = vi.fn();

    act(() => {
      renderer = create(
        createElement(MessageImageCard, {
          media: MEDIA,
          path: "/home/h/shots/v08-drawer.png",
          name: "v08-drawer.png",
          label: "Drawer",
          onPress,
        }),
      );
    });
    expect(renderer!.root.findAllByType("ActivityIndicator" as never)).toHaveLength(1);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:38472/api/assets/tok/v08-drawer.png",
      expect.objectContaining({ method: "HEAD" }),
    );
    const images = renderer!.root.findAllByType("Image" as never);
    expect(images).toHaveLength(1);
    expect(images[0]!.props.source).toEqual({
      uri: "http://127.0.0.1:38472/api/assets/tok/v08-drawer.png",
    });

    const button = renderer!.root.findByType("Pressable" as never);
    expect(button.props.accessibilityRole).toBe("imagebutton");
    act(() => button.props.onPress());
    expect(onPress).toHaveBeenCalledTimes(1);

    // A decode failure falls back cleanly to a tappable file chip.
    act(() => images[0]!.props.onError());
    expect(renderer!.root.findAllByType("Image" as never)).toHaveLength(0);
    expect(renderer!.root.findByType("Pressable" as never).props.accessibilityLabel).toBe(
      "Open v08-drawer.png",
    );
  });

  it("falls back to a tappable chip when HEAD reports an oversized image or mint fails", async () => {
    atomState.value = {
      _tag: "Success",
      url: "http://127.0.0.1:38472/api/assets/tok/huge.png",
    };
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ "content-length": String(25 * 1024 * 1024) }),
    }) as typeof fetch;

    act(() => {
      renderer = create(
        createElement(MessageImageCard, {
          media: MEDIA,
          path: "/home/h/shots/huge.png",
          name: "huge.png",
          label: "Huge",
          onPress: vi.fn(),
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(renderer!.root.findAllByType("Image" as never)).toHaveLength(0);
    expect(renderer!.root.findByType("Pressable" as never).props.accessibilityLabel).toBe(
      "Open huge.png",
    );

    atomState.value = { _tag: "Failure", protectedFile: true };
    act(() => {
      renderer!.update(
        createElement(MessageImageCard, {
          media: MEDIA,
          path: "/home/h/shots/denied.png",
          name: "denied.png",
          label: "Denied",
          onPress: vi.fn(),
        }),
      );
    });
    expect(renderer!.root.findByType("Pressable" as never).props.accessibilityLabel).toBe(
      "Open denied.png",
    );
  });
});
