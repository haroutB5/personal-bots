import { describe, expect, it } from "vite-plus/test";

import { plainError, plainErrorText } from "./taskPresentation.ts";

describe("plainError", () => {
  it("names a laptop failure and keeps the original text as detail", () => {
    expect(plainError("EROFS: read-only file system, open '/home/h/.t3/state.db'")).toEqual({
      message:
        "The laptop's disk has switched to read-only, which usually follows a disk error. Restart the laptop.",
      detail: "EROFS: read-only file system, open '/home/h/.t3/state.db'",
    });
  });

  it("shows any other error as it is", () => {
    expect(plainError("The bot gave up: missing API key")).toEqual({
      message: "The bot gave up: missing API key",
      detail: null,
    });
    expect(plainErrorText(null)).toBeNull();
    expect(plainErrorText("ENOSPC: no space left on device")).toBe(
      "The laptop's disk is full. Free up some space, then try again.",
    );
  });
});
