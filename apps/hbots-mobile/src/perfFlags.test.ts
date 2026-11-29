import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  androidPerfOptimizationOn,
  followPerfOff,
  resetPerfOffForTest,
  setPerfOff,
} from "./perfFlags";

afterEach(resetPerfOffForTest);

describe("android perf switches", () => {
  it("are all on until a server lists one", () => {
    expect(androidPerfOptimizationOn("android-preload-chat")).toBe(true);
  });

  it("turns off exactly the names the server lists", () => {
    setPerfOff(["android-other", "android-preload-chat"]);
    expect(androidPerfOptimizationOn("android-preload-chat")).toBe(false);

    setPerfOff(["android-other"]);
    expect(androidPerfOptimizationOn("android-preload-chat")).toBe(true);
  });
});

describe("followPerfOff", () => {
  it("applies a native setting now and after every new switch list, until it is dropped", () => {
    const seen: Array<boolean> = [];
    const stop = followPerfOff(() =>
      seen.push(androidPerfOptimizationOn("android-socket-ping-30s")),
    );
    expect(seen).toEqual([true]);

    setPerfOff(["android-socket-ping-30s"]);
    setPerfOff([]);
    expect(seen).toEqual([true, false, true]);

    stop();
    setPerfOff(["android-socket-ping-30s"]);
    expect(seen).toEqual([true, false, true]);
  });
});
