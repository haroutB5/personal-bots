import type { DeviceHostSummary } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import { closeNote, resolveHostId } from "./handlers.ts";

const hosts = [
  { id: "local", label: "This machine" },
  { id: "0dc4f37b-5e0a-4f4c-9a51-0c6b8e8a1f2d", label: "oliverMac" },
  { id: "mini-1", label: "Mac mini" },
  { id: "mini-2", label: "Mac mini" },
].map((host): DeviceHostSummary => ({
  ...host,
  kind: host.id === "local" ? "local" : "ssh",
  platforms: [],
  hubInstalled: true,
  agentDeviceInstalled: true,
}));

describe("device tool helpers", () => {
  it.effect("resolves a host by exact id or case-insensitive label", () =>
    Effect.gen(function* () {
      const mac = "0dc4f37b-5e0a-4f4c-9a51-0c6b8e8a1f2d";
      expect(yield* resolveHostId(hosts, undefined)).toBeUndefined();
      expect(yield* resolveHostId([...hosts, { ...hosts[1]!, label: "local" }], "local")).toBe(
        "local",
      );
      expect(yield* resolveHostId(hosts, mac)).toBe(mac);
      expect(yield* resolveHostId(hosts, "olivermac")).toBe(mac);
    }),
  );
});

describe("closeNote", () => {
  it("says a close with nothing open was a no-op", () => {
    expect(closeNote({ closed: 0, notConfirmed: [] }, "emulator-5554")).toBe(
      "emulator-5554 was not open in this thread; nothing to close.",
    );
    expect(closeNote({ closed: 0, notConfirmed: [] })).toBe(
      "No device was open in this thread; nothing to close.",
    );
  });

  it("confirms a clean close", () => {
    expect(closeNote({ closed: 1, notConfirmed: [] }, "emulator-5554")).toBe(
      "Closed emulator-5554.",
    );
  });

  it("names an unconfirmed step, says the device may still run and points to device_list", () => {
    const note = closeNote(
      {
        closed: 1,
        notConfirmed: [{ deviceId: "emulator-5554", step: "shutdown", reason: "hub offline" }],
      },
      "emulator-5554",
    );
    expect(note).toContain("did not confirm the power-off of emulator-5554 (hub offline)");
    expect(note).toContain("so it may still be running");
    expect(note).toContain("Call device_list to check");
    expect(note).not.toContain("already gone");
  });
});
