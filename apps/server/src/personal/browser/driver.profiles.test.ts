import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { makePlaywrightDriver, SCREENCAST_PROFILES } from "./driver.ts";
import { jpegSize } from "./jpegSize.ts";

const fake = vi.hoisted(() => {
  const listeners = new Map<string, (event: unknown) => void>();
  const send = vi.fn(async (_method: string, _params?: unknown): Promise<unknown> => ({}));
  const session = {
    send,
    on: vi.fn((name, listener) => listeners.set(name, listener)),
    off: vi.fn(),
  };
  const context = {
    pages: vi.fn(),
    newPage: vi.fn(),
    newCDPSession: vi.fn(async () => session),
    on: vi.fn(),
    close: vi.fn(),
  };
  const page = {
    on: vi.fn(),
    once: vi.fn(),
    context: () => context,
    evaluate: vi.fn(async () => 2),
    goto: vi.fn(),
    isClosed: () => false,
  };
  context.pages.mockReturnValue([page]);
  context.newPage.mockResolvedValue(page);
  const launch = vi.fn(async () => context);
  return { listeners, send, context, page, launch };
});

vi.mock("playwright-core", () => ({ chromium: { launchPersistentContext: fake.launch } }));
vi.mock("node:fs/promises", () => ({
  mkdir: vi.fn(),
  access: async () => Promise.reject(new Error("ENOENT")),
}));

beforeEach(() => {
  vi.clearAllMocks();
  fake.listeners.clear();
  fake.send.mockImplementation(async () => ({}));
  fake.page.evaluate.mockImplementation(async () => 2);
});

const launch = () =>
  makePlaywrightDriver({ resolveExecutable: () => "C:\\Apps\\Brave\\brave.exe" }).launch({
    userDataDir: "test-profile",
    downloadsDir: "test-downloads",
    headless: true,
    executablePath: undefined,
    onDownloadSaved: () => {},
  });

const view = { pageX: 0, pageY: 4_000, clientWidth: 390, clientHeight: 760 };
const calls = (method: string) =>
  fake.send.mock.calls.filter(([name]) => name === method).map(([, params]) => params);
const order = () => fake.send.mock.calls.map(([name]) => name);

/** The smallest JPEG header that carries a size: start of image, one start-of-frame, end of image. */
const jpegOf = (width: number, height: number) =>
  Buffer.from([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    0x03,
    0x01,
    0x11,
    0x00,
    0x02,
    0x11,
    0x00,
    0x03,
    0x11,
    0x00,
    0xff,
    0xd9,
  ]);
interface ShotParams {
  readonly quality: number;
  readonly clip: { width: number; height: number; scale: number };
}
/**
 * Chrome as the final frame meets it: the layout it reports, and a screenshot whose pixels are the
 * clip's css size times its scale times `pixelsPerClipScale`: 2 for the phone's device-metrics
 * override, which multiplies a clip's scale by the device scale, 1 for a window that has none.
 * `shot` replaces the answer for a screenshot.
 */
const answerChrome = (
  shot?: (params: ShotParams) => Promise<unknown>,
  layout: unknown = view,
  pixelsPerClipScale = 2,
) => {
  const simulated = async (params: ShotParams) => ({
    data: jpegOf(
      Math.round(params.clip.width * params.clip.scale * pixelsPerClipScale),
      Math.round(params.clip.height * params.clip.scale * pixelsPerClipScale),
    ).toString("base64"),
  });
  fake.send.mockImplementation(async (method: string, params?: unknown) => {
    if (method === "Page.getLayoutMetrics") return { cssVisualViewport: layout };
    if (method === "Page.captureScreenshot") {
      return (shot ?? simulated)(params as ShotParams);
    }
    return {};
  });
};
/** Screenshots that stay open until the test answers them, oldest first. */
const heldShots = () => {
  const open: Array<() => void> = [];
  const answer = (index: number) => open[index]?.();
  return {
    shot: (params: ShotParams) =>
      new Promise((resolve) => {
        open.push(() =>
          resolve({
            data: jpegOf(
              Math.round(params.clip.width * params.clip.scale * 2),
              Math.round(params.clip.height * params.clip.scale * 2),
            ).toString("base64"),
          }),
        );
      }),
    count: () => open.length,
    answer,
  };
};
const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

