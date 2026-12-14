import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });
});

describe("Codex bot context", () => {
  it("sends the bot persona as its own entry, not inside the runtime entry", () => {
    const context = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: true, device: false },
      "BOT PERSONA",
    );

    NodeAssert.ok(context.t3_code_bot_01?.value.includes("BOT PERSONA"));
    NodeAssert.ok(!context.t3_code_runtime?.value.includes("BOT PERSONA"));
  });

  it("splits a long persona under the per-entry cap with its position", () => {
    const persona = Array.from({ length: 400 }, (_, index) => `Rule ${index}: stay concise.`).join(
      "\n",
    );
    const context = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: true, device: false },
      persona,
    );
    const botEntries = Object.entries(context).filter(([key]) => key.startsWith("t3_code_bot_"));

    NodeAssert.ok(botEntries.length > 1);
    for (const [key, entry] of botEntries) {
      NodeAssert.ok(
        Buffer.byteLength(entry.value, "utf8") <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        key,
      );
    }
    NodeAssert.ok(botEntries[0]?.[1].value.startsWith("[bot instructions, part 1 of "));
  });
});
