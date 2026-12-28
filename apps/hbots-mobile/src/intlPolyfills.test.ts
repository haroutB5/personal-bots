import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

// Hermes has no Intl.PluralRules or Intl.Locale. 1.68.0's first emulator run crashed every chat
// with a tool group: the shared summary formats a plural message through GT (MISSING_INTL_API).
const entry = (id: string) => ({
  id,
  createdAt: "2026-12-14T00:00:00.000Z",
  label: `echo ${id}`,
  tone: "tool" as const,
  itemType: "command_execution" as const,
  toolTitle: `echo ${id}`,
  toolLifecycleStatus: "completed" as const,
});

describe("intlPolyfills", () => {
  // GT must not be set up yet, and another file in the same worker may have done that. This call also
  // gives the file a worker of its own (see vite.config.ts).
  beforeEach(() => {
    vi.resetModules();
  });

  it("lets the shared tool summaries format plurals on an engine without Intl.PluralRules", async () => {
    const intl = Intl as unknown as Record<string, unknown>;
    delete intl.PluralRules;
    delete intl.Locale;
    const { summarizeToolGroup } = await import("@t3tools/client-runtime/work-log/presentation");
    const entries = [entry("a"), entry("b"), entry("c")];
    // gt-i18n 12 fails earlier still: GT is not set up yet (see gtInit).
    expect(() => summarizeToolGroup(entries)).toThrow(/PluralRules|initialized/);

    await import("./intlPolyfills");
    // As in index.ts: GT set-up canonicalizes locales, so it runs after the polyfills.
    await import("./gtInit");
    expect((Intl.PluralRules as { polyfilled?: boolean }).polyfilled).toBe(true);
    expect(new Intl.PluralRules("en").select(1)).toBe("one");
    expect(new Intl.PluralRules("en").select(3)).toBe("other");
    expect(summarizeToolGroup(entries).summary).toMatch(/3/);
  });
});