const started = async (onFrame = vi.fn()) => {
  const context = await launch();
  const page = context.pages()[0]!;
  const stop = await page.startScreencast(onFrame);
  fake.send.mockClear();
  return { page, onFrame, stop };
};
const frameSize = (onFrame: ReturnType<typeof vi.fn>) =>
  jpegSize(onFrame.mock.calls[0]![0] as Uint8Array);

describe("screencast profiles (adaptive JPEG)", () => {
  it("starts sharp: quality 60, 780 px wide", async () => {
    const context = await launch();
    await context.pages()[0]!.startScreencast(vi.fn());
    expect(calls("Page.startScreencast")).toEqual([
      { format: "jpeg", quality: 60, maxWidth: 780, maxHeight: 1_690, everyNthFrame: 1 },
    ]);
  });

  it("moving is a smaller, rougher picture of the same shape", () => {
    expect(SCREENCAST_PROFILES.moving.quality).toBeLessThan(SCREENCAST_PROFILES.sharp.quality);
    expect(SCREENCAST_PROFILES.moving.maxWidth).toBeLessThan(SCREENCAST_PROFILES.sharp.maxWidth);
    expect(SCREENCAST_PROFILES.moving.maxHeight / SCREENCAST_PROFILES.moving.maxWidth).toBeCloseTo(
      SCREENCAST_PROFILES.sharp.maxHeight / SCREENCAST_PROFILES.sharp.maxWidth,
      1,
    );
  });

  it("does nothing while no screencast runs", async () => {
    const context = await launch();
    await context.pages()[0]!.setScreencastProfile!("moving");
    expect(fake.send).not.toHaveBeenCalledWith("Page.stopScreencast");
    expect(calls("Page.startScreencast")).toEqual([]);
  });

  it("goes rough with a stop and a start and no screenshot", async () => {
    answerChrome();
    const { page } = await started();
    await page.setScreencastProfile!("moving");
    expect(order()).toEqual(["Page.stopScreencast", "Page.startScreencast"]);
    expect(calls("Page.startScreencast")).toEqual([
      { format: "jpeg", quality: 38, maxWidth: 520, maxHeight: 1_130, everyNthFrame: 1 },
    ]);
  });

  it("asking for the profile it already has changes nothing", async () => {
    answerChrome();
    const { page } = await started();
    await page.setScreencastProfile!("sharp");
    expect(fake.send).not.toHaveBeenCalled();
    await page.setScreencastProfile!("moving");
    fake.send.mockClear();
    await page.setScreencastProfile!("moving");
    expect(fake.send).not.toHaveBeenCalled();
  });

  it("going back to sharp sends one sharp frame of the page as it rests, then resumes", async () => {
    answerChrome();
    const { page, onFrame } = await started();
    await page.setScreencastProfile!("moving");
    fake.send.mockClear();
    await page.setScreencastProfile!("sharp");
    expect(order()).toEqual([
      "Page.stopScreencast",
      "Page.getLayoutMetrics",
      "Page.captureScreenshot",
      "Page.startScreencast",
    ]);
    // The part of the document the screen shows, at about the size of a screencast frame: css
    // pixels, so 390 x 760 at 2x is 386 x 752 (1 % under). Chrome doubles a clip's scale under the
    // phone's override, so the scale asked for is just under a half.
    expect(calls("Page.captureScreenshot")).toEqual([
      {
        format: "jpeg",
        quality: 60,
        optimizeForSpeed: true,
        clip: { x: 0, y: 4_000, width: 390, height: 760, scale: 0.495 },
      },
    ]);
    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(frameSize(onFrame)).toEqual({ width: 386, height: 752 });
    // Tap mapping: the frame carries the page's css size and device scale, as a screencast frame does.
    expect(onFrame.mock.calls[0]![1]).toEqual({ width: 390, height: 760, deviceScaleFactor: 2 });
    expect(calls("Page.startScreencast")).toEqual([
      { format: "jpeg", quality: 60, maxWidth: 780, maxHeight: 1_690, everyNthFrame: 1 },
    ]);
  });

  it("takes no screenshot when a screencast starts: a running one would send it as a frame", async () => {
    answerChrome();
    const context = await launch();
    await context.pages()[0]!.startScreencast(vi.fn());
    await flush();
    expect(order().at(-1)).toBe("Page.startScreencast");
    expect(calls("Page.captureScreenshot")).toEqual([]);
  });

  it("takes the first sharp frame again when Chrome scaled it otherwise, and remembers", async () => {
    // A context's own 2x: the page says 2, a clip is not multiplied by it.
    answerChrome(undefined, view, 1);
    const { page, onFrame } = await started();
    await page.setScreencastProfile!("moving");
    await page.setScreencastProfile!("sharp");
    expect(calls("Page.captureScreenshot")).toHaveLength(2);
    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(frameSize(onFrame)!.width).toBe(386);
    fake.send.mockClear();
    await page.setScreencastProfile!("moving");
    await page.setScreencastProfile!("sharp");
    expect(calls("Page.captureScreenshot")).toHaveLength(1);
    expect(onFrame).toHaveBeenCalledTimes(2);
    expect(jpegSize(onFrame.mock.calls[1]![0] as Uint8Array)!.width).toBe(386);
  });

  describe("the final frame never goes past the sharp caps, wherever the device scale comes from", () => {
    // [device scale, pixels per clip scale at 1, css width, css height, expected width x height]
    it.each([
      ["the phone's override at 2x", 2, 2, 390, 760, 386, 752],
      ["the phone's override at 3x", 3, 3, 390, 844, 386, 836],
      ["a context's own 2x, which a clip does not multiply", 2, 1, 390, 760, 386, 752],
      ["a 1x screen", 1, 1, 390, 760, 386, 752],
      ["a wide desktop window at 1.25x", 1.25, 1.25, 1_280, 720, 780, 439],
      ["a wide desktop window at 1.25x, nothing multiplying", 1.25, 1, 1_280, 720, 780, 439],
      ["a tall narrow window at 2x", 2, 2, 300, 2_000, 253, 1_690],
    ])("%s", async (_name, dpr, perScale, width, height, expectedWidth, expectedHeight) => {
      fake.page.evaluate.mockImplementation(async () => dpr);
      answerChrome(
        undefined,
        { pageX: 0, pageY: 0, clientWidth: width, clientHeight: height },
        perScale,
      );
      const { page, onFrame } = await started();
      await page.setScreencastProfile!("moving");
      await page.setScreencastProfile!("sharp");
      const size = frameSize(onFrame)!;
      expect(size.width).toBeLessThanOrEqual(SCREENCAST_PROFILES.sharp.maxWidth);
      expect(size.height).toBeLessThanOrEqual(SCREENCAST_PROFILES.sharp.maxHeight);
      expect(Math.abs(size.width - expectedWidth)).toBeLessThanOrEqual(1);
      expect(Math.abs(size.height - expectedHeight)).toBeLessThanOrEqual(1);
    });
  });

  it.each([1, 2, 3])(
    "never takes the final frame at exactly the screen's own scale (device scale %s): Chrome's screencast then sends nothing for the next page",
    async (dpr) => {
      fake.page.evaluate.mockImplementation(async () => dpr);
      answerChrome(undefined, view, dpr);
      const { page } = await started();
      await page.setScreencastProfile!("moving");
      fake.send.mockClear();
      await page.setScreencastProfile!("sharp");
      const [shot] = calls("Page.captureScreenshot") as ShotParams[];
      // Pixels out per css pixel in: 1 would be the case, however the two scales are split.
      const outputPerCssPixel = shot!.clip.scale * dpr;
      expect(outputPerCssPixel).toBeLessThan(1);
      expect(outputPerCssPixel).toBeGreaterThan(0.95);
    },
  );

  it("keeps to the device scale when the size of the frame cannot be read", async () => {
    answerChrome(async () => ({ data: "eA==" }));
    const { page, onFrame } = await started();
    await page.setScreencastProfile!("moving");
    await page.setScreencastProfile!("sharp");
    const shots = calls("Page.captureScreenshot") as ShotParams[];
    expect(shots).toHaveLength(1);
    // Not knowing, it takes Chrome to double the scale (the phone's case): just under 1 / 2.
    expect(shots[0]!.clip.scale).toBeCloseTo(0.495, 5);
    expect(onFrame).toHaveBeenCalledTimes(1);
  });

  it("resumes the sharp screencast even if the screenshot fails", async () => {
    answerChrome(async () => {
      throw new Error("Not attached to an active page");
    });
    const { page, onFrame } = await started();
    await page.setScreencastProfile!("moving");
    fake.send.mockClear();
    await page.setScreencastProfile!("sharp");
    expect(onFrame).not.toHaveBeenCalled();
    expect(order().at(-1)).toBe("Page.startScreencast");
  });

  it("does not wait on a screenshot that never comes back for more than the cap", async () => {
    vi.useFakeTimers();
    try {
      answerChrome(() => new Promise(() => {}));
      const { page, onFrame } = await started();
      await page.setScreencastProfile!("moving");
      fake.send.mockClear();
      const switching = page.setScreencastProfile!("sharp");
      await vi.advanceTimersByTimeAsync(1_499);
      expect(order()).not.toContain("Page.startScreencast");
      await vi.advanceTimersByTimeAsync(2);
      await switching;
      expect(order().at(-1)).toBe("Page.startScreencast");
      expect(onFrame).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the final frame and the restart when the screencast was stopped meanwhile", async () => {
    const held = heldShots();
    answerChrome(held.shot);
    const { page, onFrame, stop } = await started();
    await page.setScreencastProfile!("moving");
    fake.send.mockClear();
    const switching = page.setScreencastProfile!("sharp");
    await vi.waitFor(() => expect(held.count()).toBe(1));
    await stop();
    held.answer(0);
    await switching;
    expect(onFrame).not.toHaveBeenCalled();
    expect(calls("Page.startScreencast")).toEqual([]);
  });

  it("applies calls one at a time and ends on the last one asked for", async () => {
    answerChrome();
    const { page, onFrame } = await started();
    const first = page.setScreencastProfile!("moving");
    const second = page.setScreencastProfile!("sharp");
    const third = page.setScreencastProfile!("moving");
    await Promise.all([first, second, third]);
    // The sharp call in the middle was already out of date when its turn came: no restart, no frame.
    const starts = calls("Page.startScreencast") as Array<{ quality: number }>;
    expect(starts.map((start) => start.quality)).toEqual([38]);
    expect(onFrame).not.toHaveBeenCalled();
    expect(order()).toEqual(["Page.stopScreencast", "Page.startScreencast"]);
  });

  it("a call that is still the latest when its turn comes is applied in full", async () => {
    answerChrome();
    const { page, onFrame } = await started();
    await page.setScreencastProfile!("moving");
    fake.send.mockClear();
    const first = page.setScreencastProfile!("sharp");
    const second = page.setScreencastProfile!("moving");
    const third = page.setScreencastProfile!("sharp");
    await Promise.all([first, second, third]);
    expect(order()).toEqual([
      "Page.stopScreencast",
      "Page.getLayoutMetrics",
      "Page.captureScreenshot",
      "Page.startScreencast",
    ]);
    expect(onFrame).toHaveBeenCalledTimes(1);
    expect((calls("Page.startScreencast") as Array<{ quality: number }>)[0]!.quality).toBe(60);
  });

  describe("a scroll that resumes while the sharp frame is being taken", () => {
    it("starts rough at once, without waiting for the screenshot, and never delivers it", async () => {
      const held = heldShots();
      answerChrome(held.shot);
      const { page, onFrame } = await started();
      await page.setScreencastProfile!("moving");
      fake.send.mockClear();
      const sharp = page.setScreencastProfile!("sharp");
      await vi.waitFor(() => expect(held.count()).toBe(1));
      // The finger is back on the screen while Chrome is still rendering the sharp frame: the
      // screenshot is never answered here, and the rough screencast starts all the same.
      const rough = page.setScreencastProfile!("moving");
      await Promise.all([sharp, rough]);
      expect(
        (calls("Page.startScreencast") as Array<{ quality: number }>).map((c) => c.quality),
      ).toEqual([38]);
      expect(order().at(-1)).toBe("Page.startScreencast");
      // One stop for the whole round trip: the rough start does not stop what is already stopped.
      expect(order().filter((name) => name === "Page.stopScreencast")).toHaveLength(1);
      // Chrome answers the old screenshot much later: the picture is from the old position.
      held.answer(0);
      await flush();
      expect(onFrame).not.toHaveBeenCalled();
    });

    it("skips the stale screenshot frame and the sharp restart when it is answered first", async () => {
      const held = heldShots();
      answerChrome(held.shot);
      const { page, onFrame } = await started();
      await page.setScreencastProfile!("moving");
      fake.send.mockClear();
      const sharp = page.setScreencastProfile!("sharp");
      await vi.waitFor(() => expect(held.count()).toBe(1));
      const rough = page.setScreencastProfile!("moving");
      held.answer(0);
      await Promise.all([sharp, rough]);
      expect(onFrame).not.toHaveBeenCalled();
      const starts = calls("Page.startScreencast") as Array<{ quality: number }>;
      expect(starts.map((start) => start.quality)).toEqual([38]);
      expect(order().filter((name) => name === "Page.stopScreencast")).toHaveLength(1);
      expect(order().at(-1)).toBe("Page.startScreencast");
    });

    it("takes no screenshot at all when the scroll resumes while the layout is read", async () => {
      let layout: (value: unknown) => void = () => {};
      fake.send.mockImplementation(async (method: string) => {
        if (method === "Page.getLayoutMetrics") {
          return new Promise((resolve) => (layout = resolve));
        }
        return {};
      });
      const { page, onFrame } = await started();
      await page.setScreencastProfile!("moving");
      fake.send.mockClear();
      const sharp = page.setScreencastProfile!("sharp");
      await vi.waitFor(() => expect(order()).toContain("Page.getLayoutMetrics"));
      const rough = page.setScreencastProfile!("moving");
      layout({ cssVisualViewport: view });
      await Promise.all([sharp, rough]);
      expect(order()).not.toContain("Page.captureScreenshot");
      expect(onFrame).not.toHaveBeenCalled();
      expect(
        (calls("Page.startScreencast") as Array<{ quality: number }>).map((c) => c.quality),
      ).toEqual([38]);
    });

    it("goes sharp again with a fresh screenshot when the scroll that interrupted it has ended", async () => {
      const held = heldShots();
      answerChrome(held.shot);
      const { page, onFrame } = await started();
      await page.setScreencastProfile!("moving");
      fake.send.mockClear();
      const first = page.setScreencastProfile!("sharp");
      await vi.waitFor(() => expect(held.count()).toBe(1));
      const rough = page.setScreencastProfile!("moving");
      const last = page.setScreencastProfile!("sharp");
      // The first screenshot is of where the page was before the short scroll: it must not be shown.
      held.answer(0);
      await vi.waitFor(() => expect(held.count()).toBe(2));
      held.answer(1);
      await Promise.all([first, rough, last]);
      expect(onFrame).toHaveBeenCalledTimes(1);
      expect(
        (calls("Page.startScreencast") as Array<{ quality: number }>).map((c) => c.quality),
      ).toEqual([60]);
    });
  });

  it("frames of a rough screencast map taps exactly like sharp ones", async () => {
    answerChrome();
    const { page, onFrame } = await started();
    await page.setScreencastProfile!("moving");
    // A rough frame is smaller in pixels, but its metadata still describes the screen in css pixels.
    fake.listeners.get("Page.screencastFrame")!({
      data: "eA==",
      sessionId: 3,
      metadata: { deviceWidth: 390, deviceHeight: 760, pageScaleFactor: 1 },
    });
    expect(onFrame.mock.calls[0]![1]).toEqual({ width: 390, height: 760, deviceScaleFactor: 2 });
    expect(fake.send).toHaveBeenCalledWith("Page.screencastFrameAck", { sessionId: 3 });
  });
});
