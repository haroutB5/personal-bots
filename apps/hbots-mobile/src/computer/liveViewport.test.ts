import React, { act, useEffect, useRef } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo", () => ({ requireNativeView: () => null }));

import type { LiveViewMode } from "./liveView";
import { viewportSyncMessage } from "./liveViewport";

describe("viewportSyncMessage", () => {
  it("returns null while the socket is not open or the box is unmeasured", () => {
    expect(
      viewportSyncMessage({
        mode: "browser",
        box: { width: 390, height: 760 },
        liveOpen: false,
        syncViewport: true,
        interactive: true,
        pixelRatio: 2,
      }),
    ).toBeNull();
    expect(
      viewportSyncMessage({
        mode: "browser",
        box: { width: 0, height: 760 },
        liveOpen: true,
        syncViewport: true,
        interactive: true,
        pixelRatio: 2,
      }),
    ).toBeNull();
  });

  it("returns null in browser mode until both syncViewport and interactive are true", () => {
    expect(
      viewportSyncMessage({
        mode: "browser",
        box: { width: 390, height: 760 },
        liveOpen: true,
        syncViewport: false,
        interactive: true,
        pixelRatio: 2,
      }),
    ).toBeNull();
    expect(
      viewportSyncMessage({
        mode: "browser",
        box: { width: 390, height: 760 },
        liveOpen: true,
        syncViewport: true,
        interactive: false,
        pixelRatio: 2,
      }),
    ).toBeNull();
  });

  it("encodes browser Viewport in rounded CSS pixels when syncViewport and interactive are on", () => {
    expect(
      viewportSyncMessage({
        mode: "browser",
        box: { width: 390.4, height: 760.6 },
        liveOpen: true,
        syncViewport: true,
        interactive: true,
        pixelRatio: 2.75,
      }),
    ).toBe('{"_tag":"Viewport","width":390,"height":761}');
  });

  it("encodes desktop Viewport in device pixels using pixelRatio", () => {
    expect(
      viewportSyncMessage({
        mode: "desktop",
        box: { width: 360, height: 640 },
        liveOpen: true,
        syncViewport: false,
        interactive: false,
        pixelRatio: 3,
      }),
    ).toBe('{"_tag":"Viewport","width":1080,"height":1920}');
  });
});

describe("browser viewport sync effect on takeover", () => {
  interface HarnessProps {
    readonly mode: LiveViewMode;
    readonly syncViewport: boolean;
    readonly interactive: boolean;
    readonly box: { readonly width: number; readonly height: number };
    readonly liveOpen: boolean;
    readonly send: (message: string) => void;
  }

  function ViewportSyncHarness({
    mode,
    syncViewport,
    interactive,
    box,
    liveOpen,
    send,
  }: HarnessProps) {
    const latest = useRef({ mode, syncViewport, interactive, box, liveOpen, send });

    useEffect(() => {
      latest.current = { mode, syncViewport, interactive, box, liveOpen, send };
    });

    useEffect(() => {
      if (mode !== "browser" || !syncViewport || !interactive) return;
      const current = latest.current;
      const message = viewportSyncMessage({
        mode: current.mode,
        box: current.box,
        liveOpen: current.liveOpen,
        syncViewport: current.syncViewport,
        interactive: current.interactive,
        pixelRatio: 2,
      });
      if (message !== null) current.send(message);
    }, [mode, syncViewport, interactive]);

    return null;
  }

  it("sends Viewport immediately when syncViewport and interactive flip true after socket and layout settled", () => {
    const send = vi.fn();
    let renderer!: ReactTestRenderer;

    act(() => {
      renderer = create(
        React.createElement(ViewportSyncHarness, {
          mode: "browser",
          syncViewport: false,
          interactive: false,
          box: { width: 390, height: 760 },
          liveOpen: true,
          send,
        }),
      );
    });
    expect(send).not.toHaveBeenCalled();

    act(() => {
      renderer.update(
        React.createElement(ViewportSyncHarness, {
          mode: "browser",
          syncViewport: true,
          interactive: true,
          box: { width: 390, height: 760 },
          liveOpen: true,
          send,
        }),
      );
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('{"_tag":"Viewport","width":390,"height":760}');

    act(() => {
      renderer.unmount();
    });
  });

  it("does not send Viewport when syncViewport flips true while the socket is still closed", () => {
    const send = vi.fn();
    let renderer!: ReactTestRenderer;

    act(() => {
      renderer = create(
        React.createElement(ViewportSyncHarness, {
          mode: "browser",
          syncViewport: false,
          interactive: false,
          box: { width: 390, height: 760 },
          liveOpen: false,
          send,
        }),
      );
    });

    act(() => {
      renderer.update(
        React.createElement(ViewportSyncHarness, {
          mode: "browser",
          syncViewport: true,
          interactive: true,
          box: { width: 390, height: 760 },
          liveOpen: false,
          send,
        }),
      );
    });

    expect(send).not.toHaveBeenCalled();

    act(() => {
      renderer.unmount();
    });
  });
});
