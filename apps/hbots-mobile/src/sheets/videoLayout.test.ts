import { describe, expect, it } from "vite-plus/test";

import { videoBoxHeight } from "./videoLayout.ts";

describe("videoBoxHeight", () => {
  it("assumes 16:9 until the video track reports its size", () => {
    expect(videoBoxHeight({ width: 336, maxHeight: 480, track: null })).toBe(200);
    expect(videoBoxHeight({ width: 640, maxHeight: 480, track: null })).toBe(360);
  });

  it("follows the track's aspect, up to the sheet's ceiling", () => {
    expect(
      videoBoxHeight({ width: 336, maxHeight: 480, track: { width: 1280, height: 720 } }),
    ).toBe(200);
    // A portrait phone recording would be 597 tall at full width; the sheet caps it.
    expect(
      videoBoxHeight({ width: 336, maxHeight: 480, track: { width: 1080, height: 1920 } }),
    ).toBe(480);
  });

  it("keeps a usable height before layout and for a broken track size", () => {
    expect(videoBoxHeight({ width: 0, maxHeight: 480, track: null })).toBe(240);
    expect(videoBoxHeight({ width: 336, maxHeight: 480, track: { width: 0, height: 0 } })).toBe(
      200,
    );
  });
});
