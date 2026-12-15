import { describe, expect, it } from "vite-plus/test";

import { inlineImageFrame } from "./inlineImageLayout";

describe("inlineImageFrame", () => {
  it("falls back to the default frame when dimensions are missing or invalid", () => {
    expect(inlineImageFrame(undefined)).toEqual({ width: 240, height: 150 });
    expect(inlineImageFrame(null)).toEqual({ width: 240, height: 150 });
    expect(inlineImageFrame({ width: 0, height: 100 })).toEqual({ width: 240, height: 150 });
    expect(inlineImageFrame({ width: -10, height: 100 })).toEqual({ width: 240, height: 150 });
    expect(inlineImageFrame({ width: Number.NaN, height: 100 })).toEqual({
      width: 240,
      height: 150,
    });
  });

  it("preserves aspect ratio for landscape, portrait and square screenshots", () => {
    expect(inlineImageFrame({ width: 1440, height: 900 })).toEqual({ width: 260, height: 163 });
    expect(inlineImageFrame({ width: 1080, height: 2400 })).toEqual({ width: 144, height: 320 });
    expect(inlineImageFrame({ width: 1024, height: 1024 })).toEqual({ width: 260, height: 260 });
  });

  it("does not upscale small images beyond 1x while clamping extreme ratios to tappable bounds", () => {
    expect(inlineImageFrame({ width: 200, height: 150 })).toEqual({ width: 200, height: 150 });
    expect(inlineImageFrame({ width: 48, height: 48 })).toEqual({ width: 120, height: 80 });
    expect(inlineImageFrame({ width: 2000, height: 200 })).toEqual({ width: 260, height: 80 });
    expect(inlineImageFrame({ width: 200, height: 2000 })).toEqual({ width: 120, height: 320 });
  });
});
