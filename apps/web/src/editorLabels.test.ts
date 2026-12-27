import { describe, expect, it } from "vite-plus/test";

import { editorDisplayName } from "./editorLabels";

// hbots hold cursor-editor-shown-as-grok-build (scripts/personal/sync/held-upstream.json).
describe("editorDisplayName", () => {
  it("calls Cursor by its own name, with and without Shift", () => {
    const resolve = (() => "resolved") as never;
    expect(editorDisplayName("cursor", resolve)).toBe("Cursor");
    expect(editorDisplayName("cursor", resolve, true)).toBe("Cursor");
  });
});
