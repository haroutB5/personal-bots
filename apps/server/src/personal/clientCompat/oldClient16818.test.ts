/**
 * What a phone on 1.68.18 reads from a 1.68.19 server.
 *
 * Upstream nightly 20261226.6805 adds a value to three closed lists:
 *
 * - ProviderAuthInteraction gains `plaintextStorage` (GitHub Copilot on a computer without a
 *   keychain). The phone subscribes to provider.auth.subscribe. `interaction` has been
 *   ForwardCompatibleOptional since before 1.68.18, so that phone reads it as absent.
 * - UsageProviderKind gains `githubCopilot`. The phone's token usage rows are strict, so the new
 *   kind may never reach them: SESSION_USAGE_PROVIDERS decides what does.
 * - CLIENT_LABS_SETTING_KEYS gains `keepRunningInTray`, a desktop setting. Client settings stay on
 *   the client; no RPC the phone calls carries them.
 */
import { ProviderAuthState } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { SESSION_USAGE_PROVIDERS } from "../../usage/UsageService.ts";

/** UsageProviderKind in 1.68.18 (8fdad96f402d). */
const USAGE_KINDS_1_68_18: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "muse",
  "deepseek",
]);

describe("phones on 1.68.18", () => {
  it("read a sign-in question they do not know as no question", () => {
    // The wire codec, as RPC uses it. An unknown type stands in for `plaintextStorage`, which
    // today's schema knows and 1.68.18's does not.
    const decoded = Schema.decodeUnknownSync(Schema.toCodecJson(ProviderAuthState))({
      instanceId: "copilot",
      phase: "waiting",
      flowId: "flow-1",
      authorizationUrl: null,
      expiresAt: null,
      message: null,
      interaction: { type: "addedAfterThisPhone", id: "question-1" },
    });
    expect(decoded.interaction).toBeUndefined();
    expect(decoded.phase).toBe("waiting");
  });

  it("only get token usage rows of providers they know", () => {
    expect([...SESSION_USAGE_PROVIDERS].filter((kind) => !USAGE_KINDS_1_68_18.has(kind))).toEqual(
      [],
    );
  });
});
