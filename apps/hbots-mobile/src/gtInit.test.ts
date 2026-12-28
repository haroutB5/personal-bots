import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

// gt-i18n 12 throws from mSource()/m() until initializeGT() runs. The shared runtime renders its
// English failure text with mSource, so before src/gtInit the phone could not build a
// connection error or a tool-group label (1.68.4 upgrade, upstream fix 035e7ef2e73).
describe("gtInit", () => {
  // GT must not be set up yet, and another file in the same worker may have done that. This call also
  // gives the file a worker of its own (see vite.config.ts).
  beforeEach(() => {
    vi.resetModules();
  });

  it("sets GT up synchronously so shared runtime text renders right after import", async () => {
    await import("./intlPolyfills");
    const { linkRequestFailureMessage } = await import("@t3tools/client-runtime/link-request");
    const failure = new Error("offline");
    expect(() => linkRequestFailureMessage(failure)).toThrow();

    const { gtReady } = await import("./gtInit");
    // No await: the entry imports gtInit and then the app without waiting for the promise.
    expect(linkRequestFailureMessage(failure)).toBe("Could not answer the request. Try again.");
    await gtReady;
  });

  it("is imported by the entry after the Intl polyfills and before the app", async () => {
    const { readFileSync } = await import("node:fs");
    const entry = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    const at = (module: string) => entry.indexOf(`import "${module}";`);
    expect(at("./src/gtInit")).toBeGreaterThan(at("./src/intlPolyfills"));
    expect(at("./src/intlPolyfills")).toBeGreaterThan(-1);
    expect(at("./src/gtInit")).toBeLessThan(entry.indexOf('import App from "./src/App";'));
  });
});
