import { describe, expect, it } from "vite-plus/test";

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
  it("lets the shared tool summaries format plurals on an engine without Intl.PluralRules", async () => {
    const intl = Intl as unknown as Record<string, unknown>;
    delete intl.PluralRules;
    delete intl.Locale;
    const { summarizeToolGroup } = await import("@t3tools/client-runtime/work-log/presentation");
    const entries = [entry("a"), entry("b"), entry("c")];
    expect(() => summarizeToolGroup(entries)).toThrow(/PluralRules/);

    await import("./intlPolyfills");
    expect((Intl.PluralRules as { polyfilled?: boolean }).polyfilled).toBe(true);
    expect(new Intl.PluralRules("en").select(1)).toBe("one");
    expect(new Intl.PluralRules("en").select(3)).toBe("other");
    expect(summarizeToolGroup(entries).summary).toMatch(/3/);
  });
});
