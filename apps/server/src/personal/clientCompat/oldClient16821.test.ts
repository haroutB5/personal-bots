/**
 * What phones from 1.66.110 up to 1.68.21 read from a 1.68.22 server.
 *
 * Upstream nightly 20261227.6859 adds `foldBackgroundUpdates` to CLIENT_LABS_SETTING_KEYS, the names
 * of the Labs switches a client saves for itself. The list is only used for what a client reports, so
 * a phone could meet the new name in two places: its own saved settings, and the server's settings.
 */
import { ClientSettingsSchema, ServerSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

describe("phones from 1.66.110 to 1.68.21", () => {
  it("never get the new Labs switch in the server's settings", () => {
    expect(Object.keys(ClientSettingsSchema.fields)).toContain("foldBackgroundUpdates");
    expect(Object.keys(ServerSettings.fields)).not.toContain("foldBackgroundUpdates");
  });

  it("read settings that carry a switch they do not know, and drop it", () => {
    // An unknown name stands in for `foldBackgroundUpdates`, which today's schema knows.
    const saved = { wordWrap: false, addedAfterThisPhone: true };
    const settings = Schema.decodeUnknownSync(ClientSettingsSchema)(saved);
    expect(settings.wordWrap).toBe(false);
    expect(settings).not.toHaveProperty("addedAfterThisPhone");

    const server = Schema.decodeUnknownSync(Schema.toCodecJson(ServerSettings))({
      addedAfterThisPhone: true,
    });
    expect(server).not.toHaveProperty("addedAfterThisPhone");
  });
});
